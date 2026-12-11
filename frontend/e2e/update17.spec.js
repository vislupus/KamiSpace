// Several marked blocks are moved, cut, copied and deleted together, and the
// page scrolls while a block is dragged towards its top or bottom edge.
import { expect, test } from '@playwright/test';
import { blockTexts, clickInto, doc, editor, mod, openNewPage, signIn, storedContent, waitForSaved } from './helpers.js';

let session;

test.beforeEach(async ({ page }) => {
  session = await signIn(page);
});

const heading = (level, text) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const bullets = (...items) => ({
  type: 'bulletList',
  content: items.map((text) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })),
});
const marked = (page) => editor(page).locator('.is-block-selected');
/** The blocks of the page as "tag:text", lists with their items. */
const outline = (page) =>
  editor(page).evaluate((el) =>
    [...el.children].map((child) =>
      child.matches('ul, ol')
        ? `${child.tagName}:${[...child.children].map((item) => item.textContent.trim()).join('|')}`
        : `${child.tagName}:${child.textContent.trim()}`,
    ),
  );
const storedOutline = async (page, id) =>
  (await storedContent(page, id)).content.map((node) =>
    node.type === 'bulletList'
      ? `UL:${node.content.map((item) => item.content[0].content?.[0]?.text ?? '').join('|')}`
      : `${node.type === 'heading' ? 'H2' : 'P'}:${node.content?.[0]?.text ?? ''}`,
  );

/** Mark the blocks from `first` to `last` the keyboard way: Esc, then Shift+↓. */
async function markBlocks(page, first, count) {
  await clickInto(editor(page).locator(':is(p, h2, li)', { hasText: first }).first());
  await page.keyboard.press('Escape');
  for (let i = 1; i < count; i += 1) await page.keyboard.press('Shift+ArrowDown');
  await expect(marked(page)).toHaveCount(count);
}

/** Mark blocks by dragging the mouse across them. */
async function markByMouse(page, from, to) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  await page.mouse.move(a.x + 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 30, b.y + b.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(120);
}

async function gripOf(page, locator) {
  await locator.hover({ position: { x: 20, y: 8 } });
  await expect(page.locator('.block-handle')).toBeVisible();
  return page.locator('.block-grip').boundingBox();
}

test.describe('Several blocks at once', () => {
  test('the handle of one marked block drags all of them, in one undo step', async ({ page }) => {
    const created = await openNewPage(page, session, {
      content: doc('Alpha', 'Bravo', heading(2, 'Charlie'), 'Delta', bullets('Echo 1', 'Echo 2'), 'Foxtrot'),
    });
    await markBlocks(page, 'Charlie', 4);
    await expect(marked(page)).toHaveText(['Charlie', 'Delta', 'Echo 1', 'Echo 2']);

    // The handle of the second of them, dropped above "Alpha".
    const grip = await gripOf(page, editor(page).locator('p', { hasText: 'Delta' }));
    const target = await editor(page).locator('p', { hasText: 'Alpha' }).boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 80, target.y + 30, { steps: 6 });
    await expect(editor(page)).toHaveClass(/is-dragging-blocks/);
    await page.mouse.move(target.x + 80, target.y + 2, { steps: 6 });
    await page.mouse.up();

    await expect.poll(() => outline(page)).toEqual(['H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Alpha', 'P:Bravo', 'P:Foxtrot']);
    // They are still marked, ready to be moved again.
    await expect(marked(page)).toHaveText(['Charlie', 'Delta', 'Echo 1', 'Echo 2']);
    await waitForSaved(page);
    expect(await storedOutline(page, created.id)).toEqual(['H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Alpha', 'P:Bravo', 'P:Foxtrot']);

    // One undo puts all of them back.
    await clickInto(editor(page).locator('p', { hasText: 'Foxtrot' }));
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(() => outline(page)).toEqual(['P:Alpha', 'P:Bravo', 'H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Foxtrot']);
  });

  test('marked list items dragged into another list become its items', async ({ page }) => {
    await openNewPage(page, session, {
      content: doc(bullets('One', 'Two'), 'Middle', bullets('Three', 'Four', 'Five')),
    });
    await markBlocks(page, 'Four', 2);
    const grip = await gripOf(page, editor(page).locator('li', { hasText: 'Five' }));
    const target = await editor(page).locator('li', { hasText: 'Two' }).boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 60, target.y + 4, { steps: 6 });
    await page.mouse.move(target.x + 60, target.y + target.height - 3, { steps: 6 });
    await page.mouse.up();
    // (A page that ends in a list has an empty line after it to write in.)
    await expect.poll(() => outline(page)).toEqual(['UL:One|Two|Four|Five', 'P:Middle', 'UL:Three', 'P:']);
  });

  test('the page scrolls while blocks are dragged towards its top', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const lines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`);
    const created = await openNewPage(page, session, { content: doc(...lines) });
    await markBlocks(page, 'Line 55', 3);
    const scroller = await editor(page).evaluateHandle((el) => {
      for (let node = el.parentElement; node; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);
        if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
      }
      return document.scrollingElement;
    });
    const scrollTop = () => scroller.evaluate((node) => node.scrollTop);
    const start = await scrollTop();
    expect(start).toBeGreaterThan(500);

    const grip = await gripOf(page, editor(page).locator('p', { hasText: 'Line 56' }));
    const box = await scroller.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { top: Math.max(rect.top, 0), left: rect.left, width: rect.width };
    });
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 200, grip.y - 40, { steps: 4 });
    // Close to the top edge: the page scrolls on its own, all the way up.
    await page.mouse.move(box.left + box.width / 2, box.top + 12, { steps: 8 });
    await expect.poll(scrollTop, { timeout: 8000 }).toBe(0);

    const first = await editor(page).locator('p', { hasText: /^Line 1$/ }).boundingBox();
    await page.mouse.move(first.x + 80, first.y + first.height / 2 + 4, { steps: 4 });
    await page.mouse.move(first.x + 80, first.y + 2, { steps: 4 });
    await page.mouse.up();
    expect((await blockTexts(page)).slice(0, 4)).toEqual(['Line 55', 'Line 56', 'Line 57', 'Line 1']);
    await waitForSaved(page);
    const stored = (await storedContent(page, created.id)).content.map((node) => node.content[0].text);
    expect(stored.slice(0, 4)).toEqual(['Line 55', 'Line 56', 'Line 57', 'Line 1']);
    expect(stored).toHaveLength(60);
  });

  test('cut takes the marked blocks whole; paste puts them in as blocks', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const created = await openNewPage(page, session, {
      content: doc('Alpha', 'Bravo', heading(2, 'Charlie'), 'Delta', bullets('Echo 1', 'Echo 2'), 'Foxtrot'),
    });
    // Marked with the mouse, from the heading to the last list item.
    await markByMouse(page, editor(page).locator('h2'), editor(page).locator('li').last());
    await expect(marked(page)).toHaveText(['Charlie', 'Delta', 'Echo 1', 'Echo 2']);
    await page.keyboard.press(`${mod}+x`);
    // Nothing is left behind — no empty heading where they were.
    await expect.poll(() => outline(page)).toEqual(['P:Alpha', 'P:Bravo', 'P:Foxtrot']);

    // At the end of a line with text: after that line, not merged into it.
    await clickInto(editor(page).locator('p', { hasText: 'Alpha' }));
    await page.keyboard.press('End');
    await page.keyboard.press(`${mod}+v`);
    await expect.poll(() => outline(page)).toEqual(['P:Alpha', 'H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Bravo', 'P:Foxtrot']);
    await waitForSaved(page);
    expect(await storedOutline(page, created.id)).toEqual(['P:Alpha', 'H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Bravo', 'P:Foxtrot']);

    // Copy keeps them; pasted into an empty line, they take its place.
    await markBlocks(page, 'Charlie', 2);
    await page.keyboard.press(`${mod}+c`);
    await expect.poll(() => outline(page)).toEqual(['P:Alpha', 'H2:Charlie', 'P:Delta', 'UL:Echo 1|Echo 2', 'P:Bravo', 'P:Foxtrot']);
    await clickInto(editor(page).locator('p', { hasText: 'Foxtrot' }));
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.press(`${mod}+v`);
    await expect.poll(() => outline(page)).toEqual([
      'P:Alpha',
      'H2:Charlie',
      'P:Delta',
      'UL:Echo 1|Echo 2',
      'P:Bravo',
      'P:Foxtrot',
      'H2:Charlie',
      'P:Delta',
    ]);
    // At the start of a line with text: before it.
    await clickInto(editor(page).locator('p', { hasText: 'Bravo' }));
    await page.keyboard.press('Home');
    await page.waitForTimeout(60);
    await page.keyboard.press(`${mod}+v`);
    await expect.poll(() => outline(page)).toEqual([
      'P:Alpha',
      'H2:Charlie',
      'P:Delta',
      'UL:Echo 1|Echo 2',
      'H2:Charlie',
      'P:Delta',
      'P:Bravo',
      'P:Foxtrot',
      'H2:Charlie',
      'P:Delta',
    ]);
  });

  test('pasting over marked blocks replaces them', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await openNewPage(page, session, { content: doc('Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo') });
    await markBlocks(page, 'Alpha', 2);
    await page.keyboard.press(`${mod}+c`);
    await markBlocks(page, 'Charlie', 2);
    await page.keyboard.press(`${mod}+v`);
    await expect.poll(() => blockTexts(page)).toEqual(['Alpha', 'Bravo', 'Alpha', 'Bravo', 'Echo']);
  });

  test('Delete, the keyboard and the block menu act on all marked blocks', async ({ page }) => {
    await openNewPage(page, session, {
      content: doc(heading(2, 'Charlie'), 'Delta', 'Echo', 'Foxtrot', 'Golf'),
    });
    // Alt+Shift+↓ moves them together, one block at a time.
    await markBlocks(page, 'Charlie', 2);
    await page.keyboard.press('Alt+Shift+ArrowDown');
    await expect.poll(() => outline(page)).toEqual(['P:Echo', 'H2:Charlie', 'P:Delta', 'P:Foxtrot', 'P:Golf']);
    await expect(marked(page)).toHaveText(['Charlie', 'Delta']);
    await page.keyboard.press('Alt+Shift+ArrowUp');
    await expect.poll(() => outline(page)).toEqual(['H2:Charlie', 'P:Delta', 'P:Echo', 'P:Foxtrot', 'P:Golf']);

    // The menu of one of them: Duplicate copies both.
    await gripOf(page, editor(page).locator('p', { hasText: 'Delta' }));
    await page.locator('.block-grip').click();
    await page.locator('.menu-item', { hasText: 'Duplicate' }).click();
    await expect.poll(() => outline(page)).toEqual(['H2:Charlie', 'P:Delta', 'H2:Charlie', 'P:Delta', 'P:Echo', 'P:Foxtrot', 'P:Golf']);
    await expect(marked(page)).toHaveCount(2);

    // Delete takes the marked blocks away whole: no empty heading stays.
    await markBlocks(page, 'Echo', 2);
    await page.keyboard.press('Delete');
    await expect.poll(() => outline(page)).toEqual(['H2:Charlie', 'P:Delta', 'H2:Charlie', 'P:Delta', 'P:Golf']);
    await markBlocks(page, 'Charlie', 3);
    await page.keyboard.press('Backspace');
    await expect.poll(() => outline(page)).toEqual(['P:Delta', 'P:Golf']);
  });

  test('Turn into changes every marked block', async ({ page }) => {
    await openNewPage(page, session, { content: doc('Alpha', 'Bravo', 'Charlie', 'Delta') });
    await markBlocks(page, 'Bravo', 2);
    await gripOf(page, editor(page).locator('p', { hasText: 'Charlie' }));
    await page.locator('.block-grip').click();
    await page.locator('.menu-item', { hasText: 'Turn into' }).click();
    await page.getByRole('menuitem', { name: 'Heading 2', exact: true }).click();
    await expect.poll(() => outline(page)).toEqual(['P:Alpha', 'H2:Bravo', 'H2:Charlie', 'P:Delta']);
    await expect(marked(page)).toHaveText(['Bravo', 'Charlie']);
    // Into a list: one list with an item for each.
    await markBlocks(page, 'Alpha', 3);
    await page.keyboard.press(`${mod}+Shift+Digit5`);
    await expect.poll(() => outline(page)).toEqual(['UL:Alpha|Bravo|Charlie', 'P:Delta']);
    await expect(marked(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  });

  test('marked blocks dragged by their text move whole', async ({ page }) => {
    await openNewPage(page, session, {
      content: doc('Alpha', 'Bravo', heading(2, 'Charlie'), 'Delta', 'Echo'),
    });
    await markBlocks(page, 'Charlie', 2);
    const from = await editor(page).locator('p', { hasText: 'Delta' }).boundingBox();
    const target = await editor(page).locator('p', { hasText: 'Alpha' }).boundingBox();
    await page.mouse.move(from.x + 12, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 60, target.y + 20, { steps: 6 });
    await page.mouse.move(target.x + 60, target.y + 2, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => outline(page)).toEqual(['H2:Charlie', 'P:Delta', 'P:Alpha', 'P:Bravo', 'P:Echo']);
  });
});

test('the map of headings goes to the chosen heading every time, near the start and the end too', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  const content = [];
  for (let i = 1; i <= 8; i += 1) {
    content.push(heading(i % 3 === 1 ? 1 : 2, `Heading ${i}`));
    for (let j = 0; j < 6; j += 1) content.push(`Paragraph ${i}.${j} with enough words in it to fill a line of the page`);
  }
  await openNewPage(page, session, { content: doc(...content) });
  const toc = page.locator('.toc');
  await expect(toc.locator('.toc-dash')).toHaveCount(8);
  const headings = editor(page).locator(':is(h1, h2)');
  const view = page.locator('.view');
  const viewTop = await view.evaluate((el) => el.getBoundingClientRect().top);
  const scrollTop = () => view.evaluate((el) => el.scrollTop);
  const end = await view.evaluate((el) => el.scrollHeight - el.clientHeight);

  // Chosen again and again, in any order: always that heading, always marked.
  for (const index of [4, 7, 0, 4, 7, 2, 0, 7]) {
    await toc.hover();
    await toc.locator('.toc-item').nth(index).click();
    await expect(toc.locator('.toc-item').nth(index)).toHaveClass(/is-active/);
    await expect(toc.locator('.toc-dash').nth(index)).toHaveClass(/is-active/);
    if (index === 7) {
      // The last one cannot reach the top: the page goes as far as it can.
      await expect.poll(scrollTop).toBeGreaterThanOrEqual(end - 2);
    } else {
      await expect.poll(async () => Math.round((await headings.nth(index).boundingBox()).y - viewTop)).toBeLessThan(40);
      await expect.poll(async () => Math.round((await headings.nth(index).boundingBox()).y - viewTop)).toBeGreaterThanOrEqual(0);
    }
    // Still marked once the page has come to rest there.
    await expect(toc.locator('.toc-dash').nth(index)).toHaveClass(/is-active/);
  }
  // Scrolling by hand afterwards marks what is at the top again.
  await page.mouse.move(600, 400);
  for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, -600);
  await expect.poll(scrollTop).toBe(0);
  await expect(toc.locator('.toc-dash').first()).toHaveClass(/is-active/);
  await expect(toc.locator('.toc-dash').last()).not.toHaveClass(/is-active/);
});
