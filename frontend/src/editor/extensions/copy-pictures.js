// Copying a piece of a page takes its pictures along.
//
// What the editor puts on the clipboard names its pictures by address, and
// those addresses open only for a signed-in browser — Word, Outlook and mail
// pages showed the text without them. After the editor has filled the
// clipboard, the pictures are put into the HTML itself (lib/clipboard-pictures.js).
//
// A copy has to be complete when the event ends, so pictures that are on the
// screen go in right there. The ones that are not loaded yet (far down a long
// page), or that would hold the page up, follow through the asynchronous
// clipboard a moment later — which browsers offer on HTTPS and localhost only.
// One picture copied alone is offered as a picture file too, for programs
// that take no text (a chat, a drawing program).
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { claimClipboard } from '../../lib/clipboard.js';
import { canWriteLater, isReady, pictureBlob, pictureCopy, whenReady } from '../../lib/clipboard-pictures.js';
import { toast } from '../../lib/toast.js';
import { plural } from '../../lib/i18n.js';

/** How long pictures may hold up a copy when the rest can follow (ms). */
const BUDGET = 250;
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

function finishLater(copy, text) {
  const claim = claimClipboard();
  const stale = () => claim.stale;
  const html = copy.rest(stale);
  const items = {
    'text/html': html.then((ready) => new Blob([ready.html], { type: 'text/html' })),
    'text/plain': new Blob([text], { type: 'text/plain' }),
  };
  if (copy.single) {
    items['image/png'] = whenReady(copy.single.image).then((image) => {
      if (!image) throw new Error('The picture did not load');
      return pictureBlob(image);
    });
  }
  // Only said when it takes long enough to be noticed.
  let notice = null;
  const slow = setTimeout(() => {
    notice = toast(plural(copy.count, 'Adding {count} picture to the copy…', 'Adding {count} pictures to the copy…'), {
      duration: 60000,
    });
  }, 700);
  const done = () => {
    clearTimeout(slow);
    notice?.dismiss();
  };
  navigator.clipboard.write([new ClipboardItem(items)]).then(
    async () => {
      done();
      const { missed } = await html;
      if (missed) tellMissed(missed);
    },
    () => {
      done();
      // Something else was copied meanwhile: nothing to say. Otherwise the
      // clipboard keeps what the copy itself put there, without these pictures.
      if (!claim.stale) tellMissed(copy.count);
    },
  );
}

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
            const later = canWriteLater();
            const first = copy.now(later ? performance.now() + BUDGET : Infinity);
            data.setData('text/html', first.html);
            if (later && (first.waiting || copy.single)) {
              finishLater(copy, data.getData('text/plain'));
            } else if (first.waiting) {
              // No second chance on plain HTTP. The pictures are loading now.
              toast(
                plural(
                  first.waiting,
                  '{count} picture was not loaded yet and is missing from the copy. Copy again in a moment.',
                  '{count} pictures were not loaded yet and are missing from the copy. Copy again in a moment.',
                ),
              );
            } else if (first.missed) {
              tellMissed(first.missed);
            }
          };
          for (const type of ['copy', 'cut']) {
            view.dom.addEventListener(type, before, { capture: true, signal });
            // Added after the editor's own listener, so it runs after it.
            view.dom.addEventListener(type, after, { signal });
          }
          return { destroy: () => controller.abort() };
        },
      }),
    ];
  },
});
