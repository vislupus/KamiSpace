// Pictures in what is copied.
//
// A picture in a page is an address on this server that only a signed-in
// browser may read. Copied as it is, Word, Outlook or a mail page gets the
// text and an address it cannot open: the pictures stay behind. So the
// pictures of a copied piece are put into the HTML itself (data: addresses),
// made smaller when they are very large, and travel with the text.
//
// The element that says which attachment a picture is (figure with
// data-attachment-id) is left as it was: pasted back into a page, the picture
// is the same attachment again and nothing is uploaded twice.
//
// A copy has to be whole when the copy event ends — whoever pastes a second
// later must not get half of the pictures. Making a picture ready takes time
// (a large photograph has to be decoded and drawn smaller), so it is done
// ahead: as soon as something is selected, its pictures are made ready in the
// background and kept (`prepared`). At the copy they are only put in.

const FILE_URL = /^(?:(https?:\/\/[^/]+))?\/api\/files\/([0-9a-f]{32})(?=$|[?#])/;
/** The longest side a copied picture keeps: plenty for a document or a mail. */
export const MAX_SIDE = 1600;
/** The width of the text of a Word page or a mail, in pixels. */
const TEXT_WIDTH = 600;
/** How much picture one copy may hold, in characters (about 48 MB of files). */
const MAX_TOTAL = 64 * 1024 * 1024;
/** How much is kept ready for copying, in characters. */
const PREPARED_MAX = 96 * 1024 * 1024;

/** A piece of HTML as elements that load nothing and run nothing. */
export function parseHtml(html) {
  const holder = document.implementation.createHTMLDocument('').createElement('div');
  holder.innerHTML = html;
  return holder;
}

/** The pictures of this server in a piece of HTML. */
export function picturesIn(holder) {
  const found = [];
  for (const img of holder.querySelectorAll('img[src]')) {
    const match = FILE_URL.exec(img.getAttribute('src'));
    if (!match || (match[1] && match[1] !== location.origin)) continue;
    found.push({ img, id: match[2], url: `/api/files/${match[2]}` });
  }
  return found;
}

/** A picture that starts loading now (at once there, if the page shows it). */
export function fetchPicture(url) {
  const image = new Image();
  image.decoding = 'sync';
  image.src = url;
  return image;
}

export const isReady = (image) => Boolean(image?.complete && image.naturalWidth > 0);

/** Waits for a picture; null when it cannot be had. */
export function whenReady(image, timeout = 60000) {
  if (image.complete) return Promise.resolve(image.naturalWidth > 0 ? image : null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeout);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    image.addEventListener('load', () => done(image), { once: true });
    image.addEventListener('error', () => done(null), { once: true });
  });
}

/** The size a picture is copied at. */
function fitted(image) {
  const { naturalWidth, naturalHeight } = image;
  const scale = Math.min(1, MAX_SIDE / Math.max(naturalWidth, naturalHeight));
  return { width: Math.max(1, Math.round(naturalWidth * scale)), height: Math.max(1, Math.round(naturalHeight * scale)) };
}

function draw(source, { width, height }) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  return { canvas, context };
}

/**
 * A photograph is far smaller as JPEG; a screenshot or a drawing stays exact,
 * and small, as PNG. What tells them apart is what makes PNG small: flat
 * areas, where a pixel is the same as the one beside it. In a photograph
 * hardly any two neighbours are alike. See-through parts need PNG anyway.
 */
function isPhotograph(context, width, height) {
  if (width < 64 || height < 64) return false;
  const { data } = context.getImageData(0, 0, width, height);
  const columns = Math.min(width - 1, 100);
  const rows = Math.min(height, 80);
  let alike = 0;
  for (let row = 0; row < rows; row += 1) {
    const y = Math.floor(((row + 0.5) * height) / rows);
    for (let column = 0; column < columns; column += 1) {
      const x = Math.floor(((column + 0.5) * (width - 1)) / columns);
      const at = (y * width + x) * 4;
      if (data[at + 3] < 250) return false;
      if (data[at] === data[at + 4] && data[at + 1] === data[at + 5] && data[at + 2] === data[at + 6]) alike += 1;
    }
  }
  return alike < rows * columns * 0.5;
}

/**
 * The picture as a data: address, with the size it had — made right now,
 * holding the page up while it is. Null when it cannot be read (it did not
 * load).
 */
export function encodePicture(image) {
  if (!isReady(image)) return null;
  try {
    const { canvas, context } = draw(image, fitted(image));
    const photograph = isPhotograph(context, canvas.width, canvas.height);
    const url = photograph ? canvas.toDataURL('image/jpeg', 0.9) : canvas.toDataURL('image/png');
    if (!url.startsWith('data:image/')) return null;
    return { url, width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    return null;
  }
}

/**
 * The same, without holding the page up: the browser decodes and shrinks the
 * picture and writes the file on the side.
 */
async function encodeGently(image) {
  if (!isReady(image)) return null;
  try {
    const size = fitted(image);
    let source = image;
    if (typeof createImageBitmap === 'function') {
      try {
        source = await createImageBitmap(image, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' });
      } catch {
        source = image;
      }
    }
    const { canvas, context } = draw(source, size);
    source.close?.();
    const type = isPhotograph(context, size.width, size.height) ? 'image/jpeg' : 'image/png';
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
    if (!blob) return null;
    const url = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
    return url.startsWith('data:image/') ? { url, width: image.naturalWidth, height: image.naturalHeight } : null;
  } catch {
    return null;
  }
}

// ---- pictures made ready ahead ------------------------------------------------

/** Ready pictures by attachment, the one used longest ago first. */
const prepared = new Map();
let preparedSize = 0;
/** Being made ready: attachment → promise of the result. */
const inflight = new Map();

function remember(id, result) {
  if (!result) return result;
  const before = prepared.get(id);
  if (before) {
    preparedSize -= before.url.length;
    prepared.delete(id);
  }
  prepared.set(id, result);
  preparedSize += result.url.length;
  for (const [key, value] of prepared) {
    if (preparedSize <= PREPARED_MAX || key === id) break;
    prepared.delete(key);
    preparedSize -= value.url.length;
  }
  return result;
}

/** A picture that is ready to be copied, or null. */
function readyPicture(id) {
  const result = prepared.get(id);
  // Used again: the last to be dropped.
  if (result) remember(id, result);
  return result ?? null;
}

/** Makes a picture ready (once, whoever asks); resolves to it, or to null. */
export function preparePicture(id, image = null) {
  const result = readyPicture(id);
  if (result) return Promise.resolve(result);
  let job = inflight.get(id);
  if (!job) {
    job = whenReady(image ?? fetchPicture(`/api/files/${id}`))
      .then((loaded) => (loaded ? encodeGently(loaded) : null))
      .then((made) => remember(id, made))
      .finally(() => inflight.delete(id));
    inflight.set(id, job);
  }
  return job;
}

let queue = [];
let workers = 0;

async function work() {
  workers += 1;
  try {
    for (;;) {
      const next = queue.shift();
      if (!next) break;
      await preparePicture(next.id, isReady(next.image) ? next.image : null);
      // The page gets a moment to itself between two pictures.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    workers -= 1;
  }
}

/**
 * Make these pictures ready in the background: [{ id, image? }], `image`
 * being the picture as the page shows it (when it has loaded it). A new list
 * replaces what was still waiting of the old one.
 */
export function warmPictures(pictures) {
  const seen = new Set();
  queue = pictures.filter(({ id }) => {
    if (seen.has(id) || prepared.has(id) || inflight.has(id)) return false;
    seen.add(id);
    return true;
  });
  // Two at a time: a large photograph takes a lot of memory while it is read.
  while (workers < 2 && queue.length) work();
}

/** The picture as a PNG file, for programs that take pictures and no text. */
export function pictureBlob(image) {
  return new Promise((resolve, reject) => {
    try {
      draw(image, fitted(image)).canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No picture'))), 'image/png');
    } catch (error) {
      reject(error);
    }
  });
}

/** Puts an encoded picture into its place in the HTML. */
function place(img, encoded) {
  img.setAttribute('src', encoded.url);
  img.removeAttribute('srcset');
  // Programs outside know nothing of the page's layout: the picture says how
  // large it is. As wide as the text here means as wide as the text there.
  const figure = img.closest('figure[data-attachment-id]');
  const share = Number(figure?.getAttribute('data-width')) || 0;
  const width = Math.max(1, Math.round(share ? Math.min(1, share / 100) * TEXT_WIDTH : Math.min(encoded.width, TEXT_WIDTH)));
  img.setAttribute('width', String(width));
  img.setAttribute('height', String(Math.max(1, Math.round((width * encoded.height) / encoded.width))));
  img.style.maxWidth = '100%';
  img.style.height = 'auto';
  if (figure) {
    figure.style.margin = '1em 0';
    figure.style.textAlign = figure.getAttribute('data-align') || 'center';
  }
}

/**
 * Work on the pictures of one copy. `now()` puts in every picture that is
 * ready — made ready ahead, or on the screen and made ready on the spot, as
 * long as `until` (a time of performance.now()) allows; `rest()` waits for
 * the others. Both say what is left.
 */
export function pictureCopy(html, { live = new Map() } = {}) {
  const holder = parseHtml(html);
  const pictures = picturesIn(holder);
  let waiting = [];
  let total = 0;
  let missed = 0;

  const put = (picture, result) => {
    if (!result || total >= MAX_TOTAL) {
      missed += 1;
      return;
    }
    total += result.url.length;
    place(picture.img, result);
  };

  return {
    count: pictures.length,
    /** The only thing copied is one picture. */
    single:
      pictures.length === 1 && holder.children.length === 1 && holder.firstElementChild.contains(pictures[0].img)
        ? pictures[0]
        : null,
    now(until = Infinity) {
      waiting = [];
      for (const picture of pictures) {
        let result = readyPicture(picture.id);
        if (!result) {
          const shown = live.get(picture.id);
          picture.image ??= isReady(shown) ? shown : fetchPicture(picture.url);
          if (!isReady(picture.image) || performance.now() >= until) {
            waiting.push(picture);
            continue;
          }
          result = remember(picture.id, encodePicture(picture.image));
        }
        put(picture, result);
      }
      return { html: holder.innerHTML, waiting: waiting.length, missed };
    },
    /** `stale()` true: somebody copied something else meanwhile; stop. */
    async rest(stale = () => false) {
      const left = waiting;
      waiting = [];
      const made = new Map();
      let next = 0;
      const worker = async () => {
        while (next < left.length && !stale()) {
          const picture = left[next];
          next += 1;
          made.set(picture, await preparePicture(picture.id, picture.image));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (stale()) throw new DOMException('Another copy came first', 'AbortError');
      for (const picture of left) put(picture, made.get(picture) ?? null);
      return { html: holder.innerHTML, missed };
    },
  };
}

/** Whether the clipboard can still be written a moment after the copy. */
export function canWriteLater() {
  return Boolean(window.isSecureContext && navigator.clipboard?.write && typeof window.ClipboardItem === 'function');
}

/**
 * HTML with its pictures inside, for a copy that can wait until they are all
 * there (a command, not Ctrl+C). `onWait(count)` is told when it has to wait.
 */
export async function withPictures(html, { live, onWait } = {}) {
  const copy = pictureCopy(html, { live });
  if (!copy.count) return { html, count: 0, missed: 0 };
  // What is ready goes in at once; the rest is made ready on the side.
  const first = copy.now(performance.now() + 50);
  if (!first.waiting) return { html: first.html, count: copy.count, missed: first.missed };
  onWait?.(first.waiting);
  const rest = await copy.rest();
  return { html: rest.html, count: copy.count, missed: rest.missed };
}
