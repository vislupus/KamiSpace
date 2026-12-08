// Plain text that is really Markdown — copied from a .md file, an editor or
// a chat with an assistant — and what to do with it when it is pasted.
// No DOM here: it is tested with `node --test`.

const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}[ \t]+\S/;
const TASK = /^\s*[-*+][ \t]+\[( |x|X)\][ \t]/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const LIST = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;
const QUOTE = /^\s{0,3}>[ \t]?\S/;
const RULE = /^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const INLINE = /\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`/;

/**
 * Does this text read as Markdown? One thing only Markdown has (a heading, a
 * to-do, a table, a code fence) is enough; lists, quotes and **bold** are
 * also what people simply type, so it takes two of those.
 */
export function looksLikeMarkdown(text) {
  let weak = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (FENCE.test(line) || HEADING.test(line) || TASK.test(line) || TABLE_RULE.test(line)) return true;
    if (LIST.test(line) || QUOTE.test(line) || RULE.test(line)) weak += 1;
    if (INLINE.test(line)) weak += 1;
    if (weak >= 2) return true;
  }
  return false;
}

/** Line endings as "\n", without a byte order mark. */
export function normalizeText(text) {
  return String(text ?? '')
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n');
}

/**
 * What a paste into the page title is made of.
 *   { title, body, markdown }
 * `title` goes into the title (null: leave the title as it is), `body` is the
 * rest, for the page below, and `markdown` says whether the body is Markdown.
 *
 *   "# Plan\n\n- [ ] one"    title "Plan", the list goes into the page
 *   "- [ ] one\n- [ ] two"   no title; all of it goes into the page
 *   "First line\nSecond"     title "First line", "Second" goes into the page
 *   "One line"               an ordinary paste (title: null, body: '')
 */
export function splitTitlePaste(raw) {
  const text = normalizeText(raw);
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.trim());
  if (first === -1) return { title: null, body: '', markdown: false };
  const heading = /^\s{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(lines[first]);
  const rest = lines.slice(first + 1).join('\n');
  if (heading) {
    return { title: heading[1].trim(), body: rest.replace(/^\n+/, ''), markdown: true };
  }
  if (!rest.trim()) return { title: null, body: '', markdown: false };
  if (looksLikeMarkdown(text)) return { title: null, body: text, markdown: true };
  return { title: lines[first].trim(), body: rest.replace(/^\n+/, ''), markdown: false };
}

/**
 * Is the HTML flavour of the clipboard only the text again, wrapped for
 * colours and fonts (what code editors put there)? Then the plain text says
 * more: it is the Markdown itself.
 */
export function htmlIsOnlyText(html) {
  if (!html) return true;
  return !/<(h[1-6]|ul|ol|li|table|blockquote|img|a|strong|b|em|i|details|hr|aside|code|input)\b/i.test(html);
}
