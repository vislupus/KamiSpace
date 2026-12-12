// Enter in the title opens a line at the top; pictures, frames and cards can
// be wider than the text; a picture can be commented on; a database page can
// be shown in its parent page (and turned back into a page of its own).
import { expect, test } from '@playwright/test';
import { api, blockTexts, doc, editor, focusEditor, openNewPage, signIn, storedContent, waitForSaved } from './helpers.js';

const SHOTS = process.env.KAMISPACE_SHOTS;
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

let session;

test.beforeEach(async ({ page }) => {
  session = await signIn(page);
});

/** The left and right edge of the text column. */
const column = (page) =>
  editor(page).evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { left: rect.left + parseFloat(style.paddingLeft), right: rect.right - parseFloat(style.paddingRight) };
  });

async function pastePicture(page) {
  const uri = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    const context = canvas.getContext('2d');
    context.fillStyle = '#4a90e8';
    context.fillRect(0, 0, 400, 200);
    return canvas.toDataURL('image/png');
  });
  await page.evaluate((uri) => {
    const transfer = new DataTransfer();
    transfer.setData('text/html', `<p><img src="${uri}"></p>`);
    document
      .querySelector('.doc')
      .dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, uri);
  const figure = editor(page).locator('figure.image-block');
  await expect(figure.locator('img')).toHaveAttribute('src', /^\/api\/files\/[0-9a-f]{32}$/);
  await expect.poll(() => figure.locator('img').evaluate((img) => img.naturalWidth)).toBe(400);
  return figure;
}

/** Drag a width handle of `block` sideways by `dx` pixels. */
async function dragHandle(page, block, side, dx) {
  await block.hover({ position: { x: 30, y: 12 } });
  const handle = block.locator(`.width-handle-${side}`).first();
  await expect(handle).toHaveCSS('opacity', '1');
  const box = await handle.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
}

test.describe('The title', () => {
  test('Enter opens an empty line above everything else', async ({ page }) => {
    const created = await openNewPage(page, session, { title: 'Plan', content: doc('Alpha', 'Bravo') });
    const title = page.locator('.page-title');
    await title.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    // The new line is the first one, and the caret is in it.
    await expect(editor(page).locator(':scope > p')).toHaveCount(3);
    await expect(editor(page).locator(':scope > p').first()).toHaveText('');
    await page.keyboard.type('New first line');
    expect(await blockTexts(page)).toEqual(['New first line', 'Alpha', 'Bravo']);
    await expect(title).toHaveValue('Plan');
    await waitForSaved(page);
    const stored = await storedContent(page, created.id);
    expect(stored.content.map((node) => node.content?.[0]?.text ?? '')).toEqual(['New first line', 'Alpha', 'Bravo']);

    // In the middle of the title too: the title is not cut in two.
    await title.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Very first');
    expect(await blockTexts(page)).toEqual(['Very first', 'New first line', 'Alpha', 'Bravo']);
    await expect(title).toHaveValue('Plan');
    // One step back takes the line away again.
    await page.keyboard.press('ArrowUp');
    await expect(title).toBeFocused();
  });

  test('an empty page keeps its one line; a heading at the top is pushed down', async ({ page }) => {
    await openNewPage(page, session, { title: 'Empty' });
    await page.locator('.page-title').click();
    await page.keyboard.press('Enter');
    await expect(editor(page).locator(':scope > *')).toHaveCount(1);
    await page.keyboard.type('Body');
    expect(await blockTexts(page)).toEqual(['Body']);

    await openNewPage(page, session, {
      title: 'With a heading',
      content: doc({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Section' }] }, 'Text'),
    });
    await page.locator('.page-title').click();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Intro');
    expect(await editor(page).evaluate((el) => [...el.children].map((child) => `${child.tagName}:${child.textContent}`))).toEqual([
      'P:Intro',
      'H2:Section',
      'P:Text',
    ]);
  });

  test('there is more air between the title and the text', async ({ page }) => {
    await openNewPage(page, session, { title: 'Air', content: doc('First line') });
    const ratio = await editor(page).evaluate((el) => {
      const style = getComputedStyle(el);
      return parseFloat(style.paddingTop) / parseFloat(style.fontSize);
    });
    expect(ratio).toBeCloseTo(1.45, 2);
  });
});

test.describe('Wider than the text', () => {
  test.use({ viewport: { width: 1700, height: 900 } });

  test('a picture is dragged wider than the column, stays centred and is kept', async ({ page }) => {
    const created = await openNewPage(page, session, { title: 'Wide picture' });
    await focusEditor(page);
    const figure = await pastePicture(page);
    const frame = figure.locator('.image-frame');
    const text = await column(page);
    const centre = (text.left + text.right) / 2;

    await dragHandle(page, frame, 'right', 320);
    const wide = await frame.boundingBox();
    expect(wide.width).toBeGreaterThan(text.right - text.left + 100);
    expect(wide.x).toBeLessThan(text.left - 40);
    expect(Math.abs(wide.x + wide.width / 2 - centre)).toBeLessThan(3);
    // The picture fills its frame.
    const picture = await figure.locator('img').boundingBox();
    expect(Math.abs(picture.width - wide.width)).toBeLessThan(2);
    await shot(page, 'wide-picture');

    await waitForSaved(page);
    const stored = (await storedContent(page, created.id)).content.find((node) => node.type === 'image');
    expect(stored.attrs.width).toBeGreaterThan(110);
    expect(stored.attrs.width).toBeLessThanOrEqual(250);

    // The handle of the block stands beside the picture, not on it.
    await figure.locator('img').hover({ position: { x: 200, y: 40 } });
    await expect(page.locator('.block-handle')).toBeVisible();
    const handle = await page.locator('.block-handle').boundingBox();
    expect(handle.x + handle.width).toBeLessThanOrEqual(wide.x + 2);

    // Kept after a reload; on a narrow window it is shown as wide as there is room.
    await page.reload();
    await expect.poll(async () => (await frame.boundingBox()).width).toBeGreaterThan(text.right - text.left + 100);
    await page.setViewportSize({ width: 1000, height: 800 });
    await expect
      .poll(async () => {
        const box = await frame.boundingBox();
        const view = await page.locator('.view').boundingBox();
        return box.x >= view.x && box.x + box.width <= view.x + view.width;
      })
      .toBe(true);
    expect((await storedContent(page, created.id)).content.find((node) => node.type === 'image').attrs.width).toBe(
      stored.attrs.width,
    );

    // Hiding the sidebar gives it room again, without the window changing.
    await page.setViewportSize({ width: 1250, height: 800 });
    await expect.poll(async () => (await frame.boundingBox()).width).toBeLessThan(900);
    const squeezed = (await frame.boundingBox()).width;
    await page.keyboard.press('Control+\\');
    await expect.poll(async () => (await frame.boundingBox()).width).toBeGreaterThan(squeezed + 100);
    await page.keyboard.press('Control+\\');
    await expect.poll(async () => Math.abs((await frame.boundingBox()).width - squeezed)).toBeLessThan(3);

    // Aligned to the left it only grows to the right.
    await page.setViewportSize({ width: 1700, height: 900 });
    await figure.locator('img').hover();
    await figure.getByRole('button', { name: 'Align' }).click();
    await page.getByRole('menuitem', { name: 'Left', exact: true }).click();
    await expect(figure).toHaveAttribute('data-align', 'left');
    const now = await column(page);
    await expect.poll(async () => Math.abs((await frame.boundingBox()).x - now.left)).toBeLessThan(2);
    expect((await frame.boundingBox()).width).toBeGreaterThan(now.right - now.left + 100);

    // "Original size" takes the width away.
    await figure.locator('img').hover();
    await figure.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Original size' }).click();
    await expect.poll(async () => (await frame.boundingBox()).width).toBeLessThan(410);
  });

  test('an embedded page, a bookmark and a previewed PDF get wider too', async ({ page }) => {
    const created = await openNewPage(page, session, {
      title: 'Wide blocks',
      content: doc(
        'Text above',
        { type: 'embed', attrs: { url: 'https://example.com/board', height: 200 } },
        { type: 'bookmark', attrs: { url: 'https://example.com/article', title: 'An article' } },
        'Text below',
      ),
    });
    const text = await column(page);
    const centre = (text.left + text.right) / 2;
    const full = text.right - text.left;

    const embed = editor(page).locator('.embed');
    await expect(embed).toHaveClass(/is-sizable/);
    await dragHandle(page, embed, 'right', 150);
    await expect(embed).toHaveClass(/is-sized/);
    let box = await embed.boundingBox();
    expect(box.width).toBeGreaterThan(full + 200);
    expect(Math.abs(box.x + box.width / 2 - centre)).toBeLessThan(3);

    // A card is made narrower from its left edge, and stays in the middle.
    const card = editor(page).locator('.bookmark');
    await dragHandle(page, card, 'left', 120);
    box = await card.boundingBox();
    expect(box.width).toBeLessThan(full - 200);
    expect(Math.abs(box.x + box.width / 2 - centre)).toBeLessThan(3);
    // …and wider than the text from the right one.
    await dragHandle(page, card, 'right', 300);
    box = await card.boundingBox();
    expect(box.width).toBeGreaterThan(full + 200);
    await shot(page, 'wide-blocks');

    await waitForSaved(page);
    const stored = (await storedContent(page, created.id)).content;
    expect(stored.find((node) => node.type === 'embed').attrs.width).toBeGreaterThan(125);
    expect(stored.find((node) => node.type === 'bookmark').attrs.width).toBeGreaterThan(125);
    // The link of the card still opens the site, the frame is still there.
    await expect(card.locator('a.bookmark-title')).toHaveAttribute('href', 'https://example.com/article');
    await expect(embed.locator('iframe')).toHaveCount(1);

    await page.reload();
    await expect.poll(async () => (await embed.boundingBox()).width).toBeGreaterThan(full + 200);
    await expect.poll(async () => (await card.boundingBox()).width).toBeGreaterThan(full + 200);
  });

  test('inside a toggle a wide block stays within it; a file is wide only while previewed', async ({ page }) => {
    await openNewPage(page, session, {
      title: 'Nested',
      content: doc(
        {
          type: 'details',
          attrs: { open: true, level: 0 },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] },
            {
              type: 'detailsContent',
              content: [{ type: 'bookmark', attrs: { url: 'https://example.com/inner', title: 'Inner', width: 200 } }],
            },
          ],
        },
        'After',
      ),
    });
    const text = await column(page);
    const inner = await editor(page).locator('.bookmark').boundingBox();
    expect(inner.x).toBeGreaterThanOrEqual(text.left);
    expect(inner.x + inner.width).toBeLessThanOrEqual(text.right + 1);

    // A PDF: a plain row is as wide as the text, its preview can be wider.
    await focusEditor(page);
    await page.evaluate(() => {
      const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'report.pdf', { type: 'application/pdf' }));
      const target = document.querySelector('.doc');
      const rect = target.lastElementChild.getBoundingClientRect();
      target.dispatchEvent(
        new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 5 }),
      );
    });
    const file = editor(page).locator('.attachment');
    await expect(file.locator('.attachment-meta')).toContainText('PDF');
    await expect(file).not.toHaveClass(/is-sizable/);
    await expect(file.locator('.width-handle').first()).toBeHidden();
    await file.getByRole('button', { name: 'Preview' }).click();
    await expect(file).toHaveClass(/is-sizable/);
    await dragHandle(page, file, 'right', 200);
    await expect.poll(async () => (await file.boundingBox()).width).toBeGreaterThan(text.right - text.left + 300);
    await file.getByRole('button', { name: 'Hide preview' }).click();
    await expect.poll(async () => Math.abs((await file.boundingBox()).width - (text.right - text.left))).toBeLessThan(2);
    await file.getByRole('button', { name: 'Preview' }).click();
    await expect.poll(async () => (await file.boundingBox()).width).toBeGreaterThan(text.right - text.left + 300);
  });
});

test.describe('Comments on a picture', () => {
  test('a picture gets a discussion of its own, opened from the mark on it', async ({ page }) => {
    const created = await openNewPage(page, session, { title: 'Album' });
    await focusEditor(page);
    const figure = await pastePicture(page);
    const mark = figure.locator('.image-comments');
    await expect(mark).toBeHidden();

    await figure.locator('img').hover();
    await figure.locator('.image-tools').getByRole('button', { name: 'Comment' }).click();
    await page.getByPlaceholder('Add a comment…').fill('Crop the left side');
    await page.keyboard.press('Enter');

    await expect(mark).toBeVisible();
    await expect(mark).toHaveText('1');
    await expect(page.locator('.comments-button .topbar-count')).toHaveText('1');
    await waitForSaved(page);
    const stored = (await storedContent(page, created.id)).content.find((node) => node.type === 'image');
    expect(stored.attrs.comment).toMatch(/^[A-Za-z0-9_-]{4,24}$/);
    const threads = (await (await page.request.get(`/api/pages/${created.id}/comments`)).json()).threads;
    expect(threads.map((thread) => thread.key)).toEqual([stored.attrs.comment]);
    expect(threads[0].quote).toContain('Image');

    // The mark opens the discussion; an answer joins it.
    await mark.click();
    const popover = page.locator('.comments-popover');
    await expect(popover.locator('.comment-body')).toHaveText('Crop the left side');
    await popover.getByPlaceholder('Reply…').fill('Done.');
    await page.keyboard.press('Enter');
    await expect(popover.locator('.comment')).toHaveCount(2);
    await expect(mark).toHaveText('2');
    await shot(page, 'picture-comment');
    await page.keyboard.press('Escape');

    // The comment tool continues the same discussion instead of starting another.
    await figure.locator('img').hover();
    await figure.locator('.image-tools').getByRole('button', { name: 'Comment' }).click();
    await expect(page.locator('.comments-popover .comment')).toHaveCount(2);
    await page.locator('.comments-popover').getByRole('button', { name: 'Resolve' }).click();
    await expect(mark).toBeHidden();
    await expect(page.locator('.comments-button .topbar-count')).toBeHidden();

    // From the list of all discussions it can be opened again, and the picture found.
    await page.getByRole('button', { name: 'Comments' }).click();
    const panel = page.locator('.comments-panel');
    await expect(panel.locator('.comment-thread.is-resolved .comment')).toHaveCount(2);
    await panel.getByRole('button', { name: 'Reopen' }).click();
    await expect(mark).toBeVisible();
    await expect(mark).toHaveText('2');

    await page.reload();
    await expect(mark).toBeVisible();
    await expect(mark).toHaveText('2');
    // The picture is still a picture: its size and caption tools work as before.
    await figure.locator('img').hover();
    await expect(figure.locator('.image-tools')).toHaveCSS('opacity', '1');
  });
});

test.describe('A database page shown in its parent', () => {
  async function hostWithDatabase(page) {
    const host = await api(page, session, 'POST', '/api/pages', {
      title: 'Project home',
      workspace_id: (await (await page.request.get('/api/bootstrap')).json()).workspaces.find((w) => w.kind === 'personal').id,
    });
    const database = await api(page, session, 'POST', '/api/databases', { parent_id: host.id, title: 'Tasks', view: 'table' });
    await api(page, session, 'POST', `/api/databases/${database.id}/rows`, { title: 'Write the plan' });
    const current = await (await page.request.get(`/api/pages/${host.id}`)).json();
    await api(page, session, 'PUT', `/api/pages/${host.id}/content`, {
      content: doc('Intro', { type: 'pageLink', attrs: { pageId: database.id } }, 'Outro'),
      base_revision: current.revision,
    });
    return { host, database };
  }
  const kinds = async (page, id) => (await storedContent(page, id)).content.map((node) => node.type);

  test('"Turn into inline" on the database page puts the table into the parent', async ({ page }) => {
    const { host, database } = await hostWithDatabase(page);
    await page.goto(`/p/${database.id}`);
    await expect(page.locator('.db-table, .database')).toBeVisible();
    await page.getByRole('button', { name: 'Page menu' }).click();
    await page.getByRole('menuitem', { name: 'Turn into inline' }).click();

    // The parent opens, with the table where the link was.
    await expect(page).toHaveURL(new RegExp(`/p/${host.id}$`));
    const block = editor(page).locator('.database-block');
    await expect(block).toBeVisible();
    await expect(block).toContainText('Write the plan');
    await expect(editor(page).locator('.page-link')).toHaveCount(0);
    expect(await kinds(page, host.id)).toEqual(['paragraph', 'database', 'paragraph']);
    expect(await blockTexts(page)).toContain('Intro');
    await shot(page, 'database-inline');

    // Opened as a page, the menu now offers the way back.
    await page.goto(`/p/${database.id}`);
    await page.getByRole('button', { name: 'Page menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Turn into inline' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Turn into page' }).click();
    await expect(page.locator('.toast')).toContainText('links to this database');
    expect(await kinds(page, host.id)).toEqual(['paragraph', 'pageLink', 'paragraph']);
    // The rows were never touched.
    const rows = (await (await page.request.get(`/api/databases/${database.id}`)).json()).rows;
    expect(rows.map((row) => row.title)).toEqual(['Write the plan']);
  });

  test('in the parent, the block menu turns the link into the table and back', async ({ page }) => {
    const { host, database } = await hostWithDatabase(page);
    await page.goto(`/p/${host.id}`);
    const link = editor(page).locator('.page-link');
    await expect(link).toContainText('Tasks');

    await link.hover({ position: { x: 20, y: 8 } });
    await expect(page.locator('.block-handle')).toBeVisible();
    await page.locator('.block-grip').click();
    await page.getByRole('menuitem', { name: 'Turn into inline' }).click();
    const block = editor(page).locator('.database-block');
    await expect(block).toContainText('Write the plan');
    await expect(link).toHaveCount(0);
    await waitForSaved(page);
    expect(await kinds(page, host.id)).toEqual(['paragraph', 'database', 'paragraph']);

    // One undo brings the link back; redo the table.
    await editor(page).locator('p', { hasText: 'Intro' }).click();
    await page.keyboard.press('Control+z');
    await expect(link).toHaveCount(1);
    await page.keyboard.press('Control+Shift+z');
    await expect(block).toHaveCount(1);

    await block.hover({ position: { x: 20, y: 8 } });
    await expect(page.locator('.block-handle')).toBeVisible();
    await page.locator('.block-grip').click();
    await page.getByRole('menuitem', { name: 'Turn into page' }).click();
    await expect(link).toContainText('Tasks');
    await expect(block).toHaveCount(0);
    await waitForSaved(page);
    expect(await kinds(page, host.id)).toEqual(['paragraph', 'pageLink', 'paragraph']);
    // A link to an ordinary page has no such choice.
    const plain = await api(page, session, 'POST', '/api/pages', { title: 'Plain child', parent_id: host.id });
    await page.reload();
    const other = editor(page).locator('.page-link', { hasText: 'Plain child' });
    await other.hover({ position: { x: 20, y: 8 } });
    await page.locator('.block-grip').click();
    await expect(page.getByRole('menuitem', { name: 'Duplicate' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Turn into inline' })).toHaveCount(0);
    expect(plain.id).toBeGreaterThan(database.id);
  });
});
