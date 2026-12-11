// The map of headings, the link button, the appearance panel, comments,
// language and formats, deleting accounts.
import { expect, test } from '@playwright/test';
import { api, doc, editor, mod, openNewPage, signIn, storedContent, waitForSaved } from './helpers.js';

const SHOTS = process.env.KAMISPACE_SHOTS || '';
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const heading = (level, text) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const filler = (count) => Array.from({ length: count }, (_, index) => `Line ${index + 1} of the text.`);

test('the map of headings lists them and goes to the one that is chosen', async ({ page }) => {
  const session = await signIn(page);
  const created = await openNewPage(page, session, {
    title: 'Dev projects',
    content: doc(
      heading(1, 'First project'),
      ...filler(25),
      heading(2, 'Second project'),
      ...filler(25),
      heading(3, 'A detail'),
      ...filler(25),
    ),
  });
  const toc = page.locator('.toc');
  await expect(toc.locator('.toc-dash')).toHaveCount(3);
  await expect(toc.locator('.toc-dash').first()).toHaveClass(/is-active/);
  await shot(page, 'toc-closed');

  await toc.hover();
  await expect(toc.locator('.toc-item')).toHaveText(['First project', 'Second project', 'A detail']);
  await shot(page, 'toc-open');
  await toc.locator('.toc-item', { hasText: 'A detail' }).click();
  const target = editor(page).locator('h3');
  await expect(target).toBeInViewport();
  await page.mouse.move(300, 300);
  await expect(toc.locator('.toc-dash').nth(2)).toHaveClass(/is-active/);

  // A new heading appears in the map without reloading.
  await editor(page).locator('p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Written just now');
  await page.keyboard.press('Enter');
  await expect(toc.locator('.toc-dash')).toHaveCount(4);

  // It can be switched off for the page, for everyone.
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Appearance & layout' }).click();
  const panel = page.locator('.appearance');
  await expect(panel.locator('.font-tile')).toHaveCount(3);
  await shot(page, 'appearance');
  await panel.getByRole('switch', { name: 'Table of contents' }).click();
  await expect(toc).toBeHidden();
  await expect.poll(async () => (await api(page, session, 'GET', `/api/pages/${created.id}`)).show_toc).toBe(false);
  await panel.getByRole('switch', { name: 'Table of contents' }).click();
  await expect(toc).toBeVisible();
});

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==';

test('the map stays off the cover and below it, then keeps near the top', async ({ page }) => {
  const session = await signIn(page);
  const created = await openNewPage(page, session, {
    title: 'With a cover',
    content: doc(heading(1, 'One'), ...filler(30), heading(2, 'Two'), ...filler(30), heading(2, 'Three'), ...filler(30)),
  });
  const upload = await page.request.post(`/api/pages/${created.id}/files`, {
    multipart: { file: { name: 'cover.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1PX, 'base64') } },
    headers: { 'X-CSRF-Token': session.csrf },
  });
  expect(upload.ok()).toBeTruthy();
  const attachment = await upload.json();
  await api(page, session, 'PATCH', `/api/pages/${created.id}`, { cover_attachment_id: attachment.id });
  await page.reload();
  const cover = page.locator('.page-cover img');
  await expect(cover).toBeVisible();
  const toc = page.locator('.toc');
  await expect(toc.locator('.toc-dash')).toHaveCount(3);

  // At the top of the page the map starts below the picture.
  const coverBox = await page.locator('.page-cover').boundingBox();
  await expect.poll(async () => (await toc.boundingBox()).y).toBeGreaterThan(coverBox.y + coverBox.height + 20);
  await shot(page, 'toc-below-cover');

  // Scrolled down, the cover is gone and the map moves up with it, then stays.
  await page.mouse.move(700, 500);
  await page.mouse.wheel(0, 1500);
  const topbar = await page.locator('.topbar').first().boundingBox();
  await expect.poll(async () => (await toc.boundingBox()).y).toBeLessThan(topbar.y + topbar.height + 80);
  await expect(toc.locator('.toc-dash').first()).not.toHaveClass(/is-active/);
  await shot(page, 'toc-scrolled');
});

test('the appearance panel shows the fonts as samples and switches width', async ({ page }) => {
  const session = await signIn(page);
  const created = await openNewPage(page, session, { title: 'Looks', content: doc('Some text.') });
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Appearance & layout' }).click();
  const panel = page.locator('.appearance');
  await panel.locator('.font-tile[data-font="serif"]').click();
  await expect(page.locator('.page')).toHaveClass(/font-serif/);
  await expect(panel.locator('.font-tile[data-font="serif"]')).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('switch', { name: 'Full width' }).click();
  await expect(page.locator('.page')).toHaveClass(/is-wide/);
  await panel.getByRole('button', { name: 'Large', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => {
      const saved = await api(page, session, 'GET', `/api/pages/${created.id}`);
      return [saved.font, saved.full_width, saved.text_size];
    })
    .toEqual(['serif', true, 18]);
});

test('the link of a page is copied from the top bar and with the keyboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const session = await signIn(page);
  const created = await openNewPage(page, session, { title: 'Linked' });
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.locator('.toast')).toContainText('Link copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`/p/${created.id}`);
  await page.evaluate(() => navigator.clipboard.writeText('nothing'));
  await page.keyboard.press(`${mod}+Alt+l`);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(`/p/${created.id}`);
  // The page menu says which keys do it.
  await page.getByRole('button', { name: 'Page menu' }).click();
  await expect(page.getByRole('menuitem', { name: /Copy link/ })).toContainText('Alt');
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+Shift+p`);
  await expect(page.getByRole('dialog')).toHaveAttribute('aria-label', 'Move page');
});

test('a comment on selected text marks the passage and opens from it', async ({ page }) => {
  const session = await signIn(page);
  const created = await openNewPage(page, session, {
    title: 'Review',
    content: doc('The price is forty euro per month.', 'Another line.'),
  });
  const first = editor(page).locator('p').first();
  await first.click();
  await page.keyboard.press('Home');
  for (let index = 0; index < 9; index += 1) await page.keyboard.press('Shift+ArrowRight');
  await expect(page.locator('.bubble-toolbar')).toBeVisible();
  await page.locator('.bubble-toolbar').getByRole('button', { name: 'Comment' }).click();
  await page.getByPlaceholder('Add a comment…').fill('Is this still right?');
  await page.keyboard.press('Enter');

  const mark = editor(page).locator('.comment-open');
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveText('The price');
  await expect(page.locator('.comments-button .topbar-count')).toHaveText('1');
  await waitForSaved(page);
  const stored = await storedContent(page, created.id);
  expect(JSON.stringify(stored)).toContain('"type":"comment"');

  // Clicking the passage shows the discussion; a reply joins it.
  await page.keyboard.press('Escape');
  await mark.click();
  const popover = page.locator('.comments-popover');
  await expect(popover.locator('.comment-body')).toHaveText('Is this still right?');
  await popover.getByPlaceholder('Reply…').fill('Yes, until March.');
  await page.keyboard.press('Enter');
  await expect(popover.locator('.comment')).toHaveCount(2);
  await shot(page, 'comment-thread');
  await expect(page.locator('.comments-button .topbar-count')).toHaveText('2');

  // Resolved: the highlight goes, the discussion stays in the list.
  await popover.getByRole('button', { name: 'Resolve' }).click();
  await expect(editor(page).locator('.comment-open')).toHaveCount(0);
  await expect(page.locator('.comments-button .topbar-count')).toBeHidden();
  await page.getByRole('button', { name: 'Comments' }).click();
  const panel = page.locator('.comments-panel');
  await expect(panel).toContainText('Resolved');
  await expect(panel.locator('.comment-thread.is-resolved .comment')).toHaveCount(2);
  await panel.getByRole('button', { name: 'Reopen' }).click();
  await expect(editor(page).locator('.comment-open')).toHaveCount(1);
  await shot(page, 'comment-panel');

  // After a reload everything is where it was.
  await page.reload();
  await expect(editor(page).locator('.comment-open')).toHaveCount(1);
  await expect(page.locator('.comments-button .topbar-count')).toHaveText('2');
});

test('the keyboard starts a comment, and a page has a discussion of its own', async ({ page }) => {
  const session = await signIn(page);
  await openNewPage(page, session, { title: 'Plan', content: doc('Some words to talk about.') });
  await editor(page).locator('p').first().click();
  // Nothing selected: nothing to comment on.
  await page.keyboard.press(`${mod}+Shift+m`);
  await expect(page.locator('.toast')).toContainText('Select the text');
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.press(`${mod}+Shift+m`);
  await page.getByPlaceholder('Add a comment…').fill('All of it');
  await page.keyboard.press('Enter');
  await expect(editor(page).locator('.comment-open')).toHaveCount(1);

  // About the page as a whole: under the title.
  await page.locator('.page-head').hover();
  await page.getByRole('button', { name: 'Add comment' }).click();
  const discussion = page.locator('.page-comments');
  await discussion.getByPlaceholder('Add a comment…').fill('First thought');
  await page.keyboard.press('Enter');
  await expect(discussion.locator('.comment-body')).toHaveText(['First thought']);
  await discussion.getByPlaceholder('Add a comment…').fill('Second thought');
  await page.keyboard.press('Enter');
  await expect(discussion.locator('.comment')).toHaveCount(2);
  await shot(page, 'page-discussion');

  // A comment can be changed and removed by its author.
  await discussion.locator('.comment').first().hover();
  await discussion.locator('.comment').first().getByRole('button', { name: 'Comment actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await discussion.getByPlaceholder('Edit the comment').fill('First thought, improved');
  await page.keyboard.press('Enter');
  await expect(discussion.locator('.comment-body').first()).toHaveText('First thought, improved');
  await expect(discussion.locator('.comment-time').first()).toContainText('edited');
  await discussion.locator('.comment').nth(1).hover();
  await discussion.locator('.comment').nth(1).getByRole('button', { name: 'Comment actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(discussion.locator('.comment')).toHaveCount(1);
});
