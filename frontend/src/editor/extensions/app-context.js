// What the editor needs to know about the rest of the application: other
// pages (for links and mentions) and people (for assigning tasks). The page
// view passes these in, so the editor itself stays independent of the app.
import { Extension } from '@tiptap/core';

const EMPTY = {
  /** id of the page being edited */
  pageId: null,
  /** (id) => { id, title, icon } | null — only pages the user may see */
  getPage: () => null,
  /** () => Array<{ id, title, icon }> */
  listPages: () => [],
  /** (id) => void — navigate to a page */
  openPage: () => {},
  /** (title) => Promise<{ id } | null> — create a page inside the current one */
  createSubPage: async () => null,
  /** (listener) => unsubscribe — called whenever titles or icons change */
  subscribe: () => () => {},
  /** () => Array<{ id, username }> */
  listUsers: () => [],
  /** (id) => string | null */
  userName: () => null,
  /** ({ container, databaseId, inline }) => { destroy() } — draw a database */
  mountDatabase: null,
  /** (view: 'table' | 'board') => Promise<{ id } | null> — new database in this page */
  createDatabase: async () => null,
  /** (title) => boolean — name the page, if it has no name yet (false: it has one) */
  adoptTitle: null,
  /** () => void — start a comment on the selected text (absent: no comments here) */
  startComment: null,
  /** ({ getPos, anchor, label }) => void — comment on a block as a whole (absent: no comments here) */
  commentOnBlock: null,
  /** id of the signed-in user */
  currentUserId: null,
  /** (taskKey, checked) => Promise — tick a task assigned to the current user */
  toggleTask: async () => {},
  /** whether the server may fetch web addresses (bookmark previews, images) */
  remoteFetch: false,
  /** (url) => Promise<{ url, title, description }> */
  fetchBookmark: async () => null,
  /** (url) => Promise<attachment> — copy a web image into the page */
  importImage: async () => null,
};

export const AppContext = Extension.create({
  name: 'appContext',
  addOptions() {
    return { ...EMPTY };
  },
});

export function appContext(editor) {
  const extension = editor.extensionManager.extensions.find((ext) => ext.name === 'appContext');
  return extension ? extension.options : EMPTY;
}
