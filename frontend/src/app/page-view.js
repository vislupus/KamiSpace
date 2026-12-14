// A single page: top bar, cover, icon, title and the block editor.
import { api } from '../lib/api.js';
import { copyText } from '../lib/clipboard.js';
import { withPictures } from '../lib/clipboard-pictures.js';
import { h, kbd, replace } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { openMenu } from '../lib/menu.js';
import { openPopover } from '../lib/popover.js';
import { promptDialog } from '../lib/modal.js';
import { toast, toastError } from '../lib/toast.js';
import { clamp, debounce, timeAgo } from '../lib/util.js';
import {
  copyPageLink,
  createPage,
  duplicatePage,
  openPage,
  purgePage,
  restorePage,
  toggleFavorite,
  trashPage,
} from './actions.js';
import { mountComments } from './comments.js';
import { attachCrumbMenu, closeCrumbMenu } from './crumb-menu.js';
import { mountDatabase } from './database/index.js';
import {
  ADDABLE_TYPES,
  COMPUTED_TYPES,
  TYPES,
  bindSchema,
  editValue,
  newId,
  renderValue,
  valueOf,
} from './database/values.js';
import { openEmojiPicker } from '../lib/emoji-picker.js';
import { downloadText, importMarkdown } from './import.js';
import { splitTitlePaste } from '../editor/markdown-paste.js';
import { navigate, pagePath } from './router.js';
import { DocSaver } from './saver.js';
import { mountToc } from './toc.js';
import { plural, t } from '../lib/i18n.js';
import { isModalOpen } from '../lib/modal.js';
import { modKey } from '../lib/dom.js';
import {
  emit,
  getPage,
  isFavorite,
  on,
  patchPage,
  refreshTree,
  setOpenTasks,
  store,
  userName,
} from './store.js';

const SAVE_LABELS = {
  saved: t('Saved'),
  dirty: t('Unsaved changes'),
  saving: t('Saving…'),
  offline: t('Offline — will retry'),
  error: t('Not saved'),
  conflict: t('Conflict'),
};

function isImageFile(file) {
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
}

function pickImage() {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,.gif' });
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/**
 * Mount a page into `container`. Returns { flush, destroy }.
 * `shell` gives access to the top bar and application-level actions.
 */
export async function mountPageView({ container, topbar, pageId, shell, mountSignal, peek = false }) {
  const controller = new AbortController();
  const { signal } = controller;
  const subscriptions = [];
  let destroyed = false;
  // The shell aborts `mountSignal` when the user navigates away mid-load.
  mountSignal.addEventListener('abort', () => {
    destroyed = true;
    controller.abort();
  });
  let editor = null;
  let saver = null;
  let page = null;
  let comments = null;
  let toc = null;

  const loadingTimer = setTimeout(() => {
    if (!page) replace(container, h('div', { class: 'page-loading' }, h('div', { class: 'boot-mark' })));
  }, 180);

  let editorModule;
  try {
    [page, editorModule] = await Promise.all([
      api.get(`/api/pages/${pageId}`, { signal }),
      import('../editor/index.js'),
    ]);
  } catch (error) {
    clearTimeout(loadingTimer);
    if (error?.name === 'AbortError' || destroyed) return { flush: async () => {}, destroy() {} };
    replace(topbar);
    replace(
      container,
      h(
        'div',
        { class: 'page-error' },
        h(
          'div',
          { class: 'empty' },
          icon(error.status === 404 ? 'lock' : 'offline', 28),
          h(
            'div',
            { class: 'empty-title' },
            error.status === 404 ? t('Page not found') : t('This page could not be loaded'),
          ),
          h(
            'div',
            null,
            error.status === 404
              ? t('It may have been deleted, or you do not have access to it.')
              : error.message,
          ),
          h('a', { class: 'button', href: '/', dataset: { link: '' } }, t('Go home')),
        ),
      ),
    );
    return { flush: async () => {}, destroy: () => controller.abort() };
  }
  clearTimeout(loadingTimer);
  if (destroyed) return { flush: async () => {}, destroy() {} };

  const trashed = Boolean(page.deleted_at);
  const locked = Boolean(page.locked);
  // A locked page is read-only for everyone until it is unlocked.
  const editable = page.can_edit && !trashed && !locked;
  const canChange = page.can_edit && !trashed;

  // -- top bar --------------------------------------------------------------

  const saveState = h('span', { class: 'save-state', dataset: { state: 'saved' }, 'aria-live': 'polite' });
  const crumbs = h('nav', { class: 'breadcrumbs', 'aria-label': t('Breadcrumb') });
  const star = h(
    'button',
    { class: 'icon-button', type: 'button', onclick: () => toggleFavorite(page.id) },
    icon('star', 16),
  );

  function renderCrumbs() {
    closeCrumbMenu();
    const parts = [];
    if (page.workspace_name) {
      const label = page.workspace_name === 'Personal' ? t('Private') : page.workspace_name;
      parts.push(h('span', { class: 'crumb' }, h('span', { class: 'crumb-text' }, label)));
    }
    for (const crumb of page.breadcrumbs) {
      const link = h(
        'a',
        { class: 'crumb', href: pagePath(crumb.id), dataset: { link: '' } },
        crumb.icon ? h('span', { class: 'crumb-emoji' }, crumb.icon) : null,
        h('span', { class: 'crumb-text' }, crumb.title || t('Untitled')),
      );
      // Pointing at a page of the path lists the pages next to it.
      attachCrumbMenu(link, crumb.id, page.id);
      parts.push(link);
    }
    const here = h(
      'span',
      { class: 'crumb', 'aria-current': 'page' },
      page.icon ? h('span', { class: 'crumb-emoji' }, page.icon) : null,
      h('span', { class: 'crumb-text' }, page.title || t('Untitled')),
    );
    attachCrumbMenu(here, page.id, page.id);
    parts.push(here);
    replace(
      crumbs,
      parts.flatMap((part, index) =>
        index ? [h('span', { class: 'crumb-sep' }, '/'), part] : [part],
      ),
    );
  }

  function renderStar() {
    const favorite = isFavorite(page.id);
    star.classList.toggle('is-on', favorite);
    star.title = favorite ? t('Remove from favorites') : t('Add to favorites');
    star.setAttribute('aria-label', star.title);
    star.setAttribute('aria-pressed', String(favorite));
    star.firstChild.setAttribute('fill', favorite ? 'currentColor' : 'none');
  }

  function setSaveState(state, detail) {
    saveState.dataset.state = state;
    const iconName = { saving: 'loader', offline: 'offline', error: 'alert', conflict: 'alert' }[state];
    const iconEl = iconName ? icon(iconName, 14) : state === 'saved' ? icon('check', 14) : null;
    if (state === 'saving') iconEl.classList.add('spinner');
    replace(saveState, iconEl, h('span', { class: 'save-text' }, SAVE_LABELS[state]));
    saveState.title = detail && typeof detail === 'string' ? detail : SAVE_LABELS[state];
    if (state === 'conflict') showConflict(detail);
    if (state === 'error') toast(detail || t('Your changes could not be saved'), { type: 'error' });
  }

  const moreButton = h(
    'button',
    { class: 'icon-button', type: 'button', title: t('More'), 'aria-label': t('Page menu'), 'aria-haspopup': 'menu' },
    icon('more', 16),
  );
  async function setMeta(fields, { reload = false } = {}) {
    const ok = await saveMeta(fields);
    if (ok && reload) shell.reloadPage();
    else if (ok) applyAppearance();
  }

  async function copyContents() {
    const markdown = editorModule.documentToMarkdown(editor, page.title);
    const plain = `<h1>${page.title.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</h1>${editor.getHTML()}`;
    // The pictures go along inside the HTML (Word and mail cannot fetch them).
    let notice = null;
    const { html, count } = await withPictures(plain, {
      onWait: (waiting) => {
        notice = toast(plural(waiting, 'Preparing {count} picture…', 'Preparing {count} pictures…'), { duration: 120000 });
      },
    });
    notice?.dismiss();
    if (await copyText(markdown, html)) toast(t('Page contents copied'), { type: 'success', duration: 2000 });
    // After a long wait the browser may refuse; the pictures are kept ready.
    else if (count && notice) toast(t('The pictures are ready now. Copy again to take them all.'), { duration: 8000 });
    else toast(t('Could not copy to the clipboard'), { type: 'error' });
  }

  function exportMarkdown() {
    downloadText(
      editorModule.markdownFileName(page.title),
      editorModule.documentToMarkdown(editor, page.title),
    );
  }

  /**
   * Show this database in place in its parent page (as in Notion: "Turn
   * into inline"), or as a link to this page. The parent page is what
   * changes; the server does it, and checks that the user may.
   */
  async function setPlacement(inline) {
    try {
      const result = await api.put(`/api/databases/${page.id}/placement`, { inline });
      page.placement = { ...page.placement, inline };
      if (inline) {
        // The database is in its parent now: that is where the user goes.
        openPage(result.parent_id);
      } else {
        toast(t('The parent page now links to this database'), { type: 'success', duration: 2500 });
      }
    } catch (error) {
      toastError(error, t('Could not change where the database is shown'));
    }
  }

  moreButton.addEventListener('click', () => {
    openMenu({
      anchor: moreButton,
      placement: 'bottom-end',
      items: [
        { label: t('Copy link'), icon: 'link', hint: kbd('Mod+Alt+L'), onSelect: () => copyPageLink(page.id) },
        { label: t('Copy page contents'), icon: 'clipboard-copy', onSelect: copyContents },
        // Only what is selected in the text, with its pictures.
        editor && !isDatabase && !editor.state.selection.empty
          ? { label: t('Copy selection'), icon: 'copy', hint: kbd('Mod+C'), onSelect: () => editorModule.copySelection(editor) }
          : null,
        { label: t('Duplicate'), icon: 'copy', onSelect: () => duplicatePage(page.id) },
        editable
          ? { label: t('Move to…'), icon: 'move', hint: kbd('Mod+Shift+P'), onSelect: () => shell.openMove(page.id) }
          : null,
        // A database inside a page is shown there in place, or as a link.
        page.placement?.can_change && !trashed
          ? page.placement.inline
            ? { label: t('Turn into page'), icon: 'page-link', onSelect: () => setPlacement(false) }
            : { label: t('Turn into inline'), icon: 'inline', onSelect: () => setPlacement(true) }
          : null,
        { separator: true },
        canChange
          ? {
              label: t('Appearance & layout'),
              icon: 'text',
              disabled: locked,
              onSelect: openAppearance,
            }
          : null,
        canChange
          ? {
              label: locked ? t('Unlock page') : t('Lock page'),
              icon: locked ? 'unlock' : 'lock',
              onSelect: async () => {
                await flush();
                setMeta({ locked: !locked }, { reload: true });
              },
            }
          : null,
        {
          label: shell.isFocusMode() ? t('Exit focus mode') : t('Focus mode'),
          icon: shell.isFocusMode() ? 'minimize' : 'maximize',
          hint: kbd('Mod+Shift+F'),
          onSelect: shell.toggleFocusMode,
        },
        { separator: true },
        { label: t('Export as Markdown'), icon: 'file-down', onSelect: exportMarkdown },
        editable
          ? {
              label: t('Import Markdown as sub-page'),
              icon: 'file-up',
              onSelect: () => importMarkdown({ parentId: page.id }),
            }
          : null,
        { label: t('Version history'), icon: 'history', onSelect: openHistory },
        editable ? { label: t('Save a version…'), icon: 'archive', onSelect: saveVersion } : null,
        { separator: true },
        {
          heading: t('Edited {value}{value2}', { value: timeAgo(page.updated_at), value2: page.updated_by_name ? t(' by {name}', { name: page.updated_by_name }) : '' }),
        },
        editable ? { separator: true } : null,
        editable
          ? { label: t('Delete'), icon: 'trash-2', danger: true, onSelect: () => trashPage(page.id) }
          : null,
      ],
    });
  });

  const linkButton = h(
    'button',
    {
      class: 'icon-button',
      type: 'button',
      title: `${t('Copy link')} (${kbd('Mod+Alt+L')})`,
      'aria-label': t('Copy link'),
      onclick: () => copyPageLink(page.id),
    },
    icon('link', 16),
  );
  const commentsCount = h('span', { class: 'topbar-count', hidden: true });
  const commentsButton = h(
    'button',
    {
      class: 'icon-button comments-button',
      type: 'button',
      title: t('Comments'),
      'aria-label': t('Comments'),
      onclick: () => comments?.openPanel(commentsButton),
    },
    icon('comment', 16),
    commentsCount,
  );

  replace(
    topbar,
    crumbs,
    h(
      'div',
      { class: 'topbar-actions' },
      editable ? saveState : null,
      !page.can_edit ? h('span', { class: 'badge' }, icon('eye', 12), t('View only')) : null,
      trashed ? h('span', { class: 'badge' }, t('In recycle bin')) : null,
      locked && !trashed
        ? h(
            page.can_edit ? 'button' : 'span',
            {
              class: 'badge lock-badge',
              type: page.can_edit ? 'button' : null,
              title: page.can_edit ? t('Unlock this page') : t('This page is locked'),
              onclick: page.can_edit ? () => setMeta({ locked: false }, { reload: true }) : null,
            },
            icon('lock', 12),
            t('Locked'),
          )
        : null,
      trashed
        ? null
        : h(
            'button',
            {
              class: 'button button-ghost button-small',
              type: 'button',
              onclick: () => shell.openShare(page.id),
            },
            t('Share'),
          ),
      trashed ? null : linkButton,
      trashed ? null : commentsButton,
      trashed ? null : star,
      h(
        'button',
        {
          class: 'icon-button',
          type: 'button',
          title: t('Version history'),
          'aria-label': t('Version history'),
          onclick: () => openHistory(),
        },
        icon('history', 16),
      ),
      moreButton,
      h(
        'button',
        {
          class: 'button button-small focus-exit',
          type: 'button',
          onclick: shell.toggleFocusMode,
        },
        t('Exit focus'),
      ),
    ),
  );

  // -- cover, icon, title ---------------------------------------------------

  const cover = h('div', { class: 'page-cover' });
  const headActions = h('div', { class: 'page-head-actions' });
  const iconSlot = h('div');
  const title = h('textarea', {
    class: 'page-title',
    rows: 1,
    placeholder: t('Untitled'),
    value: page.title,
    readOnly: !editable,
    spellcheck: true,
    'aria-label': t('Page title'),
    maxLength: 300,
  });
  const banners = h('div');
  const editorMount = h('div', { class: 'editor' });
  const head = h('div', { class: 'page-head' }, iconSlot, headActions, title);
  const rowProps = h('div', { class: 'row-props', hidden: true });
  const discussion = h('div', { class: 'page-comments', hidden: true });
  const article = h('article', { class: 'page' }, head, rowProps, discussion, banners, editorMount);
  const isDatabase = page.kind === 'database';
  let databaseView = null;

  // New options are saved before the value that uses them.
  let rowSchemaSave = Promise.resolve();

  /** A row of a database shows its properties under the title. */
  function renderRowProps() {
    const row = page.row;
    const properties = (row?.properties ?? []).filter((prop) => prop.type !== 'title');
    rowProps.hidden = !row;
    if (!row) return;
    const rowUrl = `/api/databases/${row.database_id}`;
    // Formulas read the other values of the row, the name included.
    // Relations and rollups show what is on the other side.
    row.related ??= {};
    bindSchema(row.properties, row.related);
    const record = { id: page.id, title: title.value, props: row.props };
    replace(
      rowProps,
      properties.map((prop) => {
        const value = valueOf(record, prop);
        const canChange = editable && !COMPUTED_TYPES.has(prop.type);
        const shown = renderValue(prop, value, { links: !canChange });
        const cell = h(
          'div',
          { class: `row-prop-value${canChange ? ' is-editable' : ''}`, dataset: { prop: prop.id }, role: canChange ? 'button' : null },
          shown ?? h('span', { class: 'row-prop-empty' }, t('Empty')),
        );
        if (canChange) {
          cell.addEventListener('click', () =>
            editValue(prop, value, cell, {
              onChange: async (next) => {
                if (next === null) delete row.props[prop.id];
                else row.props[prop.id] = next;
                renderRowProps();
                try {
                  await rowSchemaSave;
                  const saved = await api.patch(`${rowUrl}/rows/${page.id}`, { props: { [prop.id]: next } });
                  row.props = saved.props;
                  emit('row-updated', { databaseId: row.database_id, rowId: page.id });
                } catch (error) {
                  toastError(error, t('Could not save the change'));
                }
              },
              onProperty: async (changed) => {
                row.properties = row.properties.map((item) => (item.id === changed.id ? changed : item));
                renderRowProps();
                rowSchemaSave = api
                  .patch(rowUrl, { properties: row.properties })
                  .catch((error) => toastError(error, t('Could not save the options')));
                await rowSchemaSave;
                emit('row-updated', { databaseId: row.database_id, rowId: page.id });
              },
            }),
          );
        }
        return h(
          'div',
          { class: 'row-prop' },
          h('div', { class: 'row-prop-name', title: prop.name }, icon(TYPES[prop.type].icon, 15), h('span', null, prop.name)),
          cell,
        );
      }),
      editable
        ? h(
            'button',
            {
              class: 'row-prop-add',
              type: 'button',
              onclick: (event) =>
                openMenu({
                  anchor: event.currentTarget,
                  items: [
                    { heading: t('New property') },
                    ...ADDABLE_TYPES.map((type) => ({
                      label: TYPES[type].label,
                      icon: TYPES[type].icon,
                      onSelect: async () => {
                        const used = new Set(row.properties.map((item) => item.name));
                        let name = TYPES[type].label;
                        for (let n = 2; used.has(name); n += 1) name = `${TYPES[type].label} ${n}`;
                        const added = { id: newId('p'), name, type };
                        try {
                          const saved = await api.patch(rowUrl, { properties: [...row.properties, added] });
                          row.properties = saved.properties;
                          renderRowProps();
                          emit('row-updated', { databaseId: row.database_id, rowId: page.id });
                        } catch (error) {
                          toastError(error, t('Could not add the property'));
                        }
                      },
                    })),
                  ],
                }),
            },
            icon('plus', 14),
            t('Add a property'),
          )
        : null,
    );
  }

  async function saveMeta(fields) {
    try {
      const result = await api.patch(`/api/pages/${page.id}`, fields);
      for (const key of [
        'title',
        'icon',
        'cover_attachment_id',
        'cover_position',
        'font',
        'text_size',
        'full_width',
        'show_toc',
        'locked',
      ]) {
        page[key] = result[key];
      }
      patchPage(page.id, { title: result.title, icon: result.icon });
      // The database that shows this row (beside the peek, or later) follows.
      if (page.row) emit('row-updated', { databaseId: page.row.database_id, rowId: page.id });
      return true;
    } catch (error) {
      toastError(error, t('Could not update the page'));
      return false;
    }
  }

  function applyAppearance() {
    article.classList.toggle('font-serif', page.font === 'serif');
    article.classList.toggle('font-mono', page.font === 'mono');
    applyTextSize(page.text_size);
    article.classList.toggle('is-wide', Boolean(page.full_width));
    toc?.setShown(page.show_toc);
  }

  function applyTextSize(size) {
    const value = clamp(Number(size) || 16, 12, 32);
    article.style.setProperty('--doc-size', `${value}px`);
    article.style.setProperty('--doc-scale', String(value / 16));
    resizeTitle();
  }

  /**
   * Font, text size and layout of this page, the way Notion lays them out:
   * three samples of the fonts, then the switches.
   */
  function openAppearance() {
    const original = page.text_size;
    let chosen = original;
    const fonts = [
      ['default', t('Default')],
      ['serif', t('Serif')],
      ['mono', t('Mono')],
    ];
    const fontTiles = h('div', { class: 'font-tiles', role: 'group', 'aria-label': t('Font style') });
    const drawFonts = () =>
      replace(
        fontTiles,
        fonts.map(([value, label]) =>
          h(
            'button',
            {
              class: `font-tile font-${value}${page.font === value ? ' is-on' : ''}`,
              type: 'button',
              'aria-pressed': String(page.font === value),
              dataset: { font: value },
              onclick: async () => {
                await setMeta({ font: value });
                drawFonts();
              },
            },
            h('span', { class: 'font-tile-sample' }, t('Ag')),
            h('span', { class: 'font-tile-name' }, label),
          ),
        ),
      );
    drawFonts();

    const slider = h('input', {
      type: 'range',
      min: 12,
      max: 32,
      step: 1,
      value: original,
      class: 'text-size-slider',
      'aria-label': t('Text size'),
    });
    const label = h('span', { class: 'text-size-value' }, t('{original} px', { original }));
    const preview = (size) => {
      chosen = size;
      slider.value = size;
      label.textContent = t('{size} px', { size });
      applyTextSize(size);
      for (const button of presets.children) {
        button.classList.toggle('is-on', Number(button.dataset.size) === size);
      }
    };
    const presets = h(
      'div',
      { class: 'text-size-presets' },
      [
        [t('Small'), 14],
        [t('Default'), 16],
        [t('Large'), 18],
        [t('Larger'), 20],
        [t('Huge'), 24],
      ].map(([name, size]) =>
        h(
          'button',
          {
            class: `button button-small${size === original ? ' is-on' : ''}`,
            type: 'button',
            dataset: { size },
            onclick: () => preview(size),
          },
          name,
        ),
      ),
    );
    slider.addEventListener('input', () => preview(Number(slider.value)));

    const switchRow = (iconName, text, field) => {
      const row = h(
        'button',
        {
          class: 'switch-row',
          type: 'button',
          role: 'switch',
          'aria-checked': String(Boolean(page[field])),
          dataset: { field },
          onclick: async () => {
            await setMeta({ [field]: !page[field] });
            row.setAttribute('aria-checked', String(Boolean(page[field])));
          },
        },
        icon(iconName, 16),
        h('span', { class: 'switch-label' }, text),
        h('span', { class: 'switch', 'aria-hidden': 'true' }),
      );
      return row;
    };

    openPopover({
      anchor: moreButton,
      placement: 'bottom-end',
      className: 'appearance-popover',
      content: h(
        'div',
        { class: 'appearance' },
        h('div', { class: 'appearance-heading' }, t('Font style')),
        fontTiles,
        h('div', { class: 'appearance-heading text-size-head' }, h('span', null, t('Text size')), label),
        slider,
        presets,
        h('div', { class: 'appearance-heading' }, t('Layout')),
        switchRow('width', t('Full width'), 'full_width'),
        isDatabase ? null : switchRow('toc', t('Table of contents'), 'show_toc'),
        h('div', { class: 'field-hint' }, t('Applies to this page, for everyone who opens it.')),
      ),
      onClose: async () => {
        if (chosen === original || destroyed) return;
        if (!(await saveMeta({ text_size: chosen }))) applyTextSize(page.text_size);
      },
    });
  }

  /** Drag the cover up or down to choose which part of the picture shows. */
  function repositionCover() {
    const image = cover.querySelector('img');
    if (!image) return;
    const original = page.cover_position;
    let position = original;
    let drag = null;
    const session = new AbortController();
    const apply = () => {
      image.style.objectPosition = `center ${position}%`;
    };
    const finish = async (save) => {
      session.abort();
      cover.classList.remove('is-repositioning');
      if (save && position !== original) await saveMeta({ cover_position: Math.round(position) });
      renderHead();
    };

    cover.classList.add('is-repositioning');
    replace(
      cover,
      image,
      h('div', { class: 'cover-hint' }, t('Drag the image to reposition')),
      h(
        'div',
        { class: 'cover-actions' },
        h('button', { class: 'button button-small button-primary', type: 'button', onclick: () => finish(true) }, t('Save position')),
        h('button', { class: 'button button-small', type: 'button', onclick: () => finish(false) }, t('Cancel')),
      ),
    );
    cover.addEventListener(
      'pointerdown',
      (event) => {
        if (event.target.closest('button')) return;
        drag = { y: event.clientY, start: position };
        cover.setPointerCapture(event.pointerId);
      },
      { signal: session.signal },
    );
    cover.addEventListener(
      'pointermove',
      (event) => {
        if (!drag) return;
        // How far the picture can travel: its scaled height minus the frame.
        const scale = cover.clientWidth / (image.naturalWidth || cover.clientWidth);
        const overflow = Math.max(1, (image.naturalHeight || 0) * scale - cover.clientHeight);
        position = clamp(drag.start - ((event.clientY - drag.y) / overflow) * 100, 0, 100);
        apply();
      },
      { signal: session.signal },
    );
    cover.addEventListener('pointerup', () => (drag = null), { signal: session.signal });
    cover.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          position = clamp(position + (event.key === 'ArrowUp' ? -4 : 4), 0, 100);
          apply();
        } else if (event.key === 'Enter') finish(true);
        else if (event.key === 'Escape') finish(false);
      },
      { signal: session.signal },
    );
    cover.tabIndex = -1;
    cover.focus({ preventScroll: true });
  }

  async function chooseCover() {
    const file = await pickImage();
    if (!file) return;
    if (!isImageFile(file)) {
      toast(t('Covers must be PNG, JPG, WebP or GIF images'), { type: 'error' });
      return;
    }
    try {
      const attachment = await api.upload(`/api/pages/${page.id}/files`, file);
      await saveMeta({ cover_attachment_id: attachment.id });
      renderHead();
    } catch (error) {
      toastError(error, t('Could not upload the cover'));
    }
  }

  function chooseIcon(anchor) {
    openEmojiPicker({
      anchor,
      current: page.icon,
      onPick: async (emoji) => {
        page.icon = emoji;
        renderHead();
        renderCrumbs();
        await saveMeta({ icon: emoji });
      },
    });
  }

  function renderHead() {
    const hasCover = Boolean(page.cover_attachment_id);
    article.classList.toggle('has-cover', hasCover);
    head.classList.toggle('has-icon', Boolean(page.icon));
    cover.hidden = !hasCover;
    if (hasCover) {
      replace(
        cover,
        h('img', {
          src: `/api/files/${page.cover_attachment_id}`,
          alt: '',
          decoding: 'async',
          draggable: false,
          style: `object-position: center ${page.cover_position ?? 50}%`,
        }),
        editable
          ? h(
              'div',
              { class: 'cover-actions' },
              h('button', { class: 'button button-small', type: 'button', onclick: chooseCover }, t('Change cover')),
              h('button', { class: 'button button-small', type: 'button', onclick: repositionCover }, t('Reposition')),
              h(
                'button',
                {
                  class: 'button button-small',
                  type: 'button',
                  onclick: async () => {
                    await saveMeta({ cover_attachment_id: null });
                    renderHead();
                  },
                },
                t('Remove'),
              ),
            )
          : null,
      );
    } else {
      replace(cover);
    }

    if (page.icon) {
      const button = h(
        editable ? 'button' : 'div',
        { class: 'page-icon', type: editable ? 'button' : null, title: editable ? t('Change icon') : null },
        page.icon,
      );
      if (editable) button.addEventListener('click', () => chooseIcon(button));
      replace(iconSlot, button);
    } else {
      replace(iconSlot);
    }

    const addIcon = h(
      'button',
      { class: 'button button-ghost button-small', type: 'button' },
      icon('smile', 14),
      t('Add icon'),
    );
    addIcon.addEventListener('click', () => chooseIcon(addIcon));
    replace(
      headActions,
      editable && !page.icon ? addIcon : null,
      comments?.canComment() && !comments.hasPageDiscussion()
        ? h(
            'button',
            { class: 'button button-ghost button-small', type: 'button', onclick: () => comments.startPageComment() },
            icon('comment', 14),
            t('Add comment'),
          )
        : null,
      editable && !hasCover
        ? h(
            'button',
            { class: 'button button-ghost button-small', type: 'button', onclick: chooseCover },
            icon('image-plus', 14),
            t('Add cover'),
          )
        : null,
    );
  }

  function resizeTitle() {
    title.style.height = 'auto';
    title.style.height = `${title.scrollHeight}px`;
  }

  const saveTitle = debounce(() => saveMeta({ title: title.value }), 500);
  title.addEventListener('input', () => {
    // Titles are single-line.
    if (title.value.includes('\n')) title.value = title.value.replace(/\n+/g, ' ');
    resizeTitle();
    page.title = title.value.trim();
    if (!peek) document.title = `${page.title || t('Untitled')} · KamiSpace`;
    patchPage(page.id, { title: page.title });
    renderCrumbs();
    saveTitle();
  });
  /** Set the title as if it had been typed (saved, shown in the path and the sidebar). */
  const setTitle = (value) => {
    title.value = value;
    title.dispatchEvent(new Event('input'));
  };
  // Several lines pasted into the title: a title is one line. A Markdown
  // heading on top (or the first line of plain text) becomes the title; the
  // rest goes into the page, read as Markdown when it is Markdown.
  title.addEventListener('paste', (event) => {
    if (!editable || !editor) return;
    const pasted = splitTitlePaste(event.clipboardData?.getData('text/plain') ?? '');
    if (pasted.title === null && !pasted.body) return; // one line: an ordinary paste
    event.preventDefault();
    if (pasted.title !== null) {
      const start = title.selectionStart ?? title.value.length;
      const end = title.selectionEnd ?? start;
      setTitle((title.value.slice(0, start) + pasted.title + title.value.slice(end)).slice(0, 300));
    }
    if (pasted.body.trim()) {
      editorModule.insertTextAtStart(editor, pasted.body, { markdown: pasted.markdown });
      editorModule.focusEditorStart(editor);
    }
  });
  title.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      // A new line right under the title, above whatever the page has.
      event.preventDefault();
      // (A database has no text under its title to write in.)
      if (!editor || isDatabase) return;
      if (editable) editorModule.openLineAtStart(editor);
      else editorModule.focusEditorStart(editor);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (editor && !isDatabase) editorModule.focusEditorStart(editor);
    }
  });

  // -- banners --------------------------------------------------------------

  function showConflict(info) {
    const who = info?.updated_by_name ? t(' by {name}', { name: info.updated_by_name }) : '';
    const when = info?.updated_at ? ` ${timeAgo(info.updated_at)}` : '';
    replace(
      banners,
      h(
        'div',
        { class: 'page-banner is-danger', role: 'alert' },
        h(
          'div',
          { class: 'page-banner-text' },
          h('strong', null, t('This page was changed somewhere else')),
          t('{who}{when}. Your latest edits are not saved yet — choose which version to keep. ', { who, when }),
          t('The other one stays available in the version history.'),
        ),
        h(
          'button',
          {
            class: 'button button-small',
            type: 'button',
            onclick: () => shell.reloadPage(),
          },
          t('Load their version'),
        ),
        h(
          'button',
          {
            class: 'button button-small button-primary',
            type: 'button',
            onclick: async () => {
              replace(banners);
              await saver.overwrite();
            },
          },
          t('Keep my version'),
        ),
      ),
    );
  }

  if (trashed) {
    replace(
      banners,
      h(
        'div',
        { class: 'page-banner' },
        h('div', { class: 'page-banner-text' }, t('This page is in the recycle bin.')),
        page.can_edit
          ? h(
              'button',
              {
                class: 'button button-small',
                type: 'button',
                onclick: async () => {
                  await restorePage(page.id);
                  shell.reloadPage();
                },
              },
              t('Restore'),
            )
          : null,
        page.can_manage
          ? h(
              'button',
              {
                class: 'button button-small button-danger',
                type: 'button',
                onclick: async () => {
                  if (await purgePage(page.id, page.title)) navigate('/trash', { replace: true });
                },
              },
              t('Delete permanently'),
            )
          : null,
      ),
    );
  }

  // -- editor ---------------------------------------------------------------

  replace(container, cover, article);
  renderHead();
  renderCrumbs();
  renderStar();
  resizeTitle();
  if (!peek) document.title = `${page.title || t('Untitled')} · KamiSpace`;
  // A new page starts at the top, without animating from the old position.
  container.scrollTo({ top: 0, behavior: 'instant' });

  const context = {
    pageId: page.id,
    getPage: (id) => getPage(id),
    listPages: () => [...store.pages.values()],
    openPage: (id, event) => openPage(id, event),
    // Sub-pages made from inside the editor are linked where the caret is,
    // so the server must not add a second link at the end of the page.
    createSubPage: (title) =>
      createPage({ parentId: page.id, title, open: false, linkInParent: false }),
    subscribe: (listener) => on('tree', listener),
    // Markdown pasted into an empty, unnamed page names it with its heading.
    adoptTitle: (value) => {
      if (title.value.trim()) return false;
      title.value = value.slice(0, 300);
      title.dispatchEvent(new Event('input'));
      return true;
    },
    listUsers: () => [...store.users].map(([id, username]) => ({ id, username })),
    userName,
    mountDatabase,
    createDatabase: async (view) => {
      try {
        const created = await api.post('/api/databases', { parent_id: page.id, view });
        await refreshTree();
        return created;
      } catch (error) {
        toastError(error, t('Could not create the database'));
        return null;
      }
    },
    startComment: () => comments?.startInline(),
    // Pictures can be commented on as a whole.
    commentOnBlock: trashed ? null : (target) => comments?.startBlock(target),
    currentUserId: store.user?.id ?? null,
    // The person a task is assigned to may tick it, also on a read-only page.
    toggleTask: async (taskKey, checked) => {
      const result = await api.put(`/api/pages/${page.id}/tasks/${taskKey}`, { checked });
      setOpenTasks(result.open_tasks);
      if (saver) saver.reset(result.revision);
      page.revision = result.revision;
    },
    remoteFetch: Boolean(store.limits.remote_fetch),
    fetchBookmark: (url) => api.post('/api/bookmarks', { url }),
    importImage: (url) => api.post(`/api/pages/${page.id}/files/remote`, { url }),
  };
  if (isDatabase) {
    // A database opened by itself fills the page; it has no text of its own.
    article.classList.add('is-database');
    databaseView = mountDatabase({ container: editorMount, databaseId: page.id });
  }
  renderRowProps();
  editor = editorModule.createEditor({
    element: isDatabase ? document.createElement('div') : editorMount,
    content: page.content,
    editable,
    context,
    limits: store.limits,
    upload: (file) => api.upload(`/api/pages/${page.id}/files`, file),
    onChange: () => {
      saver?.touch();
      toc?.refresh();
    },
    onExitTop: () => {
      title.focus();
      title.setSelectionRange(title.value.length, title.value.length);
    },
  });
  // The map of headings belongs to a page of text that fills the window.
  if (!peek && !isDatabase) {
    toc = mountToc({ scroller: container, content: editorMount, host: container });
    toc.render();
  }
  applyAppearance();
  if (!trashed) {
    comments = mountComments({
      pageId: page.id,
      getEditor: () => (isDatabase ? null : editor),
      slot: discussion,
      beforeWrite: () => saver?.flush(),
      onCount: (count) => {
        commentsCount.hidden = !count;
        commentsCount.textContent = count > 99 ? '99+' : String(count);
        commentsButton.classList.toggle('has-comments', count > 0);
        renderHead();
        // A database that shows this row counts its comments.
        if (page.row) emit('row-comments', { databaseId: page.row.database_id, rowId: page.id, count });
      },
    });
  }

  // Shortcuts that act on the page that is open (not on one in the side peek).
  if (!peek) {
    document.addEventListener(
      'keydown',
      (event) => {
        if (!modKey(event) || isModalOpen() || trashed) return;
        if (event.altKey && !event.shiftKey && event.code === 'KeyL') {
          event.preventDefault();
          copyPageLink(page.id);
        } else if (event.shiftKey && !event.altKey && event.code === 'KeyP' && editable) {
          event.preventDefault();
          shell.openMove(page.id);
        }
      },
      { signal },
    );
  }

  if (editable) {
    saver = new DocSaver({
      pageId: page.id,
      revision: page.revision,
      getContent: () => editor.getJSON(),
      onState: setSaveState,
    });
    setSaveState('saved');
  }

  // A brand new page: start with the title.
  if (editable && !page.title && editor.isEmpty) title.focus();

  // -- staying fresh --------------------------------------------------------

  async function refreshIfStale() {
    if (destroyed || document.hidden || trashed) return;
    if (saver?.hasUnsavedChanges() || saver?.conflict) return;
    try {
      const latest = await api.get(`/api/pages/${page.id}`, { signal });
      if (destroyed || saver?.hasUnsavedChanges()) return;
      const currentRevision = saver ? saver.revision : page.revision;
      if (latest.revision !== currentRevision) {
        // Someone else saved meanwhile and we have nothing unsaved: follow.
        editor.commands.setContent(latest.content, { emitUpdate: false });
        saver?.reset(latest.revision);
        page.revision = latest.revision;
        toast(t('Updated with the latest changes'), { duration: 2500 });
      }
      if (latest.title !== page.title && document.activeElement !== title) {
        page.title = latest.title;
        title.value = latest.title;
        resizeTitle();
        renderCrumbs();
        patchPage(page.id, { title: latest.title });
      }
    } catch {
      // Offline or the page disappeared; the next action will surface it.
    }
  }
  document.addEventListener('visibilitychange', refreshIfStale, { signal });
  window.addEventListener('focus', refreshIfStale, { signal });

  window.addEventListener(
    'beforeunload',
    (event) => {
      if (saver?.hasUnsavedChanges() || saveTitle.pending()) {
        saveTitle.flush();
        saver?.flush();
        event.preventDefault();
        event.returnValue = '';
      }
    },
    { signal },
  );

  subscriptions.push(
    on('favorite', ({ pageId: id }) => {
      if (id === page.id) renderStar();
    }),
    on('page-renamed', ({ pageId: id, title: newTitle }) => {
      if (id === page.id && document.activeElement !== title) {
        page.title = newTitle;
        title.value = newTitle;
        resizeTitle();
        renderCrumbs();
      }
    }),
    on('page-moved', ({ pageId: id }) => {
      if (id === page.id) shell.reloadPage();
    }),
    // Something outside the editor changed this page (a sub-page link was
    // added, a task was ticked in "My tasks"): pick it up.
    on('page-content-changed', ({ pageId: id }) => {
      if (id === page.id) refreshIfStale();
    }),
  );

  // -- versions -------------------------------------------------------------

  async function flush() {
    saveTitle.flush();
    await saver?.flush();
  }

  async function openHistory() {
    await flush();
    const { openHistoryDialog } = await import('./history.js');
    openHistoryDialog({
      page,
      canRestore: editable,
      createEditor: editorModule.createEditor,
      onRestored: () => {
        emit('tree-stale');
        shell.reloadPage();
      },
    });
  }

  async function saveVersion() {
    const description = await promptDialog({
      title: t('Save a version'),
      label: t('What changed? (optional)'),
      placeholder: t('e.g. Before the big rewrite'),
      confirmLabel: t('Save version'),
      required: false,
    });
    if (description === null) return;
    try {
      await flush();
      await api.post(`/api/pages/${page.id}/versions`, { description });
      toast(t('Version saved'), { type: 'success', duration: 2500 });
    } catch (error) {
      toastError(error, t('Could not save a version'));
    }
  }

  return {
    flush,
    focusEditor: () => editor?.commands.focus(),
    destroy() {
      destroyed = true;
      closeCrumbMenu();
      controller.abort();
      for (const unsubscribe of subscriptions) unsubscribe();
      saveTitle.cancel();
      saver?.destroy();
      databaseView?.destroy();
      comments?.destroy();
      toc?.destroy();
      editor?.destroy();
      editor = null;
    },
  };
}
