// A selection that starts or ends *between* blocks.
//
// ProseMirror's text selection can only begin and end inside text. A run of
// blocks whose first or last one has no text — a picture, an embed, a file —
// therefore could not be selected whole: the picture at the edge was left out,
// and out of whatever was copied. A block range may stop beside such a block.
import { AllSelection, NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';

export class BlockRange extends Selection {
  map(doc, mapping) {
    const forward = this.anchor <= this.head;
    const $anchor = doc.resolve(mapping.map(this.anchor, forward ? 1 : -1));
    const $head = doc.resolve(mapping.map(this.head, forward ? -1 : 1));
    // The picture at the edge may be gone: an ordinary selection again.
    return needsBlockRange($anchor, $head) ? rangeBetween($anchor, $head) : TextSelection.between($anchor, $head);
  }

  eq(other) {
    return other instanceof BlockRange && other.anchor === this.anchor && other.head === this.head;
  }

  toJSON() {
    return { type: 'blockRange', anchor: this.anchor, head: this.head };
  }

  static fromJSON(doc, json) {
    return rangeBetween(doc.resolve(json.anchor), doc.resolve(json.head));
  }
}

Selection.jsonID('blockRange', BlockRange);

/** The selection from one place to another; either may lie between blocks. */
export function rangeBetween($anchor, $head) {
  if ($anchor.pos === $head.pos) return Selection.near($head);
  if ($anchor.parent.inlineContent && $head.parent.inlineContent) return new TextSelection($anchor, $head);
  return new BlockRange($anchor, $head);
}

/** A selection that runs over text (and so can be formatted), of whatever kind. */
export function isTextRange(selection) {
  return selection instanceof TextSelection || selection instanceof AllSelection || selection instanceof BlockRange;
}

/**
 * Where a selection of the block that starts (direction 1) or ends (-1) at
 * `pos` begins: in its text when nothing comes before that, beside the block
 * otherwise (a picture, or a to-do item that ends with one).
 */
function edge(doc, pos, direction) {
  const $pos = doc.resolve(pos);
  const found = Selection.findFrom($pos, direction, true);
  if (found) {
    const $at = direction > 0 ? found.$from : found.$to;
    // Only the opening (or closing) of blocks lies between the two.
    if (Math.abs($at.pos - pos) === $at.depth - $pos.depth) return $at;
  }
  return $pos;
}

/**
 * Whether a range begins or ends beside a block in a way no text selection
 * can: moved into the nearest text, it would leave something out.
 */
export function needsBlockRange($anchor, $head) {
  if ($anchor.pos === $head.pos) return false;
  const forward = $anchor.pos < $head.pos;
  const open = ($pos, direction) =>
    !$pos.parent.inlineContent &&
    Boolean(direction > 0 ? $pos.nodeAfter : $pos.nodeBefore) &&
    edge($pos.doc, $pos.pos, direction).pos === $pos.pos;
  return open(forward ? $anchor : $head, 1) || open(forward ? $head : $anchor, -1);
}

/**
 * The selection that covers whole blocks: from the block that starts at
 * `from` to the one that ends at `to`. Null when there is nothing to select.
 */
export function coverBlocks(doc, from, to, forward = true) {
  if (from >= to) return null;
  const only = doc.resolve(from).nodeAfter;
  // One block without text: selected the way a click selects it.
  if (only && from + only.nodeSize === to && only.isAtom) {
    return NodeSelection.isSelectable(only) ? NodeSelection.create(doc, from) : null;
  }
  const $start = edge(doc, from, 1);
  const $end = edge(doc, to, -1);
  if ($start.pos >= $end.pos) return null;
  return forward ? rangeBetween($start, $end) : rangeBetween($end, $start);
}
