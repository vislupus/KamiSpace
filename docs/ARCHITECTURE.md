# Architecture and design decisions

KamiSpace is deliberately small: one FastAPI process, one SQLite database, a
frontend without a framework. This document records the decisions that shape
the code and why they were made.

## Overview

```
Browser ── HTTPS ──▶ reverse proxy ──▶ Uvicorn / FastAPI (1…n workers)
                                         ├── app/api        HTTP routes (thin)
                                         ├── app/services   business rules
                                         ├── app/models     SQLAlchemy 2 models
                                         ├── SQLite (WAL)   data/database.sqlite3
                                         └── files          data/uploads/
```

Routes validate input and call services. Services hold the rules (who may do
what, how versions are created, how files are stored) and never commit; the
route commits explicitly once the whole operation has succeeded, so every
multi-step change is one transaction.

## Backend

### SQLite configuration

Every connection sets `foreign_keys=ON`, `journal_mode=WAL`,
`synchronous=NORMAL`, a 15 second `busy_timeout`, an 8 MB page cache and
memory-mapped reads (`app/db.py`).

Transactions are started explicitly: requests that change data begin with
`BEGIN IMMEDIATE` and take the write lock up front; GET requests use a
deferred transaction and never block writers. This avoids the classic WAL
failure where a transaction that started reading cannot upgrade to a write.

**Several workers.** `python -m app run --workers N` (or `KAMISPACE_WORKERS`)
starts N processes that share the database file and the log file. Nothing is
kept in a process between requests — sessions, rate limits and the page tree
all live in the database — so any worker can answer any request. Readers
never wait. Writers wait in line: inside a process on a lock taken before
`BEGIN IMMEDIATE` (so they queue instead of polling the file lock until it
times out), between processes on SQLite's own lock. Migrations at start-up
run under a file lock, so only one worker applies them. The log file is
written and rotated under a file lock as well (`app/logfile.py`).

**Large answers** (a database with its rows, the page tree, the calendar)
are read as plain columns — never the text of the pages — in a fixed number
of queries whatever the number of rows: `Access.prime()` gives the permission
resolver the tree so that it does not look up each row. They are sent without
FastAPI's re-encoding pass and compressed with gzip (about a tenth of the
size). Responses that carry the CSRF token, and uploaded files, are not
compressed.

### Data model

`users`, `sessions`, `invites`, `login_attempts`, `settings`, `workspaces`,
`workspace_members`, `pages`, `page_permissions`, `page_versions`,
`comments`, `attachments`, `page_attachments`, `tasks`, `favorites`, `page_visits`,
`audit_events`,
plus the FTS5 table `pages_fts`. The schema is created by Alembic
(`migrations/`); a test fails if models and migrations drift apart.

- **Pages** form a tree through `parent_id`. Content is ProseMirror JSON in a
  JSON column, exactly as the editor produces it (after sanitising).
- **The recycle bin** is a flag, not a move: trashed pages keep their place in
  the tree. `trashed_with` remembers which deletion a page belongs to, so
  restoring a parent restores exactly what was deleted with it.
- **Attachments** are metadata rows; bytes live on disk. `page_attachments`
  records every page that references a file now *or in its history*. Rows are
  only removed when a page is permanently deleted, and a file is deleted only
  when its last reference goes — that is what keeps images alive for old
  versions, trashed pages and duplicates.

- **Tasks** are to-do items inside documents. Each item carries an id, an
  optional assignee and due date; the `tasks` table is an index rebuilt from
  the document whenever a page is saved. The document stays the source of
  truth — ticking a task in "My tasks" edits the document (and bumps its
  revision) like any other change.
- **Databases** are pages of kind `database` (`pages.kind`). The schema —
  properties and views — is one JSON document on that page (`db_schema`); the
  rows are its sub-pages, each with its values in `pages.props`. Rows are
  therefore ordinary pages: they inherit access through the page tree, have
  content and versions, are found by search and go to the recycle bin. The
  sidebar leaves rows out (`is_row` in the tree). A `database` block in a
  document only stores the id of the database page it shows.
  `app/services/databases.py` is the allow-list: property types, option
  colours, view settings and every value are checked there; changing a
  property re-checks the values of all rows. Filtering, sorting, grouping and
  calculations happen in the browser (`frontend/src/app/database/`), on the
  rows the server already decided the user may see.
  A *formula* property stores only its text. `frontend/src/lib/formula.js`
  parses it into a tree and walks the tree — no `eval`, no access to anything
  but the values of the row — and is tested with `node --test`. The server
  never calculates or stores formula values. The colour of a row is kept next
  to its values under a key no property can have (`$color`); the colour of a
  database is part of its schema. Neither needed a migration.
  A *relation* stores the ids of rows of another database (or of its own);
  the server keeps only ids of rows that exist, and the detail of a database
  carries a `related` map with the title, icon and values of the linked rows
  the user may see — rows the user may not open are left out, so a relation
  never shows what is not shared. A *rollup* stores which relation, which
  property and which aggregate; like a formula it is calculated in the
  browser. Views are `table`, `board`, `gallery`, `feed` and `form`; a form
  view lists its questions, and `POST /api/databases/{id}/forms/{view}`
  checks the answer against them and creates the row with the rights of a
  viewer of the database (only the asked properties can be set). Conditional
  colours are part of a view (`colors`: property, condition, colour, scope).
  The table keeps one DOM line per row: a change redraws that line (and the
  totals), not the table, and a new row does not fetch the page tree again.
- **Calendar.** `frontend/src/lib/bgcalendar.js` is the single place for date
  arithmetic: ISO weeks, month grids, Orthodox Easter, the official holidays
  with their days in lieu, the Europe/Sofia clock changes, and the DD.MM.YYYY
  / 24-hour formats. It is pure (no DOM, no network, no `Date` in local time)
  and tested with `node --test` against the time zone database. Dates are
  plain strings — `YYYY-MM-DD`, or `YYYY-MM-DDTHH:MM` for a clock time in
  Sofia — so nothing depends on the time zone of the browser or the server.
  `GET /api/calendar?start&end` returns the dated rows of the databases the
  user may see and their due tasks; holidays never touch the server.
- **Comments** belong to a page (`comments`): a discussion is the comments
  with the same `thread`; `kind` says whether it is about a passage (the
  passage carries a `comment` mark with the thread id in the document, and the
  table keeps the quoted text) or about the page. Reading needs view access,
  writing needs edit access; only the author edits or deletes a comment.
  Deleting an account keeps its comments with no author. A picture is
  commented on as a whole: the image node keeps the thread id in its
  `comment` attribute (checked like the mark), and the editor marks pictures
  with an open discussion through a node decoration carrying the count.
- **A database in its parent**: whether a database is shown in place or as a
  link is only a matter of which block the parent holds (`database` or
  `pageLink`, both with the page id). In the parent's editor that is a
  change of node type; from the database page it is
  `PUT /api/databases/{id}/placement`, which rewrites the parent's document
  on the server — it needs edit access to the (unlocked) parent, bumps its
  revision and records a version of its own.
- **Preferences** of a person (`users.prefs`, JSON): language, date style,
  thousands and decimal signs. The server checks every value. The language is
  written into `<html lang>` of the app shell (and a cookie, so the sign-in
  page knows it too).
- **Page links** store the id of the page they point to. Titles and icons are
  looked up when a link is shown, so links never go stale and a reader only
  ever sees the titles of pages they may open. Creating a sub-page appends a
  link to its parent; duplicating a tree remaps the links inside the copy.

### Permissions

Effective role = the strongest of the user's workspace role and any explicit
grant on the page or its ancestors (`app/services/permissions.py`). Grants
only ever add access, which keeps inheritance easy to reason about: sharing a
page shares its sub-pages. Guests of a shared page never become owners, and
only owners can move a page out of the place it inherits access from.

### Saving and versions

- `pages.revision` increases with every content save. A save states the
  revision it was based on; a mismatch is answered with `409 Conflict` and
  nothing is written. The client then lets the user choose; a forced overwrite
  always creates a new version, so the losing side remains in the history.
- Invariant: **the newest version equals the current content.** Autosaves by
  the same author within `KAMISPACE_VERSION_INTERVAL_MINUTES` update that
  newest version in place; a different author, a pause, a named snapshot or a
  restore starts a new one. History therefore grows by editing sessions, not
  keystrokes, and restoring simply appends.
- Versions are full snapshots (not deltas): simple, robust, and ready for a
  future compare view.
- Stored documents always end with a paragraph (the editor keeps one after a
  trailing table or image). Normalising this on the server means that opening
  a page never produces a spurious change — and therefore never a spurious
  conflict between two people who merely looked at it.

### Search

One FTS5 row per page: title, ancestor titles ("path") and plain text, with
the `unicode61` tokenizer (case and diacritic insensitive, works for Cyrillic
and other scripts) and prefix indexes. The index is updated in the same
transaction as the page. Results are filtered through the permission resolver;
for pages reached through a share, matches on hidden ancestors' titles are
discarded so search cannot be used to probe them.

### Snapshots and the rollback guard

`app/snapshots.py` copies the database with SQLite's backup API into
`data/backups/auto/` before every start, migration and restore and every few
hours while running; identical consecutive copies are dropped (by hash) and
old ones thinned out. Beside them `state.json` records the newest activity
seen in the database (the latest of several ever-growing timestamps). At the
next start or migration a database whose newest activity is *earlier* than
that was replaced by an older copy: `ensure_schema` and `run_migrations`
refuse it (`RolledBack`) before anything is written. `restore-snapshot` puts
a snapshot back, `accept-database` records a deliberate replacement.

A file renamed into the database's place while the server runs leaves the
server on the old, now unlinked file — invisible in the directory and freed
when the last process closes it. Each worker therefore keeps one connection
open for its whole life and compares, every few seconds, the device and inode
at the database's path with the ones it started with (`watch`). On a
difference it copies the database out through that connection, writes a
marker file, and the engine's `do_connect` hook refuses new connections:
the write-ahead log at the path still belongs to the real database, and a
connection opening the other file beside it would read the two as one. For
the same reason every command checks the marker before it opens anything,
and both `restore-snapshot` and `accept-database` move the old log aside.

### Backups

`sqlite3.Connection.backup()` produces a consistent snapshot while the server
runs; uploads are added to the same zip. Restore is offline and conservative:
validate, integrity-check, move the current data aside, swap, migrate.

## Frontend

### No framework

The interface is vanilla JavaScript modules and CSS, bundled by Vite into
`static/dist`. The editor is the only complex widget, and it is ProseMirror —
which manages its own DOM and gains nothing from a virtual DOM around it.
The rest (sidebar tree, dialogs, menus) is a few hundred lines of direct DOM
code on top of four small primitives: `h()`, popover, menu, modal.

Measured bundle (minified / gzip): application shell 80 kB / 27 kB, CSS
47 kB / 11 kB, editor chunk 724 kB / 226 kB (ProseMirror, Tiptap, tables,
Markdown and 22 highlight.js grammars), KaTeX 259 kB / 78 kB plus its fonts. The editor chunk is loaded on demand
the first time a page is opened; settings, version history and KaTeX (script,
styles and woff2 fonts, only when a page contains an equation) are separate
lazy chunks. Assets are content-hashed and served with immutable caching.

The built bundle is committed so that installing KamiSpace needs only uv.

### Editor

`frontend/src/editor/` configures Tiptap 3 (ProseMirror):

- `blocks.js` is the **block catalogue**. The slash menu, the `+` button and
  the "Turn into" menus are generated from it; a new block type is one entry
  plus its extension.
- Markdown shortcuts are ProseMirror input rules. They only match at the start
  of a text block, are undoable, and do not fire inside code.
- `block-ops.js` defines what a **block** is and every operation on one. A
  block is a node directly inside a container (the page, a toggle body, a
  column, a callout, a quote) or any list item; lists, column layouts and the
  two halves of a toggle are structure. Moving, converting ("turn into"),
  duplicating and deleting all work on a document position, at any depth.
  Moves between lists and containers rewrap the block (a list item dropped
  among paragraphs becomes a one-item list, a paragraph dropped into a list
  splits or joins it), in one transaction.
  The same operations exist for a run of **marked blocks** (`moveBlocksTo`,
  `removeBlocks`, `duplicateBlocks`, `convertBlocks`, `pasteBlocks`): the
  blocks are taken as whole nodes, list items regrouped into lists of their
  kind, and inserted by the same rules as a single block.
- `extensions/block-selection.js` turns a selection that leaves its block into
  whole marked blocks (`selectedBlocks`). Copy and cut of marked blocks put a
  closed slice of whole blocks on the clipboard; a paste of such a slice goes
  in as blocks of its own (never merged into the line at the caret); Delete
  and Backspace remove the blocks without leaving an empty one behind.
  It is loaded on read-only pages too (marking and copying; nothing that
  changes the document).
- `block-range.js`: `BlockRange`, a selection that may begin or end *between*
  blocks. ProseMirror's text selection can only end inside text, so a picture
  at the edge of a selection was left out of it. `coverBlocks(doc, from, to)`
  gives the selection for a run of whole blocks (a text selection when both
  edges have text, a block range otherwise, a node selection for one atom);
  `needsBlockRange` is the test used when the editor reads the browser's
  selection (`createSelectionBetween`). The browser never ends a dragged
  selection on a picture, so `block-selection.js` follows the pointer: the
  block under it is tinted while the button is down and joins the selection
  on release — the selection is not changed under a pressed button, because
  the browser would then start dragging it. Shift+click on (or from) such a
  block is handled the same way.
- `extensions/select-page.js`: Ctrl+A on a read-only page selects the
  document instead of the whole window.
- `extensions/block-handle.js` positions one shared handle next to the
  innermost block under the pointer (no per-block DOM). Dragging computes the
  target gap from the pointer position — including "into this toggle" — and
  performs the move as one transaction. The handle of a marked block drags
  (and its menu acts on) all marked blocks; while dragging, a frame loop
  scrolls the page's scroller when the pointer is near its top or bottom edge.
- `extensions/image.js` renders pictures with a node view: resize handles
  (width is stored as a percentage), alignment, caption and a hover toolbar.
- `extensions/block-width.js`: the width of pictures, videos, embeds,
  bookmarks and previewed files, in percent of the text column (10–250). The
  stylesheet does the layout: above 100 a block of the page itself gets a
  negative margin and reaches out of the column on both sides, limited by
  `--wide-max` / `--wide-max-side` — the room the window has, measured by a
  small plugin view (ResizeObserver) and written on the editor's mount. No
  stored width depends on the window: a narrow one only shows less. Nested
  blocks are capped at 100 %. The server clamps the number (`_width`).
- `extensions/link-editor.js`: hover card, click-to-open, the Ctrl+K editor
  with page suggestions, and the "Paste as" menu for pasted addresses.
- `extensions/slash.js`, `bubble-toolbar.js`, `link-editor.js`,
  `table-toolbar.js` are contextual UI — nothing is permanently visible.
- `extensions/uploads.js` handles paste, drop and file pickers, with
  placeholder decorations while a file uploads.
- Custom nodes: `callout`, `columns`/`column`, toggles (Tiptap's details
  nodes with a heading level), `image`/`video`/`audio`/`attachment`
  (attachment id only), `embed`, `bookmark`, `blockEquation`/`inlineEquation`,
  `pageLink`/`pageMention`; custom marks `textColor` and `highlight` (colour
  *names*, valued by the stylesheet per theme).
- `extensions/app-context.js` is the only bridge to the rest of the app
  (other pages, people, server fetches); the page view fills it in.
- `markdown.js` exports and imports Markdown through Tiptap's Markdown
  support; KamiSpace-only blocks use `:::name {attributes}` blocks.
- `extensions/paste-images.js` uploads pictures found in pasted HTML (Word's
  `file://` pictures are recovered from the clipboard's RTF flavour). A
  picture inside `figure[data-attachment-id]` is one of our own coming back:
  it is kept as that attachment, whatever its `src`.
- `lib/clipboard-pictures.js` and `extensions/copy-pictures.js`: copies that
  other programs can show. Pictures are served only to a signed-in browser,
  so `/api/files/…` in copied HTML is useless to Word or a mail program. After
  ProseMirror has put its HTML on the clipboard (in the `copy` / `cut` event),
  every picture of our own in it is replaced by a `data:` URI (canvas, at
  most 1600 px; JPEG for photographs, PNG otherwise) with `width` / `height`
  as shown on the page. A copy must be whole when the event ends — whoever
  pastes a second later gets what is there — and making a large photograph
  ready costs about 0.1 s, so the work is done ahead: while a selection
  stands, its pictures are fetched (if the page has not loaded them) and
  encoded in the background (`warmPictures`: `createImageBitmap` + `toBlob`,
  two at a time) into a cache of ready pictures (`prepared`, least recently
  used dropped above 96 MB of text). At the copy, ready pictures are put in
  and loaded-but-not-ready ones are encoded on the spot (up to 4 s). Only
  pictures that have not arrived from the server follow afterwards: the
  clipboard is written again when they have — with `navigator.clipboard.write`
  where it exists (HTTPS, localhost), with `execCommand('copy')` otherwise
  (allowed for a few seconds after the key press) — a later copy cancels it
  (`claimClipboard` in `lib/clipboard.js`), and notices say to wait and when
  the copy is whole. `copySelection(editor)` (toolbar, page menu) waits first
  and writes once. A picture copied alone also gets an `image/png` flavour.
  Nothing is sent anywhere: the pictures are read from what the reader's
  browser has loaded.

Node and mark names are shared with the server's allow-list
(`app/services/document.py`); adding a block type means updating both.

### Language

The English text is in the code, passed through `t()` from
`frontend/src/lib/i18n.js`: `t('Delete')`, `t('{count} rows', { count })`,
`plural(n, one, many)`. Other languages are tables from the English text to
theirs (`frontend/src/data/bg.js`); a text missing there stays English. The
language is read once from `<html lang>` when the bundle loads, so changing it
reloads the page. Dates and numbers are written by `lib/bgcalendar.js` and
`lib/format.js` in the style the person chose; month and weekday names come
translated from `lib/names.js`. `frontend/tests/format.test.js` checks that
every Bulgarian text keeps the `{placeholders}` of the English one.

### State and saving

`app/store.js` holds the user and a flat list of all pages the user can see
(one request at start). The sidebar renders only expanded branches.
`app/saver.js` is the autosave state machine: debounce (0.8 s, at most 5 s),
one request in flight, retry with backoff when offline, stop on conflict.

### Performance approach

- Typing never triggers application work beyond ProseMirror's own update and
  a debounce timer.
- One block handle, one toolbar, one drop line — positioned, not re-created.
- Images are `loading="lazy"`; PDF previews are created only on request.
- Views are torn down on navigation (editor destroyed, listeners aborted via
  `AbortController`).

`frontend/e2e/performance.spec.js` opens a 600-block document (code blocks,
tables, images, nested lists) and measures typing. On the development machine:
opened in about 0.6 s, key-to-next-frame median about 20 ms (roughly one
frame), no long tasks.

## Trade-offs worth knowing

- **One machine.** Several worker processes use the cores of one server; it
  is not designed to run on several servers. The practical limits are
  SQLite's single writer (writes are taken in turn, each a few milliseconds)
  and the one machine's disk.
- **Emoji data is bundled** (`frontend/src/data/emoji.json`, built by
  `npm run emoji` from emojibase and the Unicode CLDR Bulgarian names) and
  loaded when a picker first opens. Which emoji the computer's fonts can draw
  is tested once per browser, by drawing them (`lib/emoji-support.js`).
- **No real-time co-editing.** Two people can edit different pages freely;
  on the same page the second saver gets a conflict prompt. Idle tabs refresh
  themselves when they regain focus.
- **Full version snapshots** cost disk space on very large, frequently edited
  pages. Versions disappear only when their page is permanently deleted.
- **Tables are one block.** Rows and cells are edited with the table toolbar;
  they have no handles of their own.
- **Toggle state is part of the document.** Opening or closing a toggle is an
  edit (saved, versioned) — simple and predictable, at the cost of a save.
