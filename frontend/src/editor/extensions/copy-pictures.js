// Copying a piece of a page takes its pictures along.
//
// What the editor puts on the clipboard names its pictures by address, and
// those addresses open only for a signed-in browser — Word, Outlook and mail
// pages showed the text without them. After the editor has filled the
// clipboard, the pictures are put into the HTML itself (lib/clipboard-pictures.js).
//
// A copy has to be whole when the event ends: whoever pastes a second later
// must not get some of the pictures. So nothing is left for later that can be
// done now —
//
//   - while something is selected, its pictures are made ready in the
//     background (and fetched, if the page has not loaded them yet);
//   - at the copy, the ready ones are put in, and the ones that are on the
//     screen but not ready are made ready on the spot, however long it takes
//     (within reason: LIMIT).
//
// Only pictures that have not arrived from the server at that moment follow
// afterwards, and the person is told to wait and told when the copy is whole.
// "Copy selection" (the page menu, the selection toolbar) waits first and
// copies once.
import { Extension } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { claimClipboard, copyText } from '../../lib/clipboard.js';
import { canWriteLater, isReady, pictureBlob, pictureCopy, warmPictures, whenReady, withPictures } from '../../lib/clipboard-pictures.js';
import { toast } from '../../lib/toast.js';
import { plural, t } from '../../lib/i18n.js';
import { blocksAsNodes } from '../block-ops.js';
import { selectedBlocks } from './block-selection.js';

/** The longest a copy may hold the page up making pictures ready (ms). */
const LIMIT = 4000;
/** A selection has to last this long before its pictures are made ready (ms). */
const SETTLE = 150;
const OWN_PICTURE = /\/api\/files\/[0-9a-f]{32}/;

/** The pictures the page shows right now, by attachment: they need no loading. */
function shownPictures(view) {
  const shown = new Map();
  for (const img of view.dom.querySelectorAll('.image-block img')) {
    const id = OWN_PICTURE.exec(img.getAttribute('src') ?? '')?.[0].slice(-32);
    if (id && isReady(img)) shown.set(id, img);
  }
  return shown;
}

/** The attachments of the pictures in what is selected. */
function selectedPictures(state) {
  const { selection, doc } = state;
  const ids = [];
  if (selection.empty) return ids;
  for (const range of selection.ranges) {
    doc.nodesBetween(range.$from.pos, range.$to.pos, (node) => {
      if (node.type.name === 'image' && node.attrs.attachmentId) ids.push(node.attrs.attachmentId);
    });
  }
  return ids;
}

const adding = (count) => plural(count, 'Adding {count} picture to the copy…', 'Adding {count} pictures to the copy…');
const whole = (count) => plural(count, 'The copy is whole now: {count} picture', 'The copy is whole now: {count} pictures');

function tellMissed(count) {
  toast(
    plural(
      count,
      '{count} picture could not be added to the copy',
      '{count} pictures could not be added to the copy',
    ),
    { type: 'error' },
  );
}

/** They are ready, only the clipboard could not be written any more. */
function tellAgain() {
  toast(t('The pictures are ready now. Copy again to take them all.'), { duration: 8000 });
}

/**
 * Pictures that had not arrived when the copy was made: the copy is written
 * again, whole, when they have.
 */
function finishLater(view, copy, text, waiting) {
  const claim = claimClipboard();
  const stale = () => claim.stale;
  const rest = copy.rest(stale);
  const notice = waiting ? toast(`${adding(waiting)} ${t('Wait a moment before pasting.')}`, { duration: 120000 }) : null;
  const done = (ok, missed = 0, ours = false) => {
    notice?.dismiss();
    // Something else was copied meanwhile: nothing to say.
    if (claim.stale && !ours) return;
    if (!ok) tellAgain();
    else if (waiting) toast(whole(copy.count - missed), { type: 'success', duration: 3000 });
    if (ok && missed) tellMissed(missed);
  };

  // The old way of copying, which the browser allows for a few seconds after
  // the keys were pressed. It selects a field of its own for a moment.
  const oldWay = () =>
    rest.then(
      async ({ html, missed }) => {
        if (claim.stale) return done(false);
        const focused = view.hasFocus();
        // (Takes the clipboard itself: from here on the claim is this write.)
        const ok = await copyText(text, html);
        if (focused && !view.isDestroyed) view.focus();
        return done(ok, missed, true);
      },
      () => done(false),
    );

  // No clipboard that can wait (plain HTTP).
  if (!canWriteLater()) {
    oldWay();
    return;
  }
  const items = {
    'text/html': rest.then((ready) => new Blob([ready.html], { type: 'text/html' })),
    'text/plain': new Blob([text], { type: 'text/plain' }),
  };
  if (copy.single) {
    items['image/png'] = whenReady(copy.single.image).then((image) => {
      if (!image) throw new Error('The picture did not load');
      return pictureBlob(image);
    });
  }
  navigator.clipboard.write([new ClipboardItem(items)]).then(async () => done(true, (await rest).missed), oldWay);
}

/**
 * Copy what is selected, with all its pictures: waits until they are ready,
 * then writes the clipboard once. Resolves to true when something was copied.
 */
export async function copySelection(editor) {
  const { state, view } = editor;
  if (state.selection.empty) return false;
  const blocks = selectedBlocks(state);
  const slice = blocks ? new Slice(Fragment.from(blocksAsNodes(state.doc, blocks)), 0, 0) : state.selection.content();
  const { dom, text } = view.serializeForClipboard(slice);
  let notice = null;
  const { html, count, missed } = await withPictures(dom.innerHTML, {
    live: shownPictures(view),
    onWait: (waiting) => {
      notice = toast(plural(waiting, 'Preparing {count} picture…', 'Preparing {count} pictures…'), { duration: 120000 });
    },
  });
  notice?.dismiss();
  const focused = view.hasFocus();
  const ok = await copyText(text, html);
  if (focused && !view.isDestroyed) view.focus();
  if (!ok) {
    if (count) tellAgain();
    else toast(t('Could not copy to the clipboard'), { type: 'error' });
    return false;
  }
  const taken = count - missed;
  toast(taken ? plural(taken, 'Selection copied, with {count} picture', 'Selection copied, with {count} pictures') : t('Selection copied'), {
    type: 'success',
    duration: 2500,
  });
  if (missed) tellMissed(missed);
  return true;
}

export const CopyPictures = Extension.create({
  name: 'copyPictures',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('copyPictures'),
        view(view) {
          const controller = new AbortController();
          const { signal } = controller;
          let shown = new Map();
          let settle = null;
          // Before the editor handles the event (a cut removes the pictures
          // from the page): remember the ones that are on the screen.
          const before = () => {
            shown = view.dom.querySelector('.image-block') ? shownPictures(view) : new Map();
          };
          // After it: the clipboard holds the editor's HTML.
          const after = (event) => {
            const live = shown;
            shown = new Map();
            const data = event.clipboardData;
            if (!data || !event.defaultPrevented) return;
            const html = data.getData('text/html');
            if (!html || !OWN_PICTURE.test(html)) return;
            const copy = pictureCopy(html, { live });
            if (!copy.count) return;
            const first = copy.now(performance.now() + LIMIT);
            data.setData('text/html', first.html);
            if (first.waiting) finishLater(view, copy, data.getData('text/plain'), first.waiting);
            // One picture alone: as a picture file too, where that can be added.
            else if (copy.single && canWriteLater()) finishLater(view, copy, data.getData('text/plain'), 0);
            else if (first.missed) tellMissed(first.missed);
          };
          for (const type of ['copy', 'cut']) {
            view.dom.addEventListener(type, before, { capture: true, signal });
            // Added after the editor's own listener, so it runs after it.
            view.dom.addEventListener(type, after, { signal });
          }
          return {
            // Something is selected: it may well be copied next.
            update(current, previous) {
              if (current.state.selection.eq(previous.selection) && current.state.doc === previous.doc) return;
              clearTimeout(settle);
              if (current.state.selection.empty) return;
              settle = setTimeout(() => {
                if (view.isDestroyed) return;
                const ids = selectedPictures(view.state);
                if (!ids.length) return;
                const live = shownPictures(view);
                warmPictures(ids.map((id) => ({ id, image: live.get(id) })));
              }, SETTLE);
            },
            destroy() {
              clearTimeout(settle);
              controller.abort();
            },
          };
        },
      }),
    ];
  },
});
