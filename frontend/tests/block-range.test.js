import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Schema } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';

import { BlockRange, coverBlocks, isTextRange, needsBlockRange, rangeBetween } from '../src/editor/block-range.js';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    picture: { group: 'block', atom: true, selectable: true },
    // Like a to-do item: a line, then whatever blocks.
    item: { group: 'block', content: 'paragraph block*' },
    text: {},
  },
});
const p = (text) => schema.node('paragraph', null, text ? [schema.text(text)] : []);
const picture = () => schema.node('picture');
const item = (...content) => schema.node('item', null, content);
const doc = (...blocks) => schema.node('doc', null, blocks);
const shape = (selection) => [selection.constructor.name, selection.from, selection.to];

test('whole blocks are covered from text to text where there is text', () => {
  // <p>one</p> <picture> <p>two</p>  →  0 [1..4] 5 | 5..6 | 6 [7..10] 11
  const d = doc(p('one'), picture(), p('two'));
  assert.deepEqual(shape(coverBlocks(d, 0, 11)), ['TextSelection', 1, 10]);
  const back = coverBlocks(d, 0, 11, false);
  assert.deepEqual([back.anchor, back.head], [10, 1]);
});

test('a picture at the edge is inside what is covered', () => {
  const d = doc(p('one'), picture(), p('two'), picture());
  // From the first line to the last picture.
  const ends = coverBlocks(d, 0, 12);
  assert.deepEqual(shape(ends), ['BlockRange', 1, 12]);
  assert.equal(ends.content().content.childCount, 4);
  // From the first picture to the line after it.
  const starts = coverBlocks(d, 5, 11);
  assert.deepEqual(shape(starts), ['BlockRange', 5, 10]);
  assert.equal(starts.content().content.firstChild.type.name, 'picture');
  // Two pictures and what is between.
  assert.deepEqual(shape(coverBlocks(d, 5, 12)), ['BlockRange', 5, 12]);
});

test('one picture is selected the way a click selects it; nothing gives nothing', () => {
  const d = doc(p('one'), picture(), p(''));
  const one = coverBlocks(d, 5, 6);
  assert.ok(one instanceof NodeSelection);
  assert.equal(one.from, 5);
  assert.equal(coverBlocks(d, 6, 8), null); // an empty line
  assert.equal(coverBlocks(d, 5, 5), null);
});

test('an item that ends with a picture is covered to its end', () => {
  // <item><p>a</p><picture></item> <item><p>b</p></item>
  const d = doc(item(p('a'), picture()), item(p('b')));
  const first = d.child(0).nodeSize;
  const covered = coverBlocks(d, 0, first);
  // Starts in the text of the item, ends beside the item: the picture is in.
  assert.deepEqual(shape(covered), ['BlockRange', 2, first]);
  assert.equal(covered.content().content.firstChild.lastChild.type.name, 'picture');
  // An item that ends with text needs nothing special.
  assert.ok(coverBlocks(d, first, d.content.size) instanceof TextSelection);
});

test('a range between two places is a text selection when both are in text', () => {
  const d = doc(p('one'), picture(), p('two'));
  assert.ok(rangeBetween(d.resolve(2), d.resolve(9)) instanceof TextSelection);
  assert.ok(rangeBetween(d.resolve(2), d.resolve(6)) instanceof BlockRange);
  assert.equal(rangeBetween(d.resolve(2), d.resolve(2)).empty, true);
  assert.equal(isTextRange(rangeBetween(d.resolve(2), d.resolve(6))), true);
  assert.equal(isTextRange(NodeSelection.create(d, 5)), false);
});

test('only an edge without text needs a block range', () => {
  const d = doc(p('one'), picture(), p('two'), item(p('a'), picture()));
  const needs = (from, to) => needsBlockRange(d.resolve(from), d.resolve(to));
  assert.equal(needs(1, 6), true); // …to after the picture
  assert.equal(needs(6, 1), true); // the same, backwards
  assert.equal(needs(5, 9), true); // from before the picture
  assert.equal(needs(0, 11), false); // between blocks, but beside text on both sides
  assert.equal(needs(2, 9), false);
  assert.equal(needs(7, d.content.size), true); // to after the item that ends with a picture
  assert.equal(needs(3, 3), false);
});

test('a block range follows the document, and gives way when its picture is gone', () => {
  const d = doc(p('one'), picture(), p('two'));
  const state = EditorState.create({ doc: d, selection: rangeBetween(d.resolve(1), d.resolve(6)) });
  assert.ok(state.selection instanceof BlockRange);

  // Text typed before it moves it along.
  const typed = state.apply(state.tr.insertText('X', 1));
  assert.deepEqual(shape(typed.selection), ['BlockRange', 2, 7]);

  // The picture deleted by someone else: the line that is left, as text.
  const gone = state.apply(state.tr.delete(5, 6));
  assert.ok(gone.selection instanceof TextSelection);
  assert.deepEqual([gone.selection.from, gone.selection.to], [1, 4]);

  // Kept through JSON (as the history does).
  const again = Selection.fromJSON(d, state.selection.toJSON());
  assert.ok(again.eq(state.selection));

  // Deleting what is selected takes the picture too.
  const removed = state.apply(state.tr.deleteSelection());
  assert.equal(removed.doc.childCount, 2);
  assert.equal(removed.doc.textContent, 'two');
});
