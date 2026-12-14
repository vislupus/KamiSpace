// Floating formatting toolbar, shown only while text is selected.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { isTextRange } from '../block-range.js';
import { copySelection } from './copy-pictures.js';
import { h, kbd } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { openMenu } from '../../lib/menu.js';
import { openPopover, positionElement } from '../../lib/popover.js';
import { CONVERTIBLE_BLOCKS, applyBlock, currentBlockLabel, isBlockActive } from '../blocks.js';
import { COLORS } from './colors.js';
import { openLinkEditor } from './link-editor.js';
import { appContext } from './app-context.js';
import { t } from '../../lib/i18n.js';

const MARKS = [
  { name: 'bold', icon: 'bold', title: t('Bold ({value})', { value: kbd('Mod+B') }), run: (c) => c.toggleBold() },
  { name: 'italic', icon: 'italic', title: t('Italic ({value})', { value: kbd('Mod+I') }), run: (c) => c.toggleItalic() },
  {
    name: 'underline',
    icon: 'underline',
    title: t('Underline ({value})', { value: kbd('Mod+U') }),
    run: (c) => c.toggleUnderline(),
  },
  {
    name: 'strike',
    icon: 'strike',
    title: t('Strikethrough ({value})', { value: kbd('Mod+Shift+S') }),
    run: (c) => c.toggleStrike(),
  },
  { name: 'code', icon: 'code', title: t('Inline code ({value})', { value: kbd('Mod+E') }), run: (c) => c.toggleCode() },
];

class BubbleToolbarView {
  constructor(view, editor) {
    this.view = view;
    this.editor = editor;
    this.pointerDown = false;
    this.menu = null;
    this.controller = new AbortController();
    const { signal } = this.controller;

    this.turnInto = h(
      'button',
      { class: 'bubble-button bubble-turn', type: 'button', title: t('Turn into') },
      h('span', { class: 'bubble-turn-label' }, t('Text')),
      icon('chevron-down', 13),
    );
    this.turnInto.addEventListener('click', () => this.openTurnInto());

    this.buttons = MARKS.map((mark) => {
      const button = h(
        'button',
        { class: 'bubble-button', type: 'button', title: mark.title, 'aria-label': mark.title },
        icon(mark.icon, 15),
      );
      button.addEventListener('click', () => mark.run(editor.chain().focus()).run());
      return { mark, button };
    });
    this.linkButton = h(
      'button',
      {
        class: 'bubble-button',
        type: 'button',
        title: t('Link ({value})', { value: kbd('Mod+K') }),
        'aria-label': t('Link'),
      },
      icon('link', 15),
    );
    this.linkButton.addEventListener('click', () => {
      this.hide();
      openLinkEditor(editor);
    });

    this.colorButton = h(
      'button',
      { class: 'bubble-button', type: 'button', title: t('Text and background colour'), 'aria-label': t('Colour') },
      icon('text-color', 15),
    );
    this.colorButton.addEventListener('click', () => this.openColors());
    this.equationButton = h(
      'button',
      {
        class: 'bubble-button',
        type: 'button',
        title: t('Inline equation ({value})', { value: kbd('Mod+Shift+E') }),
        'aria-label': t('Inline equation'),
      },
      icon('equation', 15),
    );
    this.equationButton.addEventListener('click', () => {
      this.hide();
      editor.chain().focus().setInlineEquation().run();
    });

    const startComment = appContext(editor).startComment;
    this.commentButton = startComment
      ? h(
          'button',
          {
            class: 'bubble-button bubble-comment',
            type: 'button',
            title: `${t('Comment')} (${kbd('Mod+Shift+M')})`,
            'aria-label': t('Comment'),
          },
          icon('comment', 15),
        )
      : null;
    this.commentButton?.addEventListener('click', () => {
      this.hide();
      startComment();
    });

    // What is selected, with its pictures, for another program (the keys do
    // the same; the button waits for pictures that are still on their way).
    this.copyButton = h(
      'button',
      {
        class: 'bubble-button bubble-copy',
        type: 'button',
        title: `${t('Copy selection')} (${kbd('Mod+C')})`,
        'aria-label': t('Copy selection'),
      },
      icon('copy', 15),
    );
    this.copyButton.addEventListener('click', () => copySelection(editor));

    this.el = h(
      'div',
      { class: 'popover bubble-toolbar', role: 'toolbar', 'aria-label': t('Formatting') },
      this.turnInto,
      h('span', { class: 'bubble-separator' }),
      this.buttons.map((entry) => entry.button),
      this.colorButton,
      h('span', { class: 'bubble-separator' }),
      this.linkButton,
      this.equationButton,
      h('span', { class: 'bubble-separator' }),
      this.commentButton,
      this.copyButton,
    );
    this.el.hidden = true;
    // Keep the text selection when pressing toolbar buttons.
    this.el.addEventListener('mousedown', (event) => event.preventDefault());
    document.body.append(this.el);

    // While the mouse is down the selection is still changing: wait.
    view.dom.addEventListener(
      'mousedown',
      () => {
        this.pointerDown = true;
        this.hide();
      },
      { signal },
    );
    document.addEventListener(
      'mouseup',
      () => {
        if (!this.pointerDown) return;
        this.pointerDown = false;
        // Let the editor settle its selection first.
        setTimeout(() => this.refresh(), 0);
      },
      { signal },
    );
    view.dom.addEventListener('blur', () => setTimeout(() => this.onBlur(), 0), { signal });
    window.addEventListener('resize', () => this.place(), { signal });
    document.addEventListener('scroll', () => this.place(), {
      capture: true,
      passive: true,
      signal,
    });
  }

  shouldShow() {
    const { editor, view } = this;
    const { selection } = view.state;
    if (!editor.isEditable || this.pointerDown || !view.hasFocus()) return false;
    if (!isTextRange(selection) || selection.empty) return false;
    if (selection.$from.parent.type.spec.code) return false;
    return view.state.doc.textBetween(selection.from, selection.to, ' ').trim().length > 0;
  }

  refresh() {
    if (this.view.isDestroyed) return;
    if (!this.shouldShow()) {
      if (!this.menu) this.hide();
      return;
    }
    for (const { mark, button } of this.buttons) {
      button.classList.toggle('is-on', this.editor.isActive(mark.name));
    }
    this.linkButton.classList.toggle('is-on', this.editor.isActive('link'));
    this.colorButton.classList.toggle(
      'is-on',
      this.editor.isActive('textColor') || this.editor.isActive('highlight'),
    );
    this.turnInto.firstChild.textContent = currentBlockLabel(this.editor);
    this.el.hidden = false;
    this.place();
  }

  place() {
    if (this.el.hidden || this.view.isDestroyed) return;
    const { from, to } = this.view.state.selection;
    const start = this.view.coordsAtPos(from);
    const end = this.view.coordsAtPos(to, -1);
    const top = Math.min(start.top, end.top);
    const left = Math.min(start.left, end.left);
    const right = Math.max(start.right, end.right);
    const bottom = Math.max(start.bottom, end.bottom);
    const rect = new DOMRect(left, top, Math.max(right - left, 1), bottom - top);
    positionElement(this.el, () => rect, 'top-center', 8);
  }

  hide() {
    this.el.hidden = true;
  }

  onBlur() {
    // Focus moving into the toolbar's own menu must not close the toolbar.
    if (this.menu || this.el.contains(document.activeElement)) return;
    this.hide();
  }

  openTurnInto() {
    if (this.menu) return;
    const { editor } = this;
    this.menu = openMenu({
      anchor: this.turnInto,
      items: CONVERTIBLE_BLOCKS.map((block) => ({
        label: block.title,
        icon: block.icon,
        checked: isBlockActive(editor, block),
        onSelect: () => applyBlock(editor, block),
      })),
      onClose: () => {
        this.menu = null;
        setTimeout(() => this.refresh(), 0);
      },
    });
  }

  openColors() {
    if (this.menu) return;
    const { editor } = this;
    const swatch = (kind, color) => {
      const active =
        kind === 'text'
          ? editor.isActive('textColor', color ? { color } : undefined) === Boolean(color) &&
            (color ? true : !editor.isActive('textColor'))
          : editor.isActive('highlight', color ? { color } : undefined) === Boolean(color) &&
            (color ? true : !editor.isActive('highlight'));
      const button = h(
        'button',
        {
          class: `color-swatch${active ? ' is-on' : ''}`,
          type: 'button',
          title: color ? color[0].toUpperCase() + color.slice(1) : t('Default'),
          'aria-label': `${kind === 'text' ? t('Text') : t('Background')}: ${t(color ?? 'default')}`,
          dataset: kind === 'text' ? { textColor: color ?? '' } : { highlight: color ?? '' },
        },
        kind === 'text' ? 'A' : '',
      );
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        const chain = editor.chain().focus();
        if (kind === 'text') (color ? chain.setTextColor(color) : chain.unsetTextColor()).run();
        else (color ? chain.setHighlight(color) : chain.unsetHighlight()).run();
        popover.close({ focus: false });
      });
      return button;
    };
    const row = (kind) =>
      h('div', { class: 'color-row' }, swatch(kind, null), COLORS.map((color) => swatch(kind, color.id)));
    const popover = openPopover({
      anchor: this.colorButton,
      placement: 'bottom-start',
      className: 'color-popover',
      restoreFocus: false,
      content: h(
        'div',
        { class: 'color-picker' },
        h('div', { class: 'menu-heading' }, t('Text colour')),
        row('text'),
        h('div', { class: 'menu-heading' }, t('Background')),
        row('highlight'),
      ),
      onClose: () => {
        this.menu = null;
        setTimeout(() => this.refresh(), 0);
      },
    });
    this.menu = popover;
  }

  update(view) {
    this.view = view;
    this.refresh();
  }

  destroy() {
    this.controller.abort();
    this.menu?.close({ focus: false });
    this.el.remove();
  }
}

export const BubbleToolbar = Extension.create({
  name: 'bubbleToolbar',

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('bubbleToolbar'),
        view: (view) => new BubbleToolbarView(view, editor),
      }),
    ];
  },
});
