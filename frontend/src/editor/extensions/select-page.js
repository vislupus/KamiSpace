// Ctrl+A on a page that cannot be edited.
//
// The browser does not know that the text of such a page is one document:
// Ctrl+A selects the whole window — side bar, buttons and all — and what is
// copied from that is neither clean nor has its pictures. Here the keys select
// the content of the page, the way they do while it is being edited.
import { Extension } from '@tiptap/core';
import { AllSelection, Plugin, PluginKey } from '@tiptap/pm/state';

const WRITING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

export const SelectPage = Extension.create({
  name: 'selectPage',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('selectPage'),
        view(view) {
          const root = view.dom.ownerDocument;
          const onKey = (event) => {
            // While editing, the editor has the keys itself.
            if (view.editable || event.defaultPrevented || !view.dom.isConnected) return;
            if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
            if (event.key.toLowerCase() !== 'a' && event.code !== 'KeyA') return;
            if (event.target instanceof Element && event.target.closest(WRITING)) return;
            // Under a dialog the page is out of reach; a picture shown large has the screen.
            const dialogs = root.querySelectorAll('.modal-backdrop');
            const dialog = dialogs[dialogs.length - 1];
            if ((dialog && !dialog.contains(view.dom)) || root.querySelector('.lightbox')) return;
            event.preventDefault();
            root.getSelection()?.selectAllChildren(view.dom);
            view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
          };
          root.addEventListener('keydown', onKey);
          return { destroy: () => root.removeEventListener('keydown', onKey) };
        },
      }),
    ];
  },
});
