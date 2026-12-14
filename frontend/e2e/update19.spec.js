// Copying takes the pictures along: the HTML on the clipboard holds them
// itself, so Word, Outlook and mail pages (which cannot fetch a picture that
// needs a sign-in) show them. Pasted back into a page they are the same
// attachments as before.
import { expect, test } from '@playwright/test';
import { api, clickInto, doc, editor, openNewPage, signIn, storedContent, waitForSaved } from './helpers.js';

let session;

test.beforeEach(async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  session = await signIn(page);
});

/** Upload a picture drawn in the browser; returns the id of the attachment. */
async function uploadPicture(page, pageId, { width = 400, height = 200, kind = 'flat', type = 'image/png', name = 'picture.png' } = {}) {
  return page.evaluate(
    async ({ pageId, width, height, kind, type, name, csrf }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (kind === 'photo') {
        // Like a photograph: colours that change from pixel to pixel (grain).
        const image = context.createImageData(width, height);
        let seed = 7;
        const grain = () => {
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          return (seed >> 16) % 13;
        };
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            const at = (y * width + x) * 4;
            image.data[at] = (x * 230) / width + grain();
            image.data[at + 1] = (y * 230) / height + grain();
            image.data[at + 2] = ((x + y) * 230) / (width + height) + grain();
            image.data[at + 3] = 255;
          }
        }
        context.putImageData(image, 0, 0);
      } else {
        context.fillStyle = kind === 'flat' ? '#4a90e8' : kind;
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#ffffff';
        context.font = '28px sans-serif';
        context.fillText('Screenshot', 20, 60);
      }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
      const form = new FormData();
      form.append('file', new File([blob], name, { type }));
      const response = await fetch(`/api/pages/${pageId}/files`, { method: 'POST', body: form, headers: { 'X-CSRF-Token': csrf } });
      if (!response.ok) throw new Error(`upload ${response.status}`);
      return (await response.json()).id;
    },
    { pageId, width, height, kind, type, name, csrf: session.csrf },
  );
}

const picture = (attachmentId, attrs = {}) => ({ type: 'image', attrs: { attachmentId, ...attrs } });
const todo = (text, checked, ...more) => ({
  type: 'taskItem',
  attrs: { checked },
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }, ...more],
});

/** A page with the given blocks (made by `build(ids)`), opened. */
async function pageWith(page, title, pictures, build) {
  const created = await api(page, session, 'POST', '/api/pages', {
    title,
    workspace_id: (await (await page.request.get('/api/bootstrap')).json()).workspaces.find((w) => w.kind === 'personal').id,
  });
  await page.goto(`/p/${created.id}`);
  const ids = [];
  for (const options of pictures) ids.push(await uploadPicture(page, created.id, options));
  const current = await (await page.request.get(`/api/pages/${created.id}`)).json();
  await api(page, session, 'PUT', `/api/pages/${created.id}/content`, { content: build(ids), base_revision: current.revision });
  await page.goto(`/p/${created.id}`);
  await expect(editor(page)).toBeVisible();
  return { id: created.id, ids };
}

/** What is on the clipboard: its kinds and its HTML. */
async function clipboard(page) {
  return page.evaluate(async () => {
    try {
      const [item] = await navigator.clipboard.read();
      const html = item.types.includes('text/html') ? await (await item.getType('text/html')).text() : '';
      const text = item.types.includes('text/plain') ? await (await item.getType('text/plain')).text() : '';
      return { types: [...item.types], html, text };
    } catch {
      // Being written this very moment: look again.
      return { types: [], html: '', text: '' };
    }
  });
}

/** The pictures of a piece of HTML, as an outside program meets them. */
const picturesOf = (page, html) =>
  page.evaluate((html) => {
    const holder = document.implementation.createHTMLDocument('').createElement('div');
    holder.innerHTML = html;
    return [...holder.querySelectorAll('img')].map((img) => ({
      src: img.getAttribute('src').slice(0, 40),
      width: Number(img.getAttribute('width')),
      height: Number(img.getAttribute('height')),
      attachment: img.closest('figure')?.getAttribute('data-attachment-id') ?? null,
    }));
  }, html);

/** Wait until every picture of the page is on the screen. */
async function picturesLoaded(page, count) {
  await expect(editor(page).locator('figure.image-block img')).toHaveCount(count);
  await expect
    .poll(() => editor(page).evaluate((el) => [...el.querySelectorAll('figure.image-block img')].every((img) => img.complete && img.naturalWidth > 0)))
    .toBe(true);
}

async function selectAll(page) {
  await editor(page).locator('p').first().click();
  await page.keyboard.press('Control+a');
}

test.describe('Copying with pictures', () => {
  test('a to-do list with a picture under every item arrives whole in another program', async ({ page, browser }) => {
    const { ids } = await pageWith(page, 'Shopping', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) =>
      doc('What to get', {
        type: 'taskList',
        content: [todo('Blue paint', false, picture(ids[0])), todo('Orange paint', true, picture(ids[1], { caption: 'The shade we chose' }))],
      }),
    );
    await picturesLoaded(page, 2);
    await selectAll(page);
    await page.keyboard.press('Control+c');

    const copied = await clipboard(page);
    expect(copied.text).toContain('Blue paint');
    expect(copied.html).toContain('Orange paint');
    expect(copied.html).toContain('The shade we chose');
    // No picture is an address any more: each one is in the HTML itself.
    expect(copied.html).not.toMatch(/src="[^"]*\/api\/files\//);
    const pictures = await picturesOf(page, copied.html);
    expect(pictures.map((item) => item.src.slice(0, 22))).toEqual(['data:image/png;base64,', 'data:image/png;base64,']);
    // Each still says which attachment it is, and how large it is to be shown.
    expect(pictures.map((item) => item.attachment)).toEqual(ids);
    expect(pictures.every((item) => item.width === 400 && item.height === 200)).toBe(true);

    // Somewhere that is not signed in (a mail page, a document): the pictures show.
    const outside = await browser.newContext();
    const other = await outside.newPage();
    await other.setContent('<div id="mail" contenteditable="true"></div>');
    await other.evaluate((html) => {
      document.querySelector('#mail').innerHTML = html;
    }, copied.html);
    await expect
      .poll(() => other.evaluate(() => [...document.querySelectorAll('#mail img')].map((img) => [img.complete, img.naturalWidth, img.naturalHeight])))
      .toEqual([
        [true, 400, 200],
        [true, 400, 200],
      ]);
    await expect(other.locator('#mail')).toContainText('Orange paint');
    await outside.close();
  });

  test('pasted back into a page the pictures are the same attachments; nothing is uploaded again', async ({ page }) => {
    const { ids } = await pageWith(page, 'Source', [{ kind: 'flat' }], (ids) =>
      doc('Before', { type: 'taskList', content: [todo('With a picture', true, picture(ids[0], { width: 50, align: 'left' }))] }, 'After'),
    );
    await picturesLoaded(page, 1);
    await selectAll(page);
    await page.keyboard.press('Control+c');
    await expect.poll(async () => (await clipboard(page)).html).toContain('data:image/png;base64,');

    const uploads = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/files$/.test(new URL(request.url()).pathname)) uploads.push(request.url());
    });
    const target = await openNewPage(page, session, { title: 'Target' });
    await editor(page).locator('p').first().click();
    await page.keyboard.press('Control+v');
    const figure = editor(page).locator('figure.image-block');
    await expect(figure.locator('img')).toHaveAttribute('src', `/api/files/${ids[0]}`);
    await expect(figure).toHaveAttribute('data-align', 'left');
    await expect(editor(page).locator('li[data-checked="true"]')).toContainText('With a picture');
    await waitForSaved(page);
    const stored = JSON.stringify(await storedContent(page, target.id));
    expect(stored).toContain(`"attachmentId":"${ids[0]}"`);
    expect(stored).toContain('"width":50');
    expect(stored).not.toContain('data:image');
    expect(uploads).toEqual([]);
  });

  test('a large photograph travels smaller, as JPEG; a screenshot stays exact', async ({ page }) => {
    await pageWith(
      page,
      'Sizes',
      [
        { kind: 'photo', width: 3000, height: 2000, type: 'image/jpeg', name: 'photo.jpg' },
        { kind: 'flat', width: 800, height: 400 },
      ],
      (ids) => doc('Two pictures', picture(ids[0], { width: 150 }), picture(ids[1], { width: 50 }), 'End'),
    );
    await picturesLoaded(page, 2);
    await selectAll(page);
    await page.keyboard.press('Control+c');
    const copied = await clipboard(page);
    const sizes = await page.evaluate(async (html) => {
      const holder = document.implementation.createHTMLDocument('').createElement('div');
      holder.innerHTML = html;
      const result = [];
      for (const img of holder.querySelectorAll('img')) {
        const image = new Image();
        image.src = img.getAttribute('src');
        await image.decode();
        result.push({
          kind: img.getAttribute('src').slice(5, 15),
          natural: [image.naturalWidth, image.naturalHeight],
          shown: [Number(img.getAttribute('width')), Number(img.getAttribute('height'))],
          bytes: img.getAttribute('src').length,
        });
      }
      return result;
    }, copied.html);
    // The photograph: at most 1600 px on its longer side, and wider than the
    // text here means as wide as the text there.
    expect(sizes[0].kind).toBe('image/jpeg');
    expect(sizes[0].natural).toEqual([1600, 1067]);
    expect(sizes[0].shown).toEqual([600, 400]);
    expect(sizes[0].bytes).toBeLessThan(1_500_000);
    // The screenshot: every pixel, and half the width of the text.
    expect(sizes[1].kind).toBe('image/png;');
    expect(sizes[1].natural).toEqual([800, 400]);
    expect(sizes[1].shown).toEqual([300, 150]);
  });

  test('cutting marked blocks takes their pictures; one picture alone is offered as a picture too', async ({ page }) => {
    const { id, ids } = await pageWith(page, 'Cut', [{ kind: 'flat' }], (ids) => doc('Keep this', 'Cut this', picture(ids[0]), 'And keep this'));
    await picturesLoaded(page, 1);

    // The picture alone, selected with a click.
    await editor(page).locator('figure.image-block img').click();
    await page.keyboard.press('Control+c');
    await expect.poll(async () => (await clipboard(page)).types).toContain('image/png');
    const alone = await clipboard(page);
    expect(alone.html).toContain('data:image/png;base64,');
    expect(alone.html).toContain(`data-attachment-id="${ids[0]}"`);
    const size = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      const bitmap = await createImageBitmap(await item.getType('image/png'));
      return [bitmap.width, bitmap.height];
    });
    expect(size).toEqual([400, 200]);

    // Two blocks marked and cut: the page loses them, the clipboard has both.
    await clickInto(editor(page).locator('p', { hasText: 'Cut this' }));
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(editor(page).locator('.is-block-selected')).toHaveCount(2);
    await page.keyboard.press('Control+x');
    await expect(editor(page).locator('figure.image-block')).toHaveCount(0);
    const cut = await clipboard(page);
    expect(cut.html).toContain('Cut this');
    expect(cut.html).toContain('data:image/png;base64,');
    expect(cut.html).not.toMatch(/src="[^"]*\/api\/files\//);
    // Only the picture file of the earlier copy is gone with it.
    expect(cut.types).not.toContain('image/png');

    // Pasted back: the same attachment, in its place.
    await clickInto(editor(page).locator('p', { hasText: 'And keep this' }));
    await page.keyboard.press('End');
    await page.keyboard.press('Control+v');
    await expect(editor(page).locator('figure.image-block img')).toHaveAttribute('src', `/api/files/${ids[0]}`);
    await waitForSaved(page);
    expect(JSON.stringify(await storedContent(page, id))).toContain(`"attachmentId":"${ids[0]}"`);
  });

  test('a picture far down the page, not loaded yet, follows a moment later', async ({ page }) => {
    const filler = Array.from({ length: 140 }, (_, index) => `Line ${index + 1} of a long text.`);
    await pageWith(page, 'Long', [{ kind: 'flat' }], (ids) => doc(...filler, picture(ids[0]), 'The end'));
    // Far below the window: the browser has not fetched it.
    const lazy = editor(page).locator('figure.image-block img');
    await expect(lazy).toHaveAttribute('loading', 'lazy');
    expect(await lazy.evaluate((img) => img.naturalWidth)).toBe(0);
    await selectAll(page);
    await page.keyboard.press('Control+c');
    await expect.poll(async () => (await clipboard(page)).html, { timeout: 10_000 }).toContain('data:image/png;base64,');
    const copied = await clipboard(page);
    expect(copied.html).toContain('Line 140 of a long text.');
    expect(copied.html).not.toMatch(/src="[^"]*\/api\/files\//);
    // Nothing was scrolled for it.
    expect(await page.locator('.view').evaluate((el) => el.scrollTop)).toBe(0);
  });

  test('"Copy page contents" has the pictures as well', async ({ page }) => {
    await pageWith(page, 'Whole page', [{ kind: 'flat' }], (ids) => doc('Some text', picture(ids[0], { caption: 'A caption' })));
    await picturesLoaded(page, 1);
    await page.getByRole('button', { name: 'Page menu' }).click();
    await page.getByRole('menuitem', { name: 'Copy page contents' }).click();
    await expect(page.locator('.toast')).toContainText('Page contents copied');
    const copied = await clipboard(page);
    expect(copied.html).toContain('<h1>Whole page</h1>');
    expect(copied.html).toContain('data:image/png;base64,');
    expect(copied.html).not.toMatch(/src="[^"]*\/api\/files\//);
    expect(copied.text).toContain('Some text');
  });
});

test.describe('A copy is whole the moment it is made', () => {
  test('many large pictures are all in it at once', async ({ page }) => {
    const photo = { kind: 'photo', width: 2400, height: 1600, type: 'image/jpeg', name: 'photo.jpg' };
    const { ids } = await pageWith(page, 'Album', Array(8).fill(photo), (ids) => doc('Album', ...ids.map((id) => picture(id, { width: 20 })), 'The end'));
    await picturesLoaded(page, 8);
    // What the copy event itself leaves behind: nothing may follow later.
    await page.evaluate(() => {
      window.copies = [];
      document.addEventListener('copy', (event) => window.copies.push(event.clipboardData.getData('text/html')));
    });
    await selectAll(page);
    await page.keyboard.press('Control+c');
    const [html] = await page.evaluate(() => window.copies);
    const pictures = await picturesOf(page, html);
    expect(pictures).toHaveLength(8);
    expect(pictures.every((item) => item.src.startsWith('data:image/jpeg;base64,'))).toBe(true);
    expect(pictures.map((item) => item.attachment)).toEqual(ids);
    await expect(page.locator('.toast')).toHaveCount(0);
    // Made ready once: copied again, they are simply put in.
    const started = Date.now();
    await page.keyboard.press('Control+c');
    const again = (await page.evaluate(() => window.copies)).at(-1);
    expect((again.match(/src="data:image\/jpeg/g) || []).length).toBe(8);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('"Copy selection" copies what is selected, from the toolbar and from the page menu', async ({ page }) => {
    const { ids } = await pageWith(page, 'Parts', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) =>
      doc('Leave this', 'Take this', picture(ids[0]), 'And leave this', picture(ids[1])),
    );
    await picturesLoaded(page, 2);
    await clickInto(editor(page).locator('p', { hasText: 'Take this' }));
    await editor(page).locator('figure.image-block img').first().click({ modifiers: ['Shift'] });
    await expect(editor(page).locator('.is-block-selected')).toHaveCount(2);

    await page.locator('.bubble-toolbar').getByRole('button', { name: 'Copy selection' }).click();
    await expect(page.locator('.toast').last()).toContainText('Selection copied, with 1 picture');
    const fromToolbar = await clipboard(page);
    expect(fromToolbar.html).toContain('Take this');
    expect(fromToolbar.html).not.toContain('eave this');
    expect((await picturesOf(page, fromToolbar.html)).map((item) => [item.src.slice(0, 22), item.attachment])).toEqual([['data:image/png;base64,', ids[0]]]);
    expect(fromToolbar.text).toContain('Take this');
    // Still selected.
    await expect(editor(page).locator('.is-block-selected')).toHaveCount(2);

    await page.evaluate(() => navigator.clipboard.writeText('something else'));
    await page.getByRole('button', { name: 'Page menu' }).click();
    await page.getByRole('menuitem', { name: 'Copy selection' }).click();
    await expect.poll(async () => (await clipboard(page)).html).toContain('data:image/png;base64,');
    expect((await clipboard(page)).html).not.toContain('eave this');

    // Nothing selected: nothing to offer.
    await clickInto(editor(page).locator('p', { hasText: 'And leave this' }));
    await page.getByRole('button', { name: 'Page menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Copy page contents' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Copy selection' })).toHaveCount(0);
  });
});

test.describe('A picture at the edge of what is selected', () => {
  const marked = (page) => editor(page).locator('.is-block-selected');
  /** The blocks of the page, in order: P:text or IMG. */
  const blocks = (page) =>
    editor(page).evaluate((el) => [...el.children].map((child) => (child.matches('figure') ? 'IMG' : `P:${child.textContent}`)).filter((item) => item !== 'P:'));
  const dataPictures = (html) => (html.match(/src="data:image\//g) || []).length;

  test('a selection dragged onto the last picture takes it in, and nothing moves', async ({ page }) => {
    await pageWith(page, 'Dragged', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) => doc('one', picture(ids[0]), 'two', picture(ids[1])));
    await picturesLoaded(page, 2);
    const first = await editor(page).locator('p', { hasText: 'one' }).boundingBox();
    const last = await editor(page).locator('figure.image-block').last().boundingBox();
    await page.mouse.move(first.x + 1, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(first.x + 80, first.y + 40, { steps: 6 });
    await page.mouse.move(last.x + last.width / 2, last.y + last.height / 2, { steps: 10 });
    // Where the browser ends the selection varies (before the picture, or in
    // the empty line after it); the picture under the pointer is shown as taken
    // in either way.
    const figure = editor(page).locator('figure.image-block').last();
    await expect
      .poll(async () => (await page.locator('.block-reach').count()) > 0 || (await figure.evaluate((el) => el.classList.contains('is-block-selected'))))
      .toBe(true);
    await page.mouse.up();
    await expect(marked(page)).toHaveCount(4);
    await expect(page.locator('.block-reach')).toHaveCount(0);
    expect(await blocks(page)).toEqual(['P:one', 'IMG', 'P:two', 'IMG']);

    await page.keyboard.press('Control+c');
    const copied = await clipboard(page);
    expect(dataPictures(copied.html)).toBe(2);
    expect(copied.html).not.toMatch(/src="[^"]*\/api\/files\//);

    // Upwards, onto a picture that is the first thing on the page.
    await pageWith(page, 'Dragged up', [{ kind: 'flat' }], (ids) => doc(picture(ids[0]), 'one', 'two'));
    await picturesLoaded(page, 1);
    const two = await editor(page).locator('p', { hasText: 'two' }).boundingBox();
    const top = await editor(page).locator('figure.image-block').boundingBox();
    await page.mouse.move(two.x + 30, two.y + two.height / 2);
    await page.mouse.down();
    await page.mouse.move(two.x + 60, two.y - 20, { steps: 6 });
    await page.mouse.move(top.x + top.width / 2, top.y + top.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(marked(page)).toHaveCount(3);
    expect(await blocks(page)).toEqual(['IMG', 'P:one', 'P:two']);
  });

  test('Shift+click reaches a picture, and starts from one', async ({ page }) => {
    const { id } = await pageWith(page, 'Clicked', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) => doc('one', picture(ids[0]), 'two', picture(ids[1])));
    await picturesLoaded(page, 2);
    await clickInto(editor(page).locator('p', { hasText: 'one' }));
    await editor(page).locator('figure.image-block img').last().click({ modifiers: ['Shift'] });
    await expect(marked(page)).toHaveCount(4);
    await page.keyboard.press('Control+c');
    expect(dataPictures((await clipboard(page)).html)).toBe(2);

    // From a selected picture to a line below: the two of them, deleted together.
    await page.keyboard.press('ArrowLeft');
    await editor(page).locator('figure.image-block img').first().click();
    await editor(page).locator('p', { hasText: 'two' }).click({ modifiers: ['Shift'], position: { x: 5, y: 8 } });
    await expect(marked(page)).toHaveCount(2);
    await page.keyboard.press('Delete');
    expect(await blocks(page)).toEqual(['P:one', 'IMG']);
    await page.keyboard.press('Control+z');
    expect(await blocks(page)).toEqual(['P:one', 'IMG', 'P:two', 'IMG']);
    await waitForSaved(page);
    expect((await storedContent(page, id)).content.filter((node) => node.type === 'image')).toHaveLength(2);
  });

  test('the keyboard marks pictures too; formatting and typing act on what is marked', async ({ page }) => {
    await pageWith(page, 'Keys', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) => doc(picture(ids[0]), 'one', picture(ids[1]), 'last'));
    await picturesLoaded(page, 2);
    await clickInto(editor(page).locator('p', { hasText: 'one' }));
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(marked(page)).toHaveCount(2);
    await page.keyboard.press('Shift+ArrowDown');
    await expect(marked(page)).toHaveCount(3);
    // One back, then upwards from the line: the first picture and the line.
    await page.keyboard.press('Shift+ArrowUp');
    await page.keyboard.press('Shift+ArrowUp');
    await page.keyboard.press('Shift+ArrowUp');
    await expect(marked(page)).toHaveCount(2);
    await expect(editor(page).locator('figure.image-block').first()).toHaveClass(/is-block-selected/);
    await page.keyboard.press('Control+b');
    await expect(editor(page).locator('p strong')).toHaveText('one');
    await page.keyboard.press('Control+c');
    expect(dataPictures((await clipboard(page)).html)).toBe(1);
    // Typing replaces the marked blocks, the picture with them.
    await page.keyboard.type('x');
    expect(await blocks(page)).toEqual(['P:x', 'IMG', 'P:last']);
  });

  test('on a page that cannot be edited Ctrl+A selects the page, not the window', async ({ page }) => {
    const { id } = await pageWith(page, 'Locked', [{ kind: 'flat' }, { kind: '#e8a04a' }], (ids) => doc(picture(ids[0]), 'one', 'two', picture(ids[1])));
    await api(page, session, 'PATCH', `/api/pages/${id}`, { locked: true });
    await page.goto(`/p/${id}`);
    await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
    await picturesLoaded(page, 2);

    await page.keyboard.press('Control+a');
    // Every block of the page (the empty line that ends it too).
    await expect(marked(page)).toHaveCount(await editor(page).locator(':scope > *').count());
    await expect(marked(page).filter({ has: page.locator('img') })).toHaveCount(2);
    await page.keyboard.press('Control+c');
    const all = await clipboard(page);
    expect(dataPictures(all.html)).toBe(2);
    expect(all.html).not.toMatch(/src="[^"]*\/api\/files\//);
    // Nothing of the window around the page.
    expect(all.text).not.toContain('Private');
    expect(all.html).not.toContain('topbar');
    expect(all.text).toContain('one');

    // Dragging works as on a page that can be edited.
    await editor(page).locator('p', { hasText: 'one' }).click();
    await expect(marked(page)).toHaveCount(0);
    const one = await editor(page).locator('p', { hasText: 'one' }).boundingBox();
    const last = await editor(page).locator('figure.image-block').last().boundingBox();
    await page.mouse.move(one.x + 1, one.y + one.height / 2);
    await page.mouse.down();
    await page.mouse.move(one.x + 60, one.y + 30, { steps: 6 });
    await page.mouse.move(last.x + last.width / 2, last.y + last.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(marked(page)).toHaveCount(3);
    await page.keyboard.press('Control+c');
    await expect.poll(async () => dataPictures((await clipboard(page)).html)).toBe(1);
    // Still the same page.
    expect(await blocks(page)).toEqual(['IMG', 'P:one', 'P:two', 'IMG']);

    // In a field, Ctrl+A is the field's.
    await page.getByRole('button', { name: 'Search' }).first().click();
    const field = page.locator('input[type="search"], .search-input, [role="dialog"] input').first();
    await field.fill('abc');
    await page.keyboard.press('Control+a');
    expect(await page.evaluate(() => String(getSelection()))).not.toContain('one');
  });
});

test.describe('Copying with pictures where the clipboard cannot wait (plain HTTP)', () => {
  test.beforeEach(async ({ page }) => {
    // What a page opened as http://192.168.… has: no asynchronous clipboard.
    await page.addInitScript(() => {
      window.ClipboardItem = undefined;
    });
  });

  /** The HTML a copy leaves, read at the end of the event itself. */
  const watchCopies = (page) =>
    page.evaluate(() => {
      window.copies = [];
      for (const type of ['copy', 'cut']) {
        document.addEventListener(type, (event) => window.copies.push(event.clipboardData.getData('text/html')));
      }
    });

  test('pictures on the screen are in the copy at once', async ({ page }) => {
    const { ids } = await pageWith(page, 'Plain', [{ kind: 'flat' }, { kind: 'photo', width: 900, height: 600, type: 'image/jpeg', name: 'p.jpg' }], (ids) =>
      doc('Text', picture(ids[0]), picture(ids[1]), 'More'),
    );
    await picturesLoaded(page, 2);
    await watchCopies(page);
    await selectAll(page);
    await page.keyboard.press('Control+c');
    const [html] = await page.evaluate(() => window.copies);
    const pictures = await picturesOf(page, html);
    expect(pictures.map((item) => item.src.slice(0, 15))).toEqual(['data:image/png;', 'data:image/jpeg']);
    expect(pictures.map((item) => item.attachment)).toEqual(ids);
    await expect(page.locator('.toast')).toHaveCount(0);
  });

  test('a picture that has not arrived yet is added a moment later, and the page says so', async ({ page }) => {
    const filler = Array.from({ length: 140 }, (_, index) => `Line ${index + 1} of a long text.`);
    await pageWith(page, 'Long plain', [{ kind: 'flat' }], (ids) => doc(...filler, picture(ids[0]), 'The end'));
    await watchCopies(page);
    await selectAll(page);
    await page.keyboard.press('Control+c');
    // Copied at once, without the picture the browser had not fetched…
    expect((await page.evaluate(() => window.copies))[0]).toMatch(/src="\/api\/files\//);
    // …and written again, whole, as soon as it is there.
    await expect(page.locator('.toast').last()).toContainText('The copy is whole now: 1 picture');
    const copies = await page.evaluate(() => window.copies);
    expect(copies).toHaveLength(2);
    expect(copies[1]).toContain('data:image/png;base64,');
    expect(copies[1]).toContain('Line 140 of a long text.');
    expect(copies[1]).not.toMatch(/src="[^"]*\/api\/files\//);
    // The selection is where it was.
    await expect(editor(page).locator('.is-block-selected').first()).toBeVisible();
    // From now on it is ready: the next copy has it at once, and says nothing.
    await expect(page.locator('.toast')).toHaveCount(0, { timeout: 8000 });
    await page.keyboard.press('Control+c');
    expect((await page.evaluate(() => window.copies)).at(-1)).toContain('data:image/png;base64,');
    await expect(page.locator('.toast')).toHaveCount(0);
  });

  test('what is selected is made ready before it is copied', async ({ page }) => {
    const filler = Array.from({ length: 140 }, (_, index) => `Line ${index + 1} of a long text.`);
    const { ids } = await pageWith(page, 'Ahead', [{ kind: 'flat' }], (ids) => doc(...filler, picture(ids[0]), 'The end'));
    await watchCopies(page);
    // Far below the window: not fetched. Selecting the page fetches it.
    expect(await editor(page).locator('figure.image-block img').evaluate((img) => img.naturalWidth)).toBe(0);
    const fetched = page.waitForResponse((response) => response.url().endsWith(`/api/files/${ids[0]}`));
    await selectAll(page);
    await fetched;
    await page.waitForTimeout(500);
    await page.keyboard.press('Control+c');
    const copies = await page.evaluate(() => window.copies);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toContain('data:image/png;base64,');
    expect(copies[0]).not.toMatch(/src="[^"]*\/api\/files\//);
    await expect(page.locator('.toast')).toHaveCount(0);
    // Nothing was scrolled for it.
    expect(await page.locator('.view').evaluate((el) => el.scrollTop)).toBe(0);
  });

  test('"Copy selection" waits for the pictures and copies once', async ({ page }) => {
    const filler = Array.from({ length: 140 }, (_, index) => `Line ${index + 1} of a long text.`);
    await pageWith(page, 'Command', [{ kind: 'flat' }], (ids) => doc(...filler, picture(ids[0]), 'The end'));
    await watchCopies(page);
    await selectAll(page);
    await page.getByRole('button', { name: 'Page menu' }).click();
    await page.getByRole('menuitem', { name: 'Copy selection' }).click();
    await expect(page.locator('.toast').last()).toContainText('Selection copied, with 1 picture');
    const copies = await page.evaluate(() => window.copies);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toContain('data:image/png;base64,');
    expect(copies[0]).toContain('The end');
  });
});
