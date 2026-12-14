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

const FILE_URL = /^(?:(https?:\/\/[^/]+))?\/api\/files\/([0-9a-f]{32})(?=$|[?#])/;
/** The longest side a copied picture keeps: plenty for a document or a mail. */
export const MAX_SIDE = 1600;
/** The width of the text of a Word page or a mail, in pixels. */
const TEXT_WIDTH = 600;
/** How much picture one copy may hold, in characters (about 48 MB of files). */
const MAX_TOTAL = 64 * 1024 * 1024;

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
export function whenReady(image, timeout = 20000) {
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

function draw(image) {
  const { naturalWidth, naturalHeight } = image;
  const scale = Math.min(1, MAX_SIDE / Math.max(naturalWidth, naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(naturalHeight * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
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
 * The picture as a data: address, with the size it had. Null when it cannot
 * be read (it did not load).
 */
export function encodePicture(image) {
  if (!isReady(image)) return null;
  try {
    const { canvas, context } = draw(image);
    const photograph = isPhotograph(context, canvas.width, canvas.height);
    const url = photograph ? canvas.toDataURL('image/jpeg', 0.9) : canvas.toDataURL('image/png');
    if (!url.startsWith('data:image/')) return null;
    return { url, width: image.naturalWidth, height: image.naturalHeight };
  } catch {
    return null;
  }
}

/** The picture as a PNG file, for programs that take pictures and no text. */
export function pictureBlob(image) {
  return new Promise((resolve, reject) => {
    try {
      draw(image).canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No picture'))), 'image/png');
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
 * ready, as long as `until` (a time of performance.now()) allows; `rest()`
 * waits for the others. Both say what is left.
 */
export function pictureCopy(html, { live = new Map() } = {}) {
  const holder = parseHtml(html);
  const pictures = picturesIn(holder);
  const encoded = new Map();
  let waiting = [];
  let total = 0;
  let missed = 0;

  const put = (picture, image) => {
    if (!encoded.has(picture.id)) encoded.set(picture.id, total < MAX_TOTAL ? encodePicture(image) : null);
    const result = encoded.get(picture.id);
    if (!result) {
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
        const shown = live.get(picture.id);
        const image = isReady(shown) ? shown : (picture.image ??= fetchPicture(picture.url));
        picture.image = image;
        if (encoded.has(picture.id) || (isReady(image) && performance.now() < until)) put(picture, image);
        else waiting.push(picture);
      }
      return { html: holder.innerHTML, waiting: waiting.length, missed };
    },
    /** `stale()` true: somebody copied something else meanwhile; stop. */
    async rest(stale = () => false) {
      for (const picture of waiting) {
        if (stale()) throw new DOMException('Another copy came first', 'AbortError');
        if (!encoded.has(picture.id)) {
          const image = await whenReady(picture.image);
          if (!image) encoded.set(picture.id, null);
          put(picture, image);
          // Between two pictures the page gets a moment to itself.
          await new Promise((resolve) => setTimeout(resolve, 0));
        } else {
          put(picture, picture.image);
        }
      }
      waiting = [];
      if (stale()) throw new DOMException('Another copy came first', 'AbortError');
      return { html: holder.innerHTML, missed };
    },
  };
}

/** Whether the clipboard can still be written a moment after the copy. */
export function canWriteLater() {
  return Boolean(window.isSecureContext && navigator.clipboard?.write && typeof window.ClipboardItem === 'function');
}

/**
 * HTML with its pictures inside, for copying a whole page. Where the
 * clipboard cannot wait (plain HTTP) only the pictures that are ready go in.
 */
export async function withPictures(html) {
  const copy = pictureCopy(html);
  if (!copy.count) return { html, missed: 0 };
  const first = copy.now(canWriteLater() ? performance.now() + 100 : Infinity);
  if (!first.waiting) return first;
  if (!canWriteLater()) return { html: first.html, missed: first.missed + first.waiting };
  return copy.rest();
}
