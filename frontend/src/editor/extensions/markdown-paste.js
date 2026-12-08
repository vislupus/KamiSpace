// Pasting Markdown: text copied from a .md file, a code editor or an
// assistant's answer becomes headings, lists, to-dos, tables and code — not
// lines of "- [ ] …" and "| a | b |".
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { markdownToBlocks } from '../markdown.js';
import { htmlIsOnlyText, looksLikeMarkdown, normalizeText, splitTitlePaste } from '../markdown-paste.js';
import { appContext } from './app-context.js';

/**
 * Put Markdown into the document where the selection is. A single line of
 * text joins the line it is pasted into; anything more arrives as blocks.
 */
export function insertMarkdown(editor, markdown) {
  const blocks = markdownToBlocks(editor, markdown);
  if (!blocks.length) return false;
  const only = blocks.length === 1 && blocks[0].type === 'paragraph' ? blocks[0] : null;
  return editor
    .chain()
    .focus()
    .insertContent(only ? (only.content ?? []) : blocks)
    .run();
}

/**
 * Put Markdown (or, with `markdown: false`, plain lines) at the top of the
 * page: what was pasted into the title together with it.
 */
export function insertAtStart(editor, text, { markdown = true } = {}) {
  const blocks = markdown
    ? markdownToBlocks(editor, text)
    : text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line.trim() }] }));
  if (!blocks.length) return false;
  if (editor.isEmpty) return editor.commands.setContent({ type: 'doc', content: blocks }, { emitUpdate: true });
  return editor.commands.insertContentAt(0, blocks);
}

export const MarkdownPaste = Extension.create({
  name: 'markdownPaste',
  // Before the handlers that look at links and pictures in what is pasted.
  priority: 1100,

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('markdownPaste'),
        props: {
          handlePaste(view, event) {
            const data = event.clipboardData;
            if (!editor.isEditable || !data || data.files?.length) return false;
            // Inside code, Markdown is just the text that it is.
            if (view.state.selection.$from.parent.type.spec.code) return false;
            const text = normalizeText(data.getData('text/plain'));
            if (!text.trim() || !looksLikeMarkdown(text)) return false;
            // Real formatting on the clipboard (a web page, Word, Notion) wins;
            // an editor's coloured copy of the same text does not.
            const fromEditor = [...data.types].includes('vscode-editor-data');
            if (!fromEditor && !htmlIsOnlyText(data.getData('text/html'))) return false;

            // A whole document pasted into a page that is still empty and has
            // no name: its first heading names the page, as on import.
            const source = text;
            const context = appContext(editor);
            if (editor.isEmpty && context.adoptTitle) {
              const heading = splitTitlePaste(text);
              const body = heading.title ? markdownToBlocks(editor, heading.body) : [];
              if (body.length && context.adoptTitle(heading.title)) {
                event.preventDefault();
                editor.commands.setContent({ type: 'doc', content: body }, { emitUpdate: true });
                editor.commands.focus('end');
                return true;
              }
            }
            if (!insertMarkdown(editor, source)) return false;
            event.preventDefault();
            return true;
          },
        },
      }),
    ];
  },
});
