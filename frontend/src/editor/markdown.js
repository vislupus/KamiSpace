import { t } from '../lib/i18n.js';
// Markdown export and import, built on Tiptap's Markdown support. Standard
// blocks become ordinary Markdown; KamiSpace-specific blocks (callouts,
// columns, embeds, attachments…) use ":::name {attributes}" blocks so that a
// page exported here can be imported again without losing structure.

const FILE_URL = /\/api\/files\/([0-9a-f]{32})/;

/** Markdown for the whole document, with the page title as its first heading. */
export function documentToMarkdown(editor, title) {
  const body = editor.getMarkdown().trim();
  const heading = title ? `# ${title}\n\n` : '';
  return `${heading}${body}\n`;
}

/** What a Markdown picture becomes: an image block for an attachment, else a link. */
function convertImage(node) {
  const src = node.attrs?.src ?? '';
  const alt = node.attrs?.alt || null;
  const match = FILE_URL.exec(src);
  if (match) return { block: { type: 'image', attrs: { attachmentId: match[1], alt, width: null } } };
  if (/^https?:\/\//i.test(src)) {
    return { inline: { type: 'text', text: alt || src, marks: [{ type: 'link', attrs: { href: src } }] } };
  }
  return {};
}

/**
 * Pictures in Markdown carry an address; here an image is a block that points
 * at an uploaded attachment. Images of this instance (/api/files/<id>) are
 * kept, pictures on other sites become plain links (nothing is embedded from
 * elsewhere), wherever the parser put them.
 */
function normalizeImages(node) {
  if (node.type === 'image') {
    const { block, inline } = convertImage(node);
    if (block) return [block];
    return inline ? [{ type: 'paragraph', content: [inline] }] : [];
  }
  if (!Array.isArray(node.content)) return [node];
  if (node.type !== 'paragraph') {
    return [{ ...node, content: node.content.flatMap(normalizeImages) }];
  }
  // A paragraph: split it around any image blocks it contains.
  const result = [];
  let inline = [];
  const flush = () => {
    if (inline.some((child) => child.type !== 'text' || child.text.trim())) {
      result.push({ ...node, content: inline });
    }
    inline = [];
  };
  for (const child of node.content) {
    if (child.type !== 'image') {
      inline.push(child);
      continue;
    }
    const converted = convertImage(child);
    if (converted.block) {
      flush();
      result.push(converted.block);
    } else if (converted.inline) {
      inline.push(converted.inline);
    }
  }
  flush();
  return result.length ? result : [{ type: 'paragraph' }];
}

/**
 * Parse a Markdown file. A leading "# Heading" becomes the page title.
 * Returns { title, content } where content is an editor document.
 */
export function markdownToDocument(editor, markdown, fallbackTitle = '') {
  let source = markdown.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  let title = fallbackTitle;
  const heading = /^\s*#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\n|$)/.exec(source);
  if (heading) {
    title = heading[1].trim();
    source = source.slice(heading[0].length);
  }
  const parsed = editor.markdown.parse(source);
  const blocks = (parsed.content ?? []).flatMap(normalizeImages).map(sizeTables);
  return {
    title,
    content: { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] },
  };
}

// -- tables ---------------------------------------------------------------------------

const PAGE_WIDTH = 720; // what a table is fitted to: about the width of the text column
const MIN_COLUMN = 96;
const MAX_COLUMN = 380;

/** Roughly how wide a cell's longest line is, in pixels of the table's text. */
function cellWidth(cell) {
  let longest = 0;
  for (const block of cell.content ?? []) {
    let length = 0;
    const walk = (node) => {
      if (node.type === 'text') {
        // Emoji and other wide characters take about two letters each.
        for (const char of node.text) length += char.codePointAt(0) > 0x2e7f ? 2 : 1;
      }
      (node.content ?? []).forEach(walk);
    };
    walk(block);
    longest = Math.max(longest, length);
  }
  // A letter of the table's text is about 8 px wide; the rest is the cell's padding.
  return longest * 8.4 + 30;
}

/**
 * Markdown says nothing about how wide columns are. Left alone they would
 * all be equally wide, and a column of labels would wrap next to columns of
 * single marks. Each column gets a width that fits what is in it, and a
 * table that is nearly as wide as the page fills it.
 */
function sizeColumns(table) {
  const rows = table.content ?? [];
  const cells = rows.flatMap((row) => row.content ?? []);
  if (!cells.length || cells.some((cell) => cell.attrs?.colwidth || (cell.attrs?.colspan ?? 1) > 1)) return table;
  const widths = [];
  for (const row of rows) {
    (row.content ?? []).forEach((cell, index) => {
      widths[index] = Math.min(Math.max(widths[index] ?? MIN_COLUMN, cellWidth(cell)), MAX_COLUMN);
    });
  }
  const total = widths.reduce((sum, width) => sum + width, 0);
  // Narrower than the page by a little, or wider: fitted to it. Small tables stay small.
  const scale = total > PAGE_WIDTH * 0.6 ? PAGE_WIDTH / total : 1;
  const fitted = widths.map((width) => Math.max(MIN_COLUMN, Math.round(width * scale)));
  return {
    ...table,
    content: rows.map((row) => ({
      ...row,
      content: (row.content ?? []).map((cell, index) => ({
        ...cell,
        attrs: { ...cell.attrs, colwidth: [fitted[index]] },
      })),
    })),
  };
}

const sizeTables = (node) =>
  node.type === 'table'
    ? sizeColumns(node)
    : Array.isArray(node.content)
      ? { ...node, content: node.content.map(sizeTables) }
      : node;

const MERGED = new Set(['taskList', 'bulletList']);

/**
 * Markdown as blocks of the editor, nothing set aside as a title — for text
 * that is pasted. Blank lines are spacing in Markdown, not content: they
 * leave no empty paragraphs behind, and two lists of the same kind that only
 * a blank line separates are one list.
 */
export function markdownToBlocks(editor, markdown) {
  const source = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return [];
  const blocks = [];
  for (const block of (editor.markdown.parse(source).content ?? []).flatMap(normalizeImages)) {
    if (block.type === 'paragraph' && !(block.content ?? []).length) continue;
    const previous = blocks[blocks.length - 1];
    if (previous && previous.type === block.type && MERGED.has(block.type)) {
      blocks[blocks.length - 1] = { ...previous, content: [...(previous.content ?? []), ...(block.content ?? [])] };
    } else {
      blocks.push(sizeTables(block));
    }
  }
  return blocks;
}

/** A safe file name for a page title. */
export function markdownFileName(title) {
  const base = (title || t('Untitled'))
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${base || t('Untitled')}.md`;
}
