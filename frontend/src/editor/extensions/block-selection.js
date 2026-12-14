// Selecting several blocks, the way Notion shows it: once a selection leaves
// the block it started in, whole blocks are selected — each one marked with
// its own rectangle — instead of ragged runs of text.
//
//   drag across blocks, Ctrl+A        whole blocks
//   Shift+↓ / Shift+↑                 one block more, or one less
//   (with a block selected by Esc, the same keys start such a selection)
//
// The selection in the document is made to match what is shown: it runs from
// the start of the first block to the end of the last, so formatting acts on
// exactly the marked blocks. Delete, cut, copy and paste take them as whole
// blocks — nothing is left behind and nothing merges into a line of text.
//
// A picture (or any block without text) at the edge of what is selected is
// part of it: see block-range.js. The browser never ends a selection on such
// a block, so the pointer is followed here: dragging onto a picture, or
// Shift+clicking it, takes it in.
import { Extension } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { AllSelection, NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { BlockRange, coverBlocks, needsBlockRange, rangeBetween } from '../block-range.js';
import {
  CONTAINER_TYPES,
  LIST_TYPES,
  blocksAsNodes,
  deleteBlocks,
  isBlockNode,
  pasteBlocks,
  removeBlocks,
} from '../block-ops.js';

const key = new PluginKey('blockSelection');
const CELLS = new Set(['tableCell', 'tableHeader']);
const TABLE_PARTS = new Set(['table', 'tableRow']);

/** A node whose children are blocks of their own (or list items). */
const holdsBlocks = (node) => CONTAINER_TYPES.has(node.type.name) || LIST_TYPES.has(node.type.name) || CELLS.has(node.type.name);

/**
 * The blocks a selection covers, when it covers more than the inside of one
 * text block: [{ pos, node }], or null for an ordinary text selection.
 */
export function selectedBlocks(state) {
  const { selection, doc } = state;
  // A selected block or selected table cells have their own look.
  if (selection.empty || selection instanceof NodeSelection || selection.$anchorCell) return null;
  const { $from, $to, from, to } = selection;
  let parent = doc;
  let parentStart = 0;
  let startIndex = 0;
  let endIndex = doc.childCount;
  if (!(selection instanceof AllSelection)) {
    if ($from.sameParent($to) && !(selection instanceof BlockRange)) return null;
    const range = $from.blockRange($to);
    if (!range) return null;
    let { depth } = range;
    ({ parent, startIndex, endIndex } = range);
    // Parts of one block (the lines of a list item, the summary and the body
    // of a toggle): the block itself is what is selected.
    while (depth > 0 && !holdsBlocks(parent)) {
      if (TABLE_PARTS.has(parent.type.name)) return null;
      startIndex = $from.index(depth - 1);
      endIndex = startIndex + 1;
      depth -= 1;
      parent = $from.node(depth);
    }
    if (TABLE_PARTS.has(parent.type.name)) return null;
    parentStart = $from.start(depth);
  }
  const blocks = [];
  parent.forEach((child, offset, index) => {
    if (index < startIndex || index >= endIndex) return;
    const pos = parentStart + offset;
    if (!LIST_TYPES.has(child.type.name)) {
      blocks.push({ pos, node: child });
      return;
    }
    // A list is not a block; its items are. Only the ones that are touched.
    child.forEach((item, itemOffset) => {
      const itemPos = pos + 1 + itemOffset;
      if (selection instanceof AllSelection || (itemPos < to && itemPos + item.nodeSize > from)) {
        blocks.push({ pos: itemPos, node: item });
      }
    });
  });
  return blocks.length ? blocks : null;
}

/** Copy (and for a cut, remove) the marked blocks as whole blocks. */
function copyBlocks(view, event, cut) {
  const blocks = key.getState(view.state);
  if (!blocks || !event.clipboardData) return false;
  const slice = new Slice(Fragment.from(blocksAsNodes(view.state.doc, blocks)), 0, 0);
  const { dom, text } = view.serializeForClipboard(slice);
  event.preventDefault();
  event.clipboardData.clearData();
  event.clipboardData.setData('text/html', dom.innerHTML);
  event.clipboardData.setData('text/plain', text);
  if (cut && view.editable) {
    const tr = view.state.tr;
    const at = Math.min(removeBlocks(tr, blocks), tr.doc.content.size);
    tr.setSelection(Selection.near(tr.doc.resolve(at), -1));
    view.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'cut'));
  }
  return true;
}

/** Blocks copied as blocks (not a piece of text): pasted as blocks of their own. */
function wholeBlockSlice(slice) {
  if (slice.openStart || slice.openEnd || !slice.content.childCount) return false;
  let whole = true;
  slice.content.forEach((node) => {
    if (!node.isBlock) whole = false;
  });
  return whole;
}

/** The selection widened to the whole of its blocks, or null when it is that already. */
function wholeBlocks(state, blocks) {
  const { selection, doc } = state;
  if (selection instanceof AllSelection) return null;
  const last = blocks[blocks.length - 1];
  const wide = coverBlocks(doc, blocks[0].pos, last.pos + last.node.nodeSize, selection.anchor <= selection.head);
  return !wide || wide.eq(selection) ? null : wide;
}

/** The block without text (a picture, an embed, a file) under the pointer, or null. */
function textlessAt(view, event) {
  const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!found || found.inside < 0) return null;
  const { doc } = view.state;
  const node = found.inside <= doc.content.size ? doc.nodeAt(found.inside) : null;
  return node?.isBlock && node.isAtom ? { pos: found.inside, node } : null;
}

/** From `anchor` to the far side of a block: the block is taken in. */
function upTo(doc, anchor, block) {
  const head = block.pos >= anchor ? block.pos + block.node.nodeSize : block.pos;
  return rangeBetween(doc.resolve(anchor), doc.resolve(head));
}

/** Where a selection that is stretched to somewhere else stays put. */
function fixedEnd(selection, towards) {
  if (!(selection instanceof NodeSelection)) return selection.anchor;
  return towards >= selection.from ? selection.from : selection.to;
}

export const BlockSelection = Extension.create({
  name: 'blockSelection',
  priority: 1001,

  addKeyboardShortcuts() {
    const editor = this.editor;
    /** Shift+↓ (1) or Shift+↑ (-1): one block more at the moving end, or one less. */
    const step = (direction) => () => {
      const { state, view } = editor;
      const { selection, doc } = state;
      let blocks = selectedBlocks(state);
      let forward = selection.anchor <= selection.head;
      if (!blocks) {
        if (!(selection instanceof NodeSelection) || !isBlockNode(selection.node, selection.$from.parent)) return false;
        blocks = [{ pos: selection.from, node: selection.node }];
      }
      if (blocks.length === 1) forward = direction > 0;
      const last = blocks[blocks.length - 1];
      let from = blocks[0].pos;
      let to = last.pos + last.node.nodeSize;
      let next = null;
      if ((direction > 0) === forward) {
        // Growing: take in the block after the last (or before the first).
        // Past the end of a list or a toggle, that is the block that follows it.
        for (let attempt = 0; attempt < 4 && !next; attempt += 1) {
          let $edge = doc.resolve(direction > 0 ? to : from);
          while (!(direction > 0 ? $edge.nodeAfter : $edge.nodeBefore) && $edge.depth > 0) {
            $edge = doc.resolve(direction > 0 ? $edge.after() : $edge.before());
          }
          const neighbour = direction > 0 ? $edge.nodeAfter : $edge.nodeBefore;
          if (!neighbour) return true;
          // Of a list, one item at a time: the items are the blocks.
          const item = LIST_TYPES.has(neighbour.type.name) ? (direction > 0 ? neighbour.firstChild : neighbour.lastChild) : null;
          if (direction > 0) to = item ? $edge.pos + 1 + item.nodeSize : $edge.pos + neighbour.nodeSize;
          else from = item ? $edge.pos - 1 - item.nodeSize : $edge.pos - neighbour.nodeSize;
          const candidate = coverBlocks(doc, from, to, forward);
          if (candidate && !candidate.eq(selection)) next = candidate;
        }
      } else if (blocks.length === 2) {
        // Shrinking to one block: that block, selected.
        const kept = forward ? blocks[0] : blocks[1];
        next = NodeSelection.isSelectable(kept.node)
          ? NodeSelection.create(doc, kept.pos)
          : coverBlocks(doc, kept.pos, kept.pos + kept.node.nodeSize, forward);
      } else {
        const inner = forward ? blocks[blocks.length - 2] : blocks[1];
        if (forward) to = inner.pos + inner.node.nodeSize;
        else from = inner.pos;
        next = coverBlocks(doc, from, to, forward);
      }
      if (!next) return true;
      view.dispatch(state.tr.setSelection(next).scrollIntoView());
      return true;
    };
    // Delete and Backspace take the marked blocks away whole.
    const remove = () => {
      const blocks = selectedBlocks(editor.state);
      if (!blocks || !editor.isEditable) return false;
      return deleteBlocks(editor, blocks);
    };
    // Enter replaces what is selected; a range that ends beside a picture has
    // no line to break, so its blocks go and the caret is left in their place.
    const replace = () => (editor.state.selection instanceof BlockRange ? remove() : false);
    return { 'Shift-ArrowDown': step(1), 'Shift-ArrowUp': step(-1), Delete: remove, Backspace: remove, Enter: replace };
  },

  addProseMirrorPlugins() {
    // While the mouse button is down the browser owns the selection; it is
    // widened when the button is released. On touch screens the selection is
    // moved by handles and left alone.
    let pressed = false;
    // The block without text under the pointer while a selection is dragged.
    // The browser ends the selection in the nearest text instead. Until the
    // button is released the selection is left alone (changing it under a
    // pressed button makes the browser drag it away): what will be taken in
    // is only tinted.
    let pointed = null;
    let veils = [];
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    /** The selection stretched to the pointed block, or null when there is none. */
    const reach = (state) => {
      const { selection, doc } = state;
      if (!pointed || selection instanceof NodeSelection || selection.$anchorCell) return null;
      if (pointed.pos >= doc.content.size || doc.nodeAt(pointed.pos) !== pointed.node) return null;
      return upTo(doc, selection.anchor, pointed);
    };
    return [
      new Plugin({
        key,
        state: {
          init: (_config, state) => selectedBlocks(state),
          apply: (tr, value, _old, state) => (tr.selectionSet || tr.docChanged ? selectedBlocks(state) : value),
        },
        appendTransaction(transactions, _oldState, newState) {
          if (pressed || coarse) return null;
          if (!transactions.some((tr) => tr.selectionSet)) return null;
          const blocks = key.getState(newState);
          const wide = blocks ? wholeBlocks(newState, blocks) : null;
          return wide ? newState.tr.setSelection(wide) : null;
        },
        view(view) {
          const unveil = () => {
            for (const veil of veils) veil.remove();
            veils = [];
          };
          /** Tint the blocks the selection will grow by when the button is released. */
          const veil = () => {
            unveil();
            const stretched = reach(view.state);
            const holder = view.dom.parentNode;
            if (!stretched || !(holder instanceof HTMLElement)) return;
            const shown = new Set((key.getState(view.state) ?? []).map((block) => block.pos));
            const origin = holder.getBoundingClientRect();
            for (const block of selectedBlocks({ doc: view.state.doc, selection: stretched }) ?? []) {
              const dom = shown.has(block.pos) ? null : view.nodeDOM(block.pos);
              if (!(dom instanceof HTMLElement)) continue;
              const rect = dom.getBoundingClientRect();
              const tint = document.createElement('div');
              tint.className = 'block-reach';
              tint.style.left = `${rect.left - origin.left + holder.scrollLeft}px`;
              tint.style.top = `${rect.top - origin.top + holder.scrollTop}px`;
              tint.style.width = `${rect.width}px`;
              tint.style.height = `${rect.height}px`;
              holder.append(tint);
              veils.push(tint);
            }
          };
          const down = (event) => {
            if (event.button === 0) pressed = true;
            pointed = null;
            unveil();
          };
          const move = (event) => {
            if (!pressed || coarse || view.isDestroyed || !(event.buttons & 1)) return;
            const block = view.dom.contains(event.target) ? textlessAt(view, event) : null;
            if ((block?.pos ?? -1) === (pointed?.pos ?? -1)) return;
            pointed = block;
            veil();
          };
          const up = () => {
            if (!pressed) return;
            pressed = false;
            // After the editor has read where the drag ended.
            setTimeout(() => {
              if (view.isDestroyed) return;
              const stretched = coarse ? null : reach(view.state);
              pointed = null;
              unveil();
              if (coarse) return;
              if (stretched) {
                // Widened to whole blocks as it is set.
                view.dispatch(view.state.tr.setSelection(stretched));
                return;
              }
              const blocks = key.getState(view.state);
              const wide = blocks ? wholeBlocks(view.state, blocks) : null;
              if (wide) view.dispatch(view.state.tr.setSelection(wide));
            }, 30);
          };
          // A page that cannot be edited: a click takes the browser's selection
          // away altogether, and the editor is not told. Nothing stays marked.
          const gone = () => {
            if (view.isDestroyed || view.editable || view.state.selection.empty) return;
            const dom = document.getSelection();
            const within = (node) => Boolean(node) && view.dom.contains(node);
            if (dom && dom.rangeCount && !dom.isCollapsed && within(dom.anchorNode) && within(dom.focusNode)) return;
            view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(view.state.selection.from))));
          };
          view.dom.addEventListener('mousedown', down);
          document.addEventListener('selectionchange', gone);
          document.addEventListener('mousemove', move);
          document.addEventListener('mouseup', up, true);
          // A drag that started with the button down ends without a mouseup.
          document.addEventListener('dragend', up, true);
          return {
            destroy() {
              unveil();
              view.dom.removeEventListener('mousedown', down);
              document.removeEventListener('selectionchange', gone);
              document.removeEventListener('mousemove', move);
              document.removeEventListener('mouseup', up, true);
              document.removeEventListener('dragend', up, true);
            },
          };
        },
        props: {
          decorations(state) {
            const blocks = key.getState(state);
            if (!blocks) return null;
            return DecorationSet.create(
              state.doc,
              blocks.map(({ pos, node }) => Decoration.node(pos, pos + node.nodeSize, { class: 'is-block-selected' })),
            );
          },
          // The text highlight of the browser is hidden while blocks are marked.
          attributes: (state) => (key.getState(state) ? { class: 'has-block-selection' } : null),
          // The selection as read from the page. Left to itself the editor
          // moves both ends into text, dropping a picture at the edge.
          createSelectionBetween(view, $anchor, $head) {
            if (view.state.selection.$anchorCell) return null;
            return needsBlockRange($anchor, $head) ? rangeBetween($anchor, $head) : null;
          },
          handleDOMEvents: {
            copy: (view, event) => copyBlocks(view, event, false),
            cut: (view, event) => copyBlocks(view, event, true),
            // Shift+click on a picture, or from a selected block to somewhere
            // else: everything in between (the browser leaves such blocks out).
            mousedown(view, event) {
              if (event.button !== 0 || !event.shiftKey || coarse) return false;
              const { selection, doc } = view.state;
              if (selection.$anchorCell) return false;
              const block = textlessAt(view, event);
              const fromBlock = selection instanceof NodeSelection && selection.node.isBlock;
              if (!block && !fromBlock) return false;
              let next = null;
              if (block) {
                if (fromBlock && block.pos === selection.from) return false;
                next = upTo(doc, fixedEnd(selection, block.pos), block);
              } else {
                const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
                if (!found || (found.pos >= selection.from && found.pos <= selection.to)) return false;
                next = rangeBetween(doc.resolve(fixedEnd(selection, found.pos)), doc.resolve(found.pos));
              }
              event.preventDefault();
              view.dispatch(view.state.tr.setSelection(next));
              view.focus();
              return true;
            },
          },
          handlePaste(view, _event, slice) {
            if (!view.editable || !wholeBlockSlice(slice)) return false;
            return pasteBlocks(view, slice.content, key.getState(view.state));
          },
        },
      }),
    ];
  },
});
