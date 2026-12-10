// A passage somebody commented on. The mark only carries the id of the
// discussion; the comments themselves are kept by the server (app/comments.js
// draws them). A passage is highlighted while its discussion is open: which
// ones are is told to the editor with setOpenComments.
import { Mark, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { appContext } from './app-context.js';

const key = new PluginKey('comments');

function build(doc, open) {
  if (!open.size) return DecorationSet.empty;
  const decorations = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find((item) => item.type.name === 'comment');
    if (mark && open.has(mark.attrs.id)) {
      decorations.push(
        Decoration.inline(pos, pos + node.nodeSize, { class: 'comment-open', 'data-thread': mark.attrs.id }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
}

export const Comment = Mark.create({
  name: 'comment',
  inclusive: false,

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-comment'),
        renderHTML: (attributes) => (attributes.id ? { 'data-comment': attributes.id } : {}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-comment]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { class: 'comment-mark' }), 0];
  },

  addCommands() {
    return {
      /** Which discussions are open: their passages are highlighted. */
      setOpenComments:
        (keys) =>
        ({ tr, dispatch }) => {
          if (dispatch) dispatch(tr.setMeta(key, new Set(keys)).setMeta('addToHistory', false));
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-m': () => {
        appContext(this.editor).startComment?.();
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        state: {
          init: () => ({ open: new Set(), decorations: DecorationSet.empty }),
          apply(tr, value, _old, state) {
            const open = tr.getMeta(key) ?? value.open;
            if (open === value.open && !tr.docChanged) return value;
            return { open, decorations: build(state.doc, open) };
          },
        },
        props: {
          decorations: (state) => key.getState(state).decorations,
        },
      }),
    ];
  },
});
