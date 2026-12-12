// The "+" button and drag handle that appear next to the block under the
// pointer — for every block, at any depth: lines inside a toggle, blocks in a
// column, single list items. Dragging a handle moves the block; a line shows
// where it will land, including inside a toggle or a column. A move is one
// undoable step.
//
// With several blocks selected, the handle of any of them moves them all
// (and its menu acts on all of them). Near the top or the bottom of the
// window the page scrolls while a block is dragged.
import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import { h, kbd } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { openMenu } from '../../lib/menu.js';
import { clamp } from '../../lib/util.js';
import {
  ITEM_TYPES,
  adjacentBlockPos,
  blockKind,
  blockPosAtCoords,
  convertBlocks,
  deleteBlock,
  deleteBlocks,
  duplicateBlock,
  duplicateBlocks,
  isItem,
  moveBlocksByKeyboard,
  moveBlocksTo,
  moveNode,
  parentBlockPos,
  sameKind,
} from '../block-ops.js';
import { CONVERTIBLE_BLOCKS } from '../blocks.js';
import { selectedBlocks } from './block-selection.js';
import { appContext } from './app-context.js';
import { t } from '../../lib/i18n.js';

const HANDLE_HEIGHT = 24;
const HANDLE_WIDTH = 46;
/** How close to the top or bottom edge a drag scrolls the page, and how fast at most. */
const SCROLL_ZONE = 72;
const SCROLL_SPEED = 22;
const CENTERED_TYPES = new Set(['horizontalRule']);
const TOP_ALIGNED_TYPES = new Set([
  'database',
  'image',
  'attachment',
  'table',
  'codeBlock',
  'columns',
  'embed',
  'bookmark',
  'video',
  'audio',
  'blockEquation',
]);

/** The nearest ancestor that scrolls vertically (the page's own scroller). */
function scrollParent(element) {
  for (let el = element.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight) return el;
  }
  return document.scrollingElement;
}

/** The element that holds a block's own first line (for vertical alignment). */
function firstLineElement(node, dom) {
  if (node.type.name === 'details') return dom.querySelector('summary') ?? dom;
  if (ITEM_TYPES.has(node.type.name)) {
    return dom.querySelector(':scope > p, :scope > div > p') ?? dom;
  }
  return dom;
}

class BlockHandleView {
  constructor(view, editor) {
    this.view = view;
    this.editor = editor;
    this.blockPos = null;
    this.menuOpen = false;
    this.frame = 0;
    this.pointer = null;
    // While dragging: the blocks that move ([{ pos, node }]) and the pointer.
    this.dragBlocks = null;
    this.dragPoint = null;
    this.scrollFrame = 0;
    this.container = view.dom.parentElement;
    this.controller = new AbortController();
    const { signal } = this.controller;

    this.addButton = h(
      'button',
      {
        class: 'block-button block-add',
        type: 'button',
        title: t('Click to add below\nAlt-click to add above'),
        'aria-label': t('Add block'),
      },
      icon('plus', 16),
    );
    this.grip = h(
      'button',
      {
        class: 'block-button block-grip',
        type: 'button',
        draggable: true,
        title: t('Drag to move\nClick to open menu'),
        'aria-label': t('Block options'),
        'aria-haspopup': 'menu',
      },
      icon('grip', 16),
    );
    this.el = h('div', { class: 'block-handle', contentEditable: 'false' }, this.addButton, this.grip);
    this.el.hidden = true;
    this.dropLine = h('div', { class: 'block-drop-line', hidden: true });
    this.container.append(this.el, this.dropLine);

    this.container.addEventListener('mousemove', (event) => this.onPointerMove(event), { signal });
    this.container.addEventListener('mouseleave', () => this.scheduleHide(), { signal });
    view.dom.addEventListener('keydown', () => this.hide(), { signal });
    this.el.addEventListener('mouseenter', () => clearTimeout(this.hideTimer), { signal });

    this.addButton.addEventListener('mousedown', (event) => event.preventDefault(), { signal });
    this.addButton.addEventListener('click', (event) => this.onAdd(event), { signal });
    this.grip.addEventListener('click', () => this.openBlockMenu(), { signal });
    this.grip.addEventListener('dragstart', (event) => this.onDragStart(event), { signal });
    this.grip.addEventListener('dragend', () => this.onDragEnd(), { signal });
    view.dom.addEventListener('dragover', (event) => this.onDragOver(event), { signal });
    // Marked blocks dragged by their text move as blocks, like by the handle.
    view.dom.addEventListener('dragstart', (event) => this.onSelectionDragStart(event), { signal });
    view.dom.addEventListener('dragend', () => this.onDragEnd(), { signal });
    // The pointer is followed everywhere (over the top bar too) for scrolling.
    document.addEventListener(
      'dragover',
      (event) => {
        if (this.dragBlocks) this.dragPoint = { x: event.clientX, y: event.clientY };
      },
      { signal, capture: true },
    );
  }

  // -- locating the block under the pointer --------------------------------

  /** Horizontal limits of the text column (the editor minus its gutters). */
  contentBounds() {
    const rect = this.view.dom.getBoundingClientRect();
    const style = getComputedStyle(this.view.dom);
    return {
      left: rect.left + (parseFloat(style.paddingLeft) || 0),
      right: rect.right - (parseFloat(style.paddingRight) || 0),
      top: rect.top,
      bottom: rect.bottom,
    };
  }

  blockAt(clientX, clientY) {
    const bounds = this.contentBounds();
    if (clientY < bounds.top || clientY > bounds.bottom) return null;
    // In the gutter the pointer still counts as being on the block beside it.
    const x = clamp(clientX, bounds.left + 4, bounds.right - 4);
    return blockPosAtCoords(this.view, x, clientY);
  }

  /** While the pointer travels from a block to its handle, keep that block. */
  pointerInHandleZone(clientX, clientY) {
    if (this.blockPos === null || this.el.hidden) return false;
    const handle = this.el.getBoundingClientRect();
    const dom = this.view.nodeDOM(this.blockPos);
    if (!(dom instanceof HTMLElement)) return false;
    const block = dom.getBoundingClientRect();
    return (
      clientX >= handle.left - 6 &&
      clientX <= block.left + 2 &&
      clientY >= Math.min(handle.top, block.top) - 2 &&
      clientY <= handle.bottom + 6
    );
  }

  onPointerMove(event) {
    if (!this.editor.isEditable || this.menuOpen || event.buttons) return;
    this.pointer = { x: event.clientX, y: event.clientY };
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.view.isDestroyed) return;
      const { x, y } = this.pointer;
      if (this.pointerInHandleZone(x, y)) return;
      const pos = this.blockAt(x, y);
      if (pos !== null) this.show(pos);
    });
  }

  show(pos) {
    const node = this.view.state.doc.nodeAt(pos);
    const dom = this.view.nodeDOM(pos);
    if (!node || !(dom instanceof HTMLElement)) {
      this.hide();
      return;
    }
    clearTimeout(this.hideTimer);
    this.blockPos = pos;
    const rect = dom.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();
    // A picture can reach out of its own box (it may be wider than the text).
    const shown = dom.querySelector(':scope > .image-frame')?.getBoundingClientRect();
    const edge = Math.min(rect.left, shown?.left ?? rect.left);
    let top = rect.top - containerRect.top;
    if (CENTERED_TYPES.has(node.type.name)) {
      top += rect.height / 2 - HANDLE_HEIGHT / 2;
    } else if (TOP_ALIGNED_TYPES.has(node.type.name)) {
      top += 4;
    } else {
      const line = firstLineElement(node, dom);
      const style = getComputedStyle(line);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      top =
        line.getBoundingClientRect().top -
        containerRect.top +
        (line === dom ? parseFloat(style.paddingTop) || 0 : 0) +
        (lineHeight - HANDLE_HEIGHT) / 2;
    }
    // Bullets and numbers sit to the left of a list item's box.
    const marker = node.type.name === 'listItem' ? 24 : 0;
    const left = edge - containerRect.left - marker - HANDLE_WIDTH;
    // The handle of a wide block stands beside it, left of the page column,
    // but never out of what can be seen.
    const scroller = this.container.closest('.view');
    const least = scroller ? Math.min(0, scroller.getBoundingClientRect().left - containerRect.left) : 0;
    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(Math.max(left, least))}px`;
    this.el.hidden = false;
  }

  scheduleHide() {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (!this.menuOpen) this.hide();
    }, 180);
  }

  hide() {
    if (this.menuOpen) return;
    this.el.hidden = true;
    this.blockPos = null;
  }

  currentNode() {
    return this.blockPos === null ? null : this.view.state.doc.nodeAt(this.blockPos);
  }

  // -- "+" button -----------------------------------------------------------

  onAdd(event) {
    const node = this.currentNode();
    if (!node) return;
    const pos = this.blockPos;
    const chain = this.editor.chain();
    if (node.type.name === 'paragraph' && node.content.size === 0) {
      chain.setTextSelection(pos + 1);
    } else {
      const insertAt = event.altKey ? pos : pos + node.nodeSize;
      // Next to a list item the new line is a list item too.
      const fresh = isItem(node)
        ? { type: node.type.name, content: [{ type: 'paragraph' }] }
        : { type: 'paragraph' };
      chain.insertContentAt(insertAt, fresh).setTextSelection(insertAt + (isItem(node) ? 2 : 1));
    }
    // Typing "/" opens the block menu, exactly as if the user had typed it.
    chain.focus().insertContent('/').run();
    this.hide();
  }

  // -- drag and drop --------------------------------------------------------

  /** The blocks the handle's block belongs to: all the marked ones, or itself. */
  blocksForHandle() {
    const node = this.currentNode();
    if (!node) return null;
    const marked = selectedBlocks(this.view.state);
    if (marked && marked.length > 1 && marked.some(({ pos }) => pos === this.blockPos)) return marked;
    return [{ pos: this.blockPos, node }];
  }

  onDragStart(event) {
    const blocks = this.blocksForHandle();
    if (!blocks) {
      event.preventDefault();
      return;
    }
    const { view } = this;
    if (blocks.length === 1) {
      try {
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, this.blockPos)));
      } catch {
        // Not every block can be selected as a node; the drag works regardless.
      }
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', blocks.map(({ node }) => node.textContent).join('\n') || ' ');
    this.setDragImage(event, blocks);
    this.startDrag(blocks);
    // Hiding the drag source synchronously would cancel the drag.
    setTimeout(() => {
      this.el.hidden = true;
    }, 0);
  }

  /** The picture that follows the pointer: the block, or the marked blocks together. */
  setDragImage(event, blocks) {
    const { view } = this;
    if (blocks.length === 1) {
      const dom = view.nodeDOM(blocks[0].pos);
      if (dom instanceof HTMLElement) event.dataTransfer.setDragImage(dom, 0, 0);
      return;
    }
    const ghost = view.dom.cloneNode(false);
    ghost.removeAttribute('contenteditable');
    ghost.classList.add('block-drag-ghost');
    const style = getComputedStyle(view.dom);
    const inner = view.dom.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    ghost.style.width = `${Math.max(inner, 200) + 16}px`;
    let list = null;
    for (const { pos, node } of blocks) {
      const dom = view.nodeDOM(pos);
      if (!(dom instanceof HTMLElement)) continue;
      const copy = dom.cloneNode(true);
      if (!isItem(node)) {
        ghost.append(copy);
        list = null;
        continue;
      }
      // Items keep their bullets, numbers and checkboxes inside a list.
      const listDom = dom.parentElement;
      if (!list || list.source !== listDom) {
        list = { source: listDom, copy: listDom.cloneNode(false) };
        ghost.append(list.copy);
      }
      list.copy.append(copy);
    }
    this.container.append(ghost);
    const first = view.nodeDOM(blocks[0].pos);
    const offsetY = first instanceof HTMLElement ? clamp(event.clientY - first.getBoundingClientRect().top, 0, 40) : 0;
    event.dataTransfer.setDragImage(ghost, 0, offsetY);
    setTimeout(() => ghost.remove(), 0);
  }

  /** Text of marked blocks dragged with the mouse: the blocks move, whole. */
  onSelectionDragStart(event) {
    if (this.dragBlocks || !this.editor.isEditable) return;
    const blocks = selectedBlocks(this.view.state);
    if (!blocks || this.view.dragging?.node) return;
    this.startDrag(blocks);
  }

  startDrag(blocks) {
    this.dragBlocks = blocks;
    this.dragPoint = null;
    document.documentElement.classList.add('is-block-dragging');
    this.view.dom.classList.add('is-dragging-blocks');
    this.scrollWhileDragging();
  }

  /**
   * Near the top or the bottom of the page's scroller (or past it, over the
   * top bar) the page scrolls, faster the closer the pointer is to the edge;
   * the drop line follows what moves under the pointer.
   */
  scrollWhileDragging() {
    cancelAnimationFrame(this.scrollFrame);
    const scroller = scrollParent(this.view.dom);
    // A block picked up close to an edge does not set the page moving until
    // the pointer has travelled a little (or been away from the edges).
    let startY = null;
    let armed = false;
    const tick = () => {
      if (!this.dragBlocks || this.view.isDestroyed) return;
      this.scrollFrame = requestAnimationFrame(tick);
      const point = this.dragPoint;
      if (!point || !scroller) return;
      const box =
        scroller === document.scrollingElement
          ? { top: 0, bottom: window.innerHeight }
          : scroller.getBoundingClientRect();
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, window.innerHeight);
      let speed = 0;
      if (point.y < top + SCROLL_ZONE) speed = -Math.min(1, (top + SCROLL_ZONE - point.y) / SCROLL_ZONE);
      else if (point.y > bottom - SCROLL_ZONE) speed = Math.min(1, (point.y - (bottom - SCROLL_ZONE)) / SCROLL_ZONE);
      startY ??= point.y;
      if (!armed) armed = !speed || Math.abs(point.y - startY) > 24;
      if (!speed || !armed) return;
      const before = scroller.scrollTop;
      scroller.scrollTop += Math.round(speed * SCROLL_SPEED) || Math.sign(speed);
      if (scroller.scrollTop !== before) this.updateDropLine(point.x, point.y);
    };
    this.scrollFrame = requestAnimationFrame(tick);
  }

  /**
   * Where a drop at this point would put the block: a boundary position in
   * the document plus the geometry of the indicator line.
   */
  dropTarget(clientX, clientY) {
    const { view } = this;
    const { doc } = view.state;
    const containerRect = this.container.getBoundingClientRect();
    const line = (rect, y, indent = 0) => ({
      top: y - containerRect.top,
      left: rect.left - containerRect.left + indent,
      width: Math.max(rect.width - indent, 40),
    });

    let pos = this.blockAt(clientX, clientY);
    if (pos === null) return null;
    // Never into the blocks that are being dragged.
    const first = this.dragBlocks[0];
    const last = this.dragBlocks[this.dragBlocks.length - 1];
    if (pos >= first.pos && pos < last.pos + last.node.nodeSize) return null;

    let node = doc.nodeAt(pos);
    let dom = view.nodeDOM(pos);
    if (!node || !(dom instanceof HTMLElement)) return null;
    let rect = dom.getBoundingClientRect();
    const row = firstLineElement(node, dom).getBoundingClientRect();
    const upperHalf = clientY < (node.type.name === 'details' || isItem(node) ? row.top + row.height / 2 : rect.top + rect.height / 2);

    if (node.type.name === 'details') {
      const summarySize = node.firstChild.nodeSize;
      if (clientY <= row.bottom + 2) {
        if (upperHalf) return { to: pos, ...line(rect, rect.top - 2) };
        // Lower half of the summary: into the toggle when it is open, or when
        // the pointer is clearly indented.
        if (node.attrs.open || clientX > rect.left + 40) {
          return { to: pos + 1 + summarySize + 1, ...line(rect, row.bottom + 1, 26) };
        }
        return { to: pos + node.nodeSize, ...line(rect, rect.bottom + 2) };
      }
      // Below the summary but not on a child: the end of the toggle's body.
      return { to: pos + node.nodeSize - 2, ...line(rect, rect.bottom, 26) };
    }

    if (upperHalf) {
      const marker = node.type.name === 'listItem' ? 24 : 0;
      return { to: pos, ...line(rect, rect.top - 2, -marker) };
    }
    // After the block. With the pointer left of a nested block that is the
    // last of its kind, the drop goes after the block that contains it.
    for (;;) {
      const $pos = doc.resolve(pos);
      const isLast = $pos.index() === $pos.parent.childCount - 1;
      const outer = isLast ? parentBlockPos(doc, pos) : null;
      const marker = node.type.name === 'listItem' ? 24 : 0;
      if (outer === null || clientX >= rect.left - marker - 8) break;
      const outerDom = view.nodeDOM(outer);
      if (!(outerDom instanceof HTMLElement)) break;
      pos = outer;
      node = doc.nodeAt(pos);
      dom = outerDom;
      rect = dom.getBoundingClientRect();
    }
    const marker = node.type.name === 'listItem' ? 24 : 0;
    return { to: pos + node.nodeSize, ...line(rect, rect.bottom + 2, -marker) };
  }

  onDragOver(event) {
    if (!this.dragBlocks) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    this.updateDropLine(event.clientX, event.clientY);
  }

  updateDropLine(clientX, clientY) {
    const target = this.dropTarget(clientX, clientY);
    if (!target) {
      this.dropLine.hidden = true;
      return;
    }
    this.dropLine.style.top = `${Math.round(target.top)}px`;
    this.dropLine.style.left = `${Math.round(target.left)}px`;
    this.dropLine.style.width = `${Math.round(target.width)}px`;
    this.dropLine.hidden = false;
  }

  /** Called through the plugin's handleDrop; true when the drop was ours. */
  onDrop(event) {
    if (!this.dragBlocks) return false;
    const target = this.dropTarget(event.clientX, event.clientY);
    const blocks = this.dragBlocks;
    this.finishDrag();
    if (target) moveBlocksTo(this.editor, blocks, target.to);
    return true;
  }

  finishDrag() {
    this.dragBlocks = null;
    this.dragPoint = null;
    cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = 0;
    this.dropLine.hidden = true;
    document.documentElement.classList.remove('is-block-dragging');
    this.view.dom.classList.remove('is-dragging-blocks');
  }

  onDragEnd() {
    this.finishDrag();
    this.blockPos = null;
  }

  // -- block menu -----------------------------------------------------------

  openBlockMenu() {
    const node = this.currentNode();
    const blocks = this.blocksForHandle();
    if (!node || !blocks || this.menuOpen) return;
    const { editor } = this;
    const pos = this.blockPos;
    const { doc } = this.view.state;
    const $pos = doc.resolve(pos);
    const index = $pos.index();
    const count = $pos.parent.childCount;
    const kind = blockKind(node, $pos.parent);
    // With several blocks marked, the menu of any of them acts on them all.
    const many = blocks.length > 1;
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const duplicate = () => (many ? duplicateBlocks(editor, blocks) : duplicateBlock(editor, pos));
    const remove = () => (many ? deleteBlocks(editor, blocks) : deleteBlock(editor, pos));
    const move = (direction) => (many ? moveBlocksByKeyboard(editor, blocks, direction) : moveNode(editor, pos, direction));

    const turnInto = kind
      ? {
          label: t('Turn into'),
          icon: 'refresh',
          submenu: CONVERTIBLE_BLOCKS.map((block) => ({
            label: block.title,
            icon: block.icon,
            checked: !many && sameKind(kind, block.kind),
            onSelect: () => convertBlocks(editor, blocks, block.kind),
          })),
        }
      : null;

    // A database is shown here in place, or as a link to a page of its own.
    const swapFor = (name) => () => {
      const { state } = this.view;
      const live = state.doc.nodeAt(pos);
      if (!live || live.type !== node.type) return;
      this.view.dispatch(
        state.tr.setNodeMarkup(pos, state.schema.nodes[name], { pageId: live.attrs.pageId }).scrollIntoView(),
      );
      this.view.focus();
    };
    let placement = null;
    if (!many && node.type.name === 'database') {
      placement = { label: t('Turn into page'), icon: 'page-link', onSelect: swapFor('pageLink') };
    } else if (
      !many &&
      node.type.name === 'pageLink' &&
      appContext(editor).getPage(node.attrs.pageId)?.kind === 'database'
    ) {
      placement = { label: t('Turn into inline'), icon: 'inline', onSelect: swapFor('database') };
    }

    // Blocks inside a column layout (and the layout itself) can change it.
    let layout = node.type.name === 'columns' && !many ? { node, pos } : null;
    for (let depth = $pos.depth; depth > 0 && !layout && !many; depth -= 1) {
      if ($pos.node(depth).type.name === 'columns') {
        layout = { node: $pos.node(depth), pos: $pos.before(depth) };
      }
    }
    const inColumns = (command) => () => {
      editor.chain().setTextSelection(layout.pos + 3).run();
      editor.chain().focus()[command]().run();
    };
    const columnItems = layout
      ? [
          { separator: true },
          {
            label: t('Add a column'),
            icon: 'column-add',
            disabled: layout.node.childCount >= 5,
            onSelect: inColumns('addColumn'),
          },
          { label: t('Remove columns (keep content)'), icon: 'rows', onSelect: inColumns('unsetColumns') },
        ]
      : [];

    this.menuOpen = true;
    this.view.dom.classList.add('has-block-menu');
    this.grip.setAttribute('aria-expanded', 'true');
    // The block the menu belongs to is shown as selected, as in Notion
    // (marked blocks stay marked).
    if (!many) {
      try {
        const { state } = this.view;
        this.view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, pos)));
      } catch {
        // Not every block can be selected as a node; the menu works regardless.
      }
    }
    const menu = openMenu({
      anchor: this.grip,
      placement: 'bottom-start',
      items: [
        turnInto,
        placement,
        {
          label: t('Duplicate'),
          icon: 'copy',
          hint: kbd('Mod+D'),
          onSelect: duplicate,
        },
        {
          label: t('Move up'),
          icon: 'arrow-up',
          hint: kbd('Alt+Shift+↑'),
          disabled: many ? adjacentBlockPos(doc, first.pos, -1) === null : index === 0,
          onSelect: () => move(-1),
        },
        {
          label: t('Move down'),
          icon: 'arrow-down',
          hint: kbd('Alt+Shift+↓'),
          disabled: many ? adjacentBlockPos(doc, last.pos, 1) === null : index >= count - 1,
          onSelect: () => move(1),
        },
        ...columnItems,
        { separator: true },
        {
          label: t('Delete'),
          icon: 'trash-2',
          danger: true,
          hint: 'Del',
          onSelect: remove,
        },
      ],
      onClose: () => {
        this.menuOpen = false;
        this.view.dom.classList.remove('has-block-menu');
        this.grip.removeAttribute('aria-expanded');
        this.hide();
      },
    });
    // With the menu open the usual keys still act on the block.
    menu.el.addEventListener('keydown', (event) => {
      const duplicateKey = (event.ctrlKey || event.metaKey) && event.code === 'KeyD';
      if (event.key !== 'Delete' && event.key !== 'Backspace' && !duplicateKey) return;
      event.preventDefault();
      event.stopPropagation();
      menu.close();
      if (duplicateKey) duplicate();
      else remove();
    });
  }

  // -- plugin view lifecycle ------------------------------------------------

  update(view, previous) {
    this.view = view;
    // Content moved: the stored position may point somewhere else now.
    if (previous && !previous.doc.eq(view.state.doc) && !this.menuOpen) this.hide();
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.hideTimer);
    this.finishDrag();
    this.controller.abort();
    this.el.remove();
    this.dropLine.remove();
  }
}

export const BlockHandle = Extension.create({
  name: 'blockHandle',

  addProseMirrorPlugins() {
    const editor = this.editor;
    let handle = null;
    return [
      new Plugin({
        key: new PluginKey('blockHandle'),
        view: (view) => {
          handle = new BlockHandleView(view, editor);
          return handle;
        },
        props: {
          handleDrop: (_view, event) => handle?.onDrop(event) ?? false,
        },
      }),
    ];
  },
});
