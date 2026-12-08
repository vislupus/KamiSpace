// Pasting Markdown — into the page and into its title — and the spacing of
// what it becomes.
import { expect, test } from '@playwright/test';
import { clickInto, doc, editor, focusEditor, openNewPage, paragraph, signIn, storedContent, waitForSaved } from './helpers.js';

let session;

test.beforeEach(async ({ page }) => {
  session = await signIn(page);
});

/** Paste clipboard flavours into an element, as the browser would. */
const paste = (page, selector, flavours) =>
  page.evaluate(
    ([target, data]) => {
      const transfer = new DataTransfer();
      for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
      document
        .querySelector(target)
        .dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    [selector, flavours],
  );

// A document like the ones people keep in .md files (with Windows line ends).
const MARKDOWN = [
  '# Задачи за проекта',
  '',
  '- [ ] Да се извади текста от PDF файловете',
  '- [x] Да се провери информацията',
  '',
  '- [ ] Да се търсят грешки',
  '',
  '',
  '|                          | Alpha       | Beta   |',
  '| ------------------------ | ----------- | ------ |',
  '| редактиране на текст     | ✅          | ➖     |',
  '| създаване на изображения | **11 / 11** | ❌     |',
  '',
  '',
  'Бележки',
  '',
  '- Първа бележка с **удебелен** текст',
  '',
  '- Втора бележка с [връзка](https://example.com/x)',
  '',
  '## Код',
  '',
  '```python',
  'print("hi")',
  '```',
  '',
].join('\r\n');

const text = (node) => (node.text ?? '') + (node.content ?? []).map(text).join('');
const shape = (nodes) => nodes.map((node) => node.type);
const EXPECTED = ['taskList', 'table', 'paragraph', 'bulletList', 'heading', 'codeBlock'];

function checkBody(content) {
  expect(shape(content).slice(0, EXPECTED.length)).toEqual(EXPECTED);
  const [tasks, table, notes, bullets, heading, code] = content;
  // Blank lines are spacing: one list of to-dos, no empty paragraphs.
  expect(tasks.content.map((item) => [item.attrs.checked, text(item)])).toEqual([
    [false, 'Да се извади текста от PDF файловете'],
    [true, 'Да се провери информацията'],
    [false, 'Да се търсят грешки'],
  ]);
  expect(table.content).toHaveLength(3);
  expect(table.content[0].content.map((cell) => cell.type)).toEqual(['tableHeader', 'tableHeader', 'tableHeader']);
  expect(table.content[2].content.map(text)).toEqual(['създаване на изображения', '11 / 11', '❌']);
  expect(table.content[2].content[1].content[0].content[0].marks).toEqual([{ type: 'bold' }]);
  // Columns are as wide as what is in them: the labels do not wrap next to single marks.
  const widths = table.content[0].content.map((cell) => cell.attrs.colwidth[0]);
  expect(table.content[2].content.map((cell) => cell.attrs.colwidth[0])).toEqual(widths);
  expect(widths[0]).toBeGreaterThan(widths[1] * 1.5);
  expect(widths[2]).toBeGreaterThanOrEqual(96);
  expect(text(notes)).toBe('Бележки');
  expect(bullets.content.map(text)).toEqual(['Първа бележка с удебелен текст', 'Втора бележка с връзка']);
  expect(heading.attrs.level).toBe(2);
  expect(code.attrs.language).toBe('python');
  expect(text(code)).toBe('print("hi")');
}

test.describe('Markdown pasted into the title', () => {
  test('the heading becomes the title, the rest becomes the page', async ({ page }) => {
    const created = await openNewPage(page, session, { title: '', content: doc('') });
    await page.locator('.page-title').focus();
    await paste(page, '.page-title', { 'text/plain': MARKDOWN });

    // One line in the title — not the whole document.
    await expect(page.locator('.page-title')).toHaveValue('Задачи за проекта');
    await expect(editor(page).locator('ul[data-type="taskList"] > li')).toHaveCount(3);
    await expect(editor(page).locator('table')).toHaveCount(1);
    await expect(editor(page)).not.toContainText('[ ]');
    await expect(editor(page)).not.toContainText('| ---');
    await waitForSaved(page);
    const stored = await (await page.request.get(`/api/pages/${created.id}`)).json();
    expect(stored.title).toBe('Задачи за проекта');
    checkBody(stored.content.content);
    await expect(page.locator('.breadcrumbs .crumb[aria-current="page"]')).toHaveText('Задачи за проекта');
  });

  test('without a heading the title is left alone; plain lines give it their first', async ({ page }) => {
    const created = await openNewPage(page, session, { title: 'Kept', content: doc('Already here') });
    await page.locator('.page-title').focus();
    await paste(page, '.page-title', { 'text/plain': '- [ ] one\n- [x] two' });
    await expect(page.locator('.page-title')).toHaveValue('Kept');
    await expect(editor(page).locator('ul[data-type="taskList"] > li')).toHaveCount(2);
    await waitForSaved(page);
    // What was pasted goes on top of what the page had.
    expect(shape((await storedContent(page, created.id)).content)).toEqual(['taskList', 'paragraph']);

    // Plain text of several lines: the first is the title.
    const second = await openNewPage(page, session, { title: '', content: doc('') });
    await page.locator('.page-title').focus();
    await paste(page, '.page-title', { 'text/plain': 'Meeting notes\n\nFirst point\nSecond point\n' });
    await expect(page.locator('.page-title')).toHaveValue('Meeting notes');
    await waitForSaved(page);
    const stored = await (await page.request.get(`/api/pages/${second.id}`)).json();
    expect(stored.title).toBe('Meeting notes');
    expect(stored.content.content.map(text)).toEqual(['First point', 'Second point']);

    // A single line is an ordinary paste: the browser puts it in the title.
    const handled = await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', 'just words');
      return !document.querySelector('.page-title').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    expect(handled).toBe(false);
  });
});

test.describe('Markdown pasted into the page', () => {
  test('an empty, unnamed page takes its name from the first heading', async ({ page }) => {
    const created = await openNewPage(page, session, { title: '', content: doc('') });
    await focusEditor(page);
    await paste(page, '.doc', { 'text/plain': MARKDOWN });
    await expect(page.locator('.page-title')).toHaveValue('Задачи за проекта');
    await waitForSaved(page);
    const stored = await (await page.request.get(`/api/pages/${created.id}`)).json();
    expect(stored.title).toBe('Задачи за проекта');
    checkBody(stored.content.content);
  });

  test('in a page that has a name and text, it is inserted where the caret is', async ({ page }) => {
    const created = await openNewPage(page, session, {
      title: 'Named',
      content: { type: 'doc', content: [paragraph('Before'), paragraph(''), paragraph('After')] },
    });
    await clickInto(editor(page).locator('p').nth(1));
    // A code editor also puts a coloured copy of the text on the clipboard.
    await paste(page, '.doc', {
      'text/plain': '# Section\n\n1. first\n2. second\n\n> quoted',
      'text/html': '<meta charset="utf-8"><div style="color:#ccc;font-family:Consolas"><div><span># Section</span></div><br><div><span>1. first</span></div></div>',
      'vscode-editor-data': '{"mode":"markdown"}',
    });
    await waitForSaved(page);
    await expect(page.locator('.page-title')).toHaveValue('Named');
    const stored = (await storedContent(page, created.id)).content;
    expect(stored.map((node) => [node.type, text(node)])).toEqual([
      ['paragraph', 'Before'],
      ['heading', 'Section'],
      ['orderedList', 'firstsecond'],
      ['blockquote', 'quoted'],
      ['paragraph', 'After'],
    ]);

    // One line of Markdown joins the line it is pasted into.
    await clickInto(editor(page).locator('p', { hasText: 'After' }));
    await page.keyboard.press('End');
    await paste(page, '.doc', { 'text/plain': ' with **bold** and `code`' });
    await expect(editor(page).locator('p', { hasText: 'After' })).toHaveText('After with bold and code');
    await expect(editor(page).locator('p', { hasText: 'After' }).locator('strong')).toHaveText('bold');
  });

  test('real formatting on the clipboard wins, plain text stays plain, code stays code', async ({ page }) => {
    const created = await openNewPage(page, session, { title: 'Mixed', content: doc('') });
    await focusEditor(page);
    // From a web page: the HTML is what was meant, even if the text looks like Markdown.
    await paste(page, '.doc', { 'text/plain': '# Not a heading here', 'text/html': '<p>Web <strong>page</strong> text</p>' });
    await expect(editor(page).locator('p').first()).toHaveText('Web page text');
    await expect(editor(page).locator('h1')).toHaveCount(0);

    await page.keyboard.press('Enter');
    await paste(page, '.doc', { 'text/plain': 'Price: 10 - 20 %\n#hashtag and C# stay as they are' });
    await expect(editor(page).locator('h1, ul')).toHaveCount(0);
    await expect(editor(page)).toContainText('#hashtag and C# stay as they are');

    await page.keyboard.press('Enter');
    await page.keyboard.type('```');
    await page.keyboard.press('Enter');
    await paste(page, '.doc', { 'text/plain': '# a comment\n- [ ] not a task' });
    await waitForSaved(page);
    const stored = (await storedContent(page, created.id)).content;
    const code = stored.find((node) => node.type === 'codeBlock');
    expect(text(code)).toBe('# a comment\n- [ ] not a task');
    expect(stored.some((node) => node.type === 'taskList' || node.type === 'heading')).toBe(false);
  });
});

test('what was pasted is laid out with room to breathe', async ({ page }) => {
  await openNewPage(page, session, { title: '', content: doc('') });
  await page.locator('.page-title').focus();
  await paste(page, '.page-title', { 'text/plain': MARKDOWN });
  await expect(editor(page).locator('table')).toHaveCount(1);
  const gaps = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const size = parseFloat(getComputedStyle(document.querySelector('.doc')).fontSize);
    const title = box('.page-title');
    const tasks = box('.doc ul[data-type="taskList"]');
    const table = box('.doc table');
    const notes = [...document.querySelectorAll('.doc > p')].find((p) => p.textContent === 'Бележки').getBoundingClientRect();
    const bullets = box('.doc > ul:not([data-type])');
    const label = [...document.querySelectorAll('.doc td')].find((cell) => cell.textContent.includes('създаване')).getBoundingClientRect();
    const line = parseFloat(getComputedStyle(document.querySelector('.doc td p')).lineHeight);
    return {
      size,
      titleToText: tasks.top - title.bottom,
      aboveTable: table.top - tasks.bottom,
      belowTable: notes.top - table.bottom,
      textToList: bullets.top - notes.bottom,
      labelLines: Math.round((label.height - 16) / line),
    };
  });
  expect(gaps.titleToText).toBeGreaterThanOrEqual(gaps.size * 0.8);
  expect(gaps.aboveTable).toBeGreaterThanOrEqual(gaps.size * 1.3);
  expect(gaps.belowTable).toBeGreaterThanOrEqual(gaps.size * 1.3);
  expect(gaps.textToList).toBeGreaterThanOrEqual(gaps.size * 0.4);
  // The longest label fits on one line.
  expect(gaps.labelLines).toBe(1);
});
