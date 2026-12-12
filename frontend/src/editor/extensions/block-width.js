// Blocks that can be made narrower or wider than the text: pictures, videos,
// embedded pages, bookmarks and files. Their width is kept in percent of the
// text column. Above 100 a block reaches out of the column — on both sides
// when it is centred — as far as the window has room; how much room there is
// is measured here and given to the stylesheet, which limits what is shown.
// Inside a column, a toggle or a list a block stays within what holds it.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { h } from '../../lib/dom.js';
import { clamp } from '../../lib/util.js';
import { t } from '../../lib/i18n.js';

export const MIN_WIDTH = 10;
export const MAX_WIDTH = 250;
/** Kept free at each side of the window: the block handle lives there. */
const EDGE = 56;

/** A stored width, or null: a whole number of percent within the limits. */
export function cleanWidth(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return clamp(Math.round(number), MIN_WIDTH, MAX_WIDTH);
}

/** The `width` attribute of a block that is as wide as the text unless told otherwise. */
export const widthAttribute = {
  default: null,
  parseHTML: (element) => cleanWidth(element.getAttribute('data-width')),
  renderHTML: (attributes) => (attributes.width ? { 'data-width': attributes.width } : {}),
};

/** The nearest ancestor that cuts off what reaches out of it. */
function clipParent(element) {
  // (Styles are only known for what is in the page.)
  if (!element.isConnected) return null;
  for (let el = element.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') return el;
  }
  return null;
}

/** The text column of the editor: its left and right edge on the screen. */
function columnOf(dom) {
  const style = getComputedStyle(dom);
  const rect = dom.getBoundingClientRect();
  return {
    left: rect.left + (parseFloat(style.paddingLeft) || 0),
    right: rect.right - (parseFloat(style.paddingRight) || 0),
  };
}

/**
 * How wide a block of the page may be shown: written on the element that
 * holds the editor as --wide-max (centred) and --wide-max-side (aligned to
 * one side), in pixels.
 */
function measure(view, clip = clipParent(view.dom)) {
  const mount = view.dom.parentElement;
  if (!mount || !view.dom.isConnected) return;
  const { left, right } = columnOf(view.dom);
  const column = right - left;
  if (column <= 0) return;
  const box = clip ? clip.getBoundingClientRect() : { left: 0 };
  const boxRight = clip ? box.left + clip.clientWidth : document.documentElement.clientWidth;
  const side = Math.max(0, Math.min(left - box.left, boxRight - right) - EDGE);
  mount.style.setProperty('--wide-max', `${Math.floor(column + 2 * side)}px`);
  mount.style.setProperty('--wide-max-side', `${Math.floor(column + side)}px`);
}

/** Keeps the room for wide blocks up to date while the window changes. */
export const BlockWidth = Extension.create({
  name: 'blockWidth',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockWidth'),
        view(view) {
          let frame = 0;
          // What cuts the page off (its scroller) is watched too: it gets
          // narrower when a panel opens beside it, while the text does not.
          let watched = null;
          const run = () => {
            frame = 0;
            if (view.isDestroyed) return;
            const clip = clipParent(view.dom);
            if (clip !== watched) {
              if (watched) observer?.unobserve(watched);
              if (clip) observer?.observe(clip);
              watched = clip;
            }
            measure(view, clip);
          };
          const schedule = () => {
            if (!frame) frame = requestAnimationFrame(run);
          };
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
          // (Also tells when the editor is put into the page.)
          observer?.observe(view.dom);
          window.addEventListener('resize', schedule);
          schedule();
          return {
            destroy() {
              cancelAnimationFrame(frame);
              observer?.disconnect();
              window.removeEventListener('resize', schedule);
            },
          };
        },
      }),
    ];
  },
});

/**
 * What a block can be resized within: the width that counts as 100 % and
 * the largest percentage there is room for right now.
 */
function roomFor(view, block, centered) {
  const parent = block.parentElement;
  if (!parent) return { column: block.clientWidth || 1, limit: 100 };
  const style = getComputedStyle(parent);
  const column =
    parent.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0) || 1;
  let limit = 100;
  // Only a block of the page itself may leave the column.
  if (parent === view.dom && parent.parentElement) {
    measure(view);
    const name = centered ? '--wide-max' : '--wide-max-side';
    const room = parseFloat(parent.parentElement.style.getPropertyValue(name));
    if (room > column) limit = Math.min(MAX_WIDTH, Math.floor((room / column) * 100));
  }
  return { column, limit: Math.max(limit, 100) };
}

/**
 * Handles at the left and the right edge of `host`; dragging one changes a
 * width in percent of the text column.
 *
 * @param {HTMLElement} host   gets the handles (it must be positioned)
 * @param {object} options
 * @param {HTMLElement} options.box      the element whose width changes
 * @param {HTMLElement} options.block    the outer element of the block
 * @param {() => object} options.view    the editor view
 * @param {() => boolean} [options.centered] grows on both sides at once
 * @param {() => number | null} options.get     the stored width
 * @param {(percent: number) => void} options.preview shown while dragging
 * @param {(percent: number) => void} options.commit  stored when let go
 * @returns {HTMLElement[]} the handles
 */
export function addWidthHandles(host, { box, block, view, centered = () => true, get, preview, commit }) {
  return ['left', 'right'].map((side) => {
    const handle = h('div', {
      class: `width-handle width-handle-${side}`,
      title: t('Drag to resize'),
      'aria-hidden': 'true',
    });
    handle.addEventListener('pointerdown', (event) => {
      if (event.button) return;
      event.preventDefault();
      event.stopPropagation();
      const both = centered();
      const { column, limit } = roomFor(view(), block, both);
      const startWidth = box.getBoundingClientRect().width;
      const startX = event.clientX;
      const direction = side === 'right' ? 1 : -1;
      let percent = get();
      handle.setPointerCapture(event.pointerId);
      block.classList.add('is-resizing');
      const onMove = (move) => {
        const width = startWidth + (move.clientX - startX) * direction * (both ? 2 : 1);
        percent = Math.round(clamp((width / column) * 100, MIN_WIDTH, limit));
        // The width of the text is easy to find again.
        if (Math.abs(percent - 100) <= 1) percent = 100;
        preview(percent);
      };
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        block.classList.remove('is-resizing');
        if (percent && percent !== get()) commit(percent);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
    host.append(handle);
    return handle;
  });
}

function showWidth(dom, width) {
  if (width && width !== 100) {
    dom.classList.add('is-sized');
    dom.style.setProperty('--block-width', String(width));
  } else {
    dom.classList.remove('is-sized');
    dom.style.removeProperty('--block-width');
  }
}

/**
 * The width of a block whose own element is what gets wider and narrower
 * (a video, an embedded page, a bookmark, a file). Call `apply(node)` when
 * the node changes, and `restore()` after the block has redrawn its inside.
 * `active(node)` says whether the block has a width at the moment (a file
 * has one only while its preview is shown).
 */
export function sizable(dom, { node, editor, getPos, active = () => true }) {
  let current = node;
  let handles = [];
  const canResize = editor.isEditable && typeof getPos === 'function';
  const apply = (updated) => {
    current = updated;
    const on = active(current);
    showWidth(dom, on ? current.attrs.width : null);
    dom.classList.toggle('is-sizable', canResize && on);
  };
  apply(node);
  if (canResize) {
    handles = addWidthHandles(dom, {
      box: dom,
      block: dom,
      view: () => editor.view,
      get: () => current.attrs.width ?? 100,
      preview: (percent) => showWidth(dom, percent),
      commit: (percent) => {
        const pos = getPos();
        const live = editor.state.doc.nodeAt(pos);
        if (!live || live.type !== current.type) return;
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, { ...live.attrs, width: percent === 100 ? null : percent }),
        );
      },
    });
  }
  return {
    apply,
    restore: () => dom.append(...handles),
    /** Events on the handles are ours, not the editor's. */
    owns: (event) => handles.some((handle) => handle.contains(event.target)),
  };
}
