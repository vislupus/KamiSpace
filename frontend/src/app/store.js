// Client-side state shared by the views: the signed-in user and the page tree.
import { api, setCsrfToken } from '../lib/api.js';
import { setDateStyle } from '../lib/bgcalendar.js';
import { MONTHS } from '../lib/names.js';
import { setNumberStyle } from '../lib/format.js';
import { language, t } from '../lib/i18n.js';

const listeners = new Map();

export const store = {
  user: null,
  workspaces: [],
  /** @type {Map<number, object>} page id → { id, parent_id, workspace_id, title, icon, position, role, shared } */
  pages: new Map(),
  favorites: [],
  recents: [],
  /** @type {Map<number, string>} user id → username (active accounts) */
  users: new Map(),
  openTasks: 0,
  limits: { max_upload_bytes: 0, upload_extensions: [], remote_fetch: false },
  currentPageId: null,
};

export function on(event, handler) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(handler);
  return () => listeners.get(event)?.delete(handler);
}

export function emit(event, payload) {
  // The tree changed: what was worked out from it is worked out again.
  if (event === 'tree') childIndex = null;
  for (const handler of listeners.get(event) ?? []) handler(payload);
}

/** Parent id → its pages (rows of databases left out), built once per change of the tree. */
let childIndex = null;

function children() {
  if (!childIndex) {
    childIndex = new Map();
    for (const page of store.pages.values()) {
      if (page.is_row) continue;
      const list = childIndex.get(page.parent_id);
      if (list) list.push(page);
      else childIndex.set(page.parent_id, [page]);
    }
  }
  return childIndex;
}

function applyTree(data) {
  store.workspaces = data.workspaces;
  store.pages = new Map(data.pages.map((page) => [page.id, page]));
  store.favorites = data.favorites;
  store.recents = data.recents;
  store.users = new Map(data.users.map((user) => [user.id, user.username]));
  store.openTasks = data.open_tasks;
}

/** The person's way of writing dates and numbers, used by everything that shows them. */
export function applyPrefs(prefs = {}) {
  setNumberStyle(prefs);
  // Inside a date Bulgarian writes the month with a small letter: 23 ноември 2026.
  setDateStyle(prefs.date_style, language === 'bg' ? MONTHS.map((name) => name.toLowerCase()) : MONTHS);
}

export async function loadBootstrap() {
  const data = await api.get('/api/bootstrap');
  store.user = data.user;
  applyPrefs(data.user.prefs);
  store.limits = data.limits;
  setCsrfToken(data.csrf_token);
  applyTree(data);
  emit('tree');
}

export async function refreshTree() {
  applyTree(await api.get('/api/tree'));
  emit('tree');
}

export function getPage(id) {
  return store.pages.get(id) ?? null;
}

export function pageTitle(page) {
  return page?.title || t('Untitled');
}

function byPosition(a, b) {
  return a.position - b.position || a.id - b.id;
}

/** Children of a page, or the top-level pages of a workspace section. */
export function childrenOf(parentId) {
  // Rows of a database are pages too, but they live in the database, not in
  // the page tree.
  return [...(children().get(parentId) ?? [])].sort(byPosition);
}

export function rootPages(workspaceId) {
  return (children().get(null) ?? [])
    .filter((page) => page.workspace_id === workspaceId && !page.shared)
    .sort(byPosition);
}

/** Roots of subtrees that were shared with the user by somebody else. */
export function sharedRoots() {
  const result = [];
  for (const page of store.pages.values()) {
    if (page.shared && page.parent_id === null) result.push(page);
  }
  return result.sort((a, b) => pageTitle(a).localeCompare(pageTitle(b)));
}

export function hasChildren(pageId) {
  return children().has(pageId);
}

export function ancestorsOf(pageId) {
  const chain = [];
  const seen = new Set([pageId]);
  let current = store.pages.get(pageId);
  while (current && current.parent_id !== null && !seen.has(current.parent_id)) {
    seen.add(current.parent_id);
    current = store.pages.get(current.parent_id);
    if (current) chain.unshift(current);
  }
  return chain;
}

export function descendantIds(pageId) {
  const ids = [];
  const queue = [pageId];
  while (queue.length) {
    const id = queue.pop();
    for (const page of store.pages.values()) {
      if (page.parent_id === id) {
        ids.push(page.id);
        queue.push(page.id);
      }
    }
  }
  return ids;
}

/** Optimistic local update, e.g. while the title is being typed. */
export function patchPage(id, changes) {
  const page = store.pages.get(id);
  if (!page) return;
  Object.assign(page, changes);
  emit('tree');
}

/**
 * A row was added to a database: known at once, without asking the server
 * for the whole tree again. Rows are not in the sidebar, so nothing redraws.
 */
export function addRowPage(databaseId, row) {
  const database = store.pages.get(databaseId);
  if (!database || store.pages.has(row.id)) return;
  store.pages.set(row.id, {
    id: row.id,
    workspace_id: database.workspace_id,
    parent_id: databaseId,
    title: row.title,
    icon: row.icon,
    position: row.position,
    updated_at: row.updated_at,
    role: database.role,
    kind: 'page',
    is_row: true,
    shared: database.shared,
  });
}

/** A page left the tree (moved to the recycle bin): forget it and what is under it. */
export function removePage(id) {
  const gone = [id, ...descendantIds(id)];
  for (const pageId of gone) store.pages.delete(pageId);
  store.favorites = store.favorites.filter((pageId) => !gone.includes(pageId));
  store.recents = store.recents.filter((pageId) => !gone.includes(pageId));
  emit('tree');
}

export function isFavorite(id) {
  return store.favorites.includes(id);
}

export function personalWorkspace() {
  return store.workspaces.find((workspace) => workspace.kind === 'personal') ?? null;
}

export function canCreateIn(workspace) {
  return workspace && (workspace.role === 'owner' || workspace.role === 'editor');
}

export function userName(id) {
  return store.users.get(id) ?? null;
}

export function setOpenTasks(count) {
  if (store.openTasks === count) return;
  store.openTasks = count;
  emit('tree');
}
