// A passage somebody commented on. The mark only carries the id of the
// discussion; the comments themselves are kept by the server (app/comments.js
// draws them). A passage is highlighted while its discussion is open: which
// ones are is told to the editor with setOpenComments.
//
// A block can be commented on as a whole too (a picture): it keeps the id of
// its discussion in its `comment` attribute, and while the discussion is open
// it gets a decoration that says so, with the number of comments.
import { Mark, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { appContext } from './app-context.js';

const key = new PluginKey('comments');

function build(doc, open, counts) {
  if (!open.size) return DecorationSet.empty;
  const decorations = [];
  doc.descendants((node, pos) => {
    if (!node.isText) {
      const id = node.attrs.comment;
      if (id && open.has(id)) {
        decorations.push(
          Decoration.node(pos, pos + node.nodeSize, { class: 'has-comments' }, { thread: id, count: counts.get(id) ?? 0 }),
        );
      }
      return;
    }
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
      /**
       * Which discussions are open: their passages are highlighted, their
       * blocks marked. `counts`: id of a discussion → number of comments.
       */
      setOpenComments:
        (keys, counts = {}) =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            const told = { open: new Set(keys), counts: new Map(Object.entries(counts)) };
            dispatch(tr.setMeta(key, told).setMeta('addToHistory', false));
          }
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
          init: () => ({ open: new Set(), counts: new Map(), decorations: DecorationSet.empty }),
          apply(tr, value, _old, state) {
            const told = tr.getMeta(key);
            if (!told && !tr.docChanged) return value;
            const { open, counts } = told ?? value;
            return { open, counts, decorations: build(state.doc, open, counts) };
          },
        },
        props: {
          decorations: (state) => key.getState(state).decorations,
        },
      }),
    ];
  },
});
