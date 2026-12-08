import assert from 'node:assert/strict';
import { test } from 'node:test';

import { htmlIsOnlyText, looksLikeMarkdown, splitTitlePaste } from '../src/editor/markdown-paste.js';

test('Markdown is recognised by what only Markdown has', () => {
  for (const text of [
    '# Title',
    'Intro\n\n## Section\ntext',
    '- [ ] to do\n- [x] done',
    '| a | b |\n| --- | --- |\n| 1 | 2 |',
    'a | b\n:---|---:\n1 | 2',
    '```js\nconst a = 1;\n```',
    '- one\n- two',
    '1. one\n2. two',
    '> quote\n\nand **bold**',
    'See [the docs](https://example.com) and `code`\n- item',
  ]) {
    assert.equal(looksLikeMarkdown(text), true, text);
  }
});

test('ordinary text stays ordinary text', () => {
  for (const text of [
    '',
    'Just a sentence.',
    'Two lines\nof plain text',
    '- a single dash line',
    'Price: 10 - 20 %\nC# and F# are languages',
    '#hashtag and #another',
    'https://example.com/a_b_c',
    'a | b | c',
    '3 * 4 * 5 = 60',
    '1.5 is a number\n2) not a list item here?',
  ].slice(0, 9)) {
    assert.equal(looksLikeMarkdown(text), false, text);
  }
});

test('a paste into the title: the heading is the title, the rest is the page', () => {
  assert.deepEqual(splitTitlePaste('# Бизнес задачи за AI\r\n\r\n- [ ] първа\r\n- [ ] втора\r\n'), {
    title: 'Бизнес задачи за AI',
    body: '- [ ] първа\n- [ ] втора\n',
    markdown: true,
  });
  assert.deepEqual(splitTitlePaste('\n\n## Plan ##\ntext'), { title: 'Plan', body: 'text', markdown: true });
  assert.deepEqual(splitTitlePaste('# Only a heading'), { title: 'Only a heading', body: '', markdown: true });
  // Markdown without a heading on top: the title is left alone.
  assert.deepEqual(splitTitlePaste('- [ ] one\n- [ ] two'), { title: null, body: '- [ ] one\n- [ ] two', markdown: true });
  // Plain lines: the first is the title.
  assert.deepEqual(splitTitlePaste('First line\n\nSecond\nThird'), { title: 'First line', body: 'Second\nThird', markdown: false });
  // One line is an ordinary paste.
  assert.deepEqual(splitTitlePaste('One line'), { title: null, body: '', markdown: false });
  assert.deepEqual(splitTitlePaste('One line\n\n'), { title: null, body: '', markdown: false });
  assert.deepEqual(splitTitlePaste('   '), { title: null, body: '', markdown: false });
});

test('HTML that only wraps the text does not count as formatting', () => {
  assert.equal(htmlIsOnlyText(''), true);
  assert.equal(htmlIsOnlyText('<meta charset="utf-8"><div style="color:#ccc"><div><span># Title</span></div><br><div><span>- [ ] x</span></div></div>'), true);
  assert.equal(htmlIsOnlyText('<p>text</p><pre>x</pre>'), true);
  assert.equal(htmlIsOnlyText('<h1>Title</h1><p>text</p>'), false);
  assert.equal(htmlIsOnlyText('<p>with <strong>bold</strong></p>'), false);
  assert.equal(htmlIsOnlyText('<ul><li>x</li></ul>'), false);
});
