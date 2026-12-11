// A database: a set of rows (each one a page) with properties, shown as a
// table or as a board. Used inline inside a page (the "database" block) and
// as the whole page when a database is opened by itself.
import { api } from '../../lib/api.js';
import { dateInput } from '../../lib/datepicker.js';
import { copyText } from '../../lib/clipboard.js';
import { h, replace } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';
import { icon } from '../../lib/icons.js';
import { openMenu } from '../../lib/menu.js';
import { confirmDialog, promptDialog } from '../../lib/modal.js';
import { openPopover } from '../../lib/popover.js';
import { toast, toastError } from '../../lib/toast.js';
import { parseNumber } from '../../lib/format.js';
import { debounce, storageGet, storageSet } from '../../lib/util.js';
import { copyPageLink, openPage, wantsNewTab } from '../actions.js';
import { openPeek, peekedPageId } from '../peek.js';
import { pagePath } from '../router.js';
import { addRowPage, on, patchPage, refreshTree, removePage, store } from '../store.js';
import { renderBoard } from './board.js';
import { renderFeed } from './feed.js';
import { defaultForm, renderForm } from './form.js';
import { PRESETS, openFormulaEditor, openPresetBuilder } from './formula-editor.js';
import { renderGallery } from './gallery.js';
import { renderTable } from './table.js';
import { renameProperty } from '../../lib/formula.js';
import {
  ADDABLE_TYPES,
  CALCULATIONS,
  COLORS,
  TYPES,
  bindSchema,
  compareRows,
  filterOps,
  hasOptions,
  matchesFilter,
  newId,
  openPropertyEditor,
  openRollupEditor,
  relatedDatabase,
  textOf,
  valueOf,
} from './values.js';

const VIEW_ICONS = { table: 'table', board: 'kanban', gallery: 'gallery', feed: 'feed', form: 'form' };
/** The kinds of view, in the order they are offered: [type, name, what it is]. */
const VIEW_KINDS = [
  ['table', t('Table'), t('Rows and columns')],
  ['board', t('Board'), t('Cards in columns, grouped by a property')],
  ['gallery', t('Gallery'), t('Cards with the cover of each page')],
  ['feed', t('Feed'), t('Pages one under another, with their comments')],
  ['form', t('Form'), t('Questions whose answers become rows')],
];
const GROUPABLE = new Set(['select', 'status', 'person']);

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What the server knows about the related databases, plus the pages that
 * were linked here a moment ago and are still on their way to be saved.
 *
 * `known` is updated in place and returned: cells drawn a moment ago (and a
 * relation picker open on one of them) hold on to this very object, so what
 * they add to it is never lost.
 */
function mergeRelated(known, fresh) {
  const merged = known ?? {};
  for (const id of Object.keys(merged)) {
    if (!(id in fresh)) delete merged[id];
  }
  for (const [id, entry] of Object.entries(fresh)) {
    merged[id] = { ...entry, rows: { ...(merged[id]?.rows ?? {}), ...entry.rows } };
  }
  return merged;
}

/**
 * @param {object} options
 * @param {HTMLElement} options.container
 * @param {number} options.databaseId
 * @param {boolean} [options.inline]   inside a page: shows its own title
 * @returns {{ destroy(): void, reload(): Promise<void> }}
 */
export function mountDatabase({ container, databaseId, inline = false }) {
  const toolbar = h('div', { class: 'db-toolbar' });
  const titleBar = h('div', { class: 'db-title-row' });
  const body = h('div', { class: 'db-body' });
  const root = h('div', { class: `db${inline ? ' is-inline' : ''}` }, titleBar, toolbar, body);
  replace(container, root);

  const viewKey = `kamispace-db-view-${databaseId}`;
  let db = null;
  let destroyed = false;
  // Rows written from here since the page was opened. An answer of load()
  // that was asked for before such a write may not know about it yet.
  let writes = 0;
  const written = async (request) => {
    writes += 1;
    try {
      return await request;
    } finally {
      writes += 1;
    }
  };
  let viewId = storageGet(viewKey, null);
  // A link to a form (…?form=<view>) shows that form and nothing else.
  const formOnly = inline ? null : new URLSearchParams(location.search).get('form');
  /** Forms shown the way they are filled in (the preview), by view id. */
  const previewed = new Set();
  /** The first lines of the rows' pages, for the feed: read once per load. */
  let excerpts = null;
  /** Ends whatever the view on screen keeps alive (discussions of a feed). */
  let bodyCleanup = null;
  let query = '';
  let searchOpen = false;
  let schemaRequest = 0;
  /** Row whose title is edited right after the next render (a new row). */
  let editTitleOf = null;

  const url = `/api/databases/${databaseId}`;

  // -- reading the state ----------------------------------------------------------

  const currentView = () => db.views.find((view) => view.id === viewId) ?? db.views[0];
  const property = (id) => db.properties.find((prop) => prop.id === id) ?? null;

  /** Properties in the order of a view, the title first. */
  function orderedProperties(view) {
    const rank = new Map((view.order ?? []).map((id, index) => [id, index]));
    return [...db.properties].sort((a, b) => {
      if (a.type === 'title') return -1;
      if (b.type === 'title') return 1;
      return (rank.get(a.id) ?? 1000 + db.properties.indexOf(a)) - (rank.get(b.id) ?? 1000 + db.properties.indexOf(b));
    });
  }

  function shownProperties(view) {
    const hidden = new Set(view.hidden ?? []);
    return orderedProperties(view).filter((prop) => !hidden.has(prop.id));
  }

  /** Rows after the view's filters, the search box and its sort order. */
  function visibleRows(view) {
    let rows = db.rows;
    for (const rule of view.filter ?? []) {
      const prop = property(rule.property);
      if (prop) rows = rows.filter((row) => matchesFilter(row, prop, rule));
    }
    const needle = query.trim().toLowerCase();
    if (needle) {
      rows = rows.filter((row) =>
        db.properties.some((prop) => textOf(prop, valueOf(row, prop)).toLowerCase().includes(needle)),
      );
    }
    const sorts = (view.sort ?? []).map((rule) => [property(rule.property), rule.direction]).filter(([prop]) => prop);
    if (sorts.length) {
      rows = [...rows].sort((a, b) => {
        for (const [prop, direction] of sorts) {
          const order = compareRows(a, b, prop, direction);
          if (order) return order;
        }
        return a.position - b.position || a.id - b.id;
      });
    }
    return rows;
  }

  // -- writing --------------------------------------------------------------------

  /** Rows with a save on its way: row id → number of requests. */
  const rowSaves = new Map();

  // Schema saves run one after another, and row saves wait for them: a row
  // may use an option that the save before it has only just created.
  let schemaSaves = Promise.resolve();
  function pushSchema(changes) {
    schemaRequest += 1;
    schemaSaves = schemaSaves.then(() => sendSchema(changes));
    return schemaSaves;
  }

  async function sendSchema(changes) {
    try {
      const body = changes();
      const result = await api.patch(url, body);
      schemaRequest -= 1;
      // Newer changes are still waiting to be sent: what is on screen is
      // ahead of this answer, so it must not be replaced by it.
      if (destroyed || schemaRequest > 0 || pushViews.pending()) return;
      const changed = !same(result.properties, db.properties) || !same(result.views, db.views);
      db.properties = result.properties;
      db.views = result.views;
      db.color = result.color;
      // Pages on the other side of a relation that are known only now (their
      // values feed rollups) are drawn as well.
      let relatedChanged = false;
      if (result.related) {
        const before = JSON.stringify(db.related ?? {});
        db.related = mergeRelated(db.related, result.related);
        relatedChanged = before !== JSON.stringify(db.related);
      }
      // The properties are new objects: they learn again what they link to.
      bindSchema(db.properties, db.related ?? {});
      // A changed property can drop values (a deleted option, another type).
      // Rows that are being saved right now keep what the user just entered.
      let rowsChanged = false;
      for (const fresh of result.rows ?? []) {
        const local = db.rows.find((row) => row.id === fresh.id);
        if (local && !rowSaves.get(local.id) && !same(local.props, fresh.props)) {
          local.props = fresh.props;
          rowsChanged = true;
        }
      }
      if (changed || rowsChanged || relatedChanged) render();
    } catch (error) {
      schemaRequest = 0;
      toastError(error, t('Could not save the database'));
      load();
    }
  }

  // What is sent is read when the request starts, so it is never stale.
  const pushViews = debounce(() => pushSchema(() => ({ views: db.views })), 350);

  function saveProperties(properties) {
    db.properties = properties;
    render();
    pushViews.cancel();
    pushSchema(() => ({ properties: db.properties, views: db.views }));
  }

  function saveProperty(prop) {
    saveProperties(db.properties.map((item) => (item.id === prop.id ? prop : item)));
  }

  /** Change the current view; `full` also redraws the tabs and buttons. */
  function changeView(changes, { full = false } = {}) {
    const view = currentView();
    Object.assign(view, changes);
    if (full) render();
    else renderBody();
    pushViews();
  }

  async function updateRow(row, changes) {
    if (changes.title !== undefined) row.title = changes.title;
    if (changes.color !== undefined) row.color = changes.color;
    if (changes.props) {
      row.props = { ...row.props };
      for (const [id, value] of Object.entries(changes.props)) {
        if (value === null || value === undefined) delete row.props[id];
        else row.props[id] = value;
      }
    }
    refreshRows([row.id]);
    rowSaves.set(row.id, (rowSaves.get(row.id) ?? 0) + 1);
    try {
      await schemaSaves;
      const saved = await written(api.patch(`${url}/rows/${row.id}`, changes));
      rowSaves.set(row.id, rowSaves.get(row.id) - 1);
      if (destroyed) return;
      // Only the last answer for a row is the truth; earlier ones are behind.
      if (rowSaves.get(row.id)) return;
      const differs = !same(saved.props, row.props) || saved.title !== row.title || saved.color !== row.color;
      Object.assign(row, saved);
      if (changes.title !== undefined) patchPage(row.id, { title: saved.title });
      if (differs) refreshRows([row.id]);
    } catch (error) {
      rowSaves.set(row.id, 0);
      toastError(error, t('Could not save the change'));
      load();
    }
  }

  /** Values a new row needs so that it shows up under the current filters. */
  function filterDefaults(view) {
    const props = {};
    for (const rule of view.filter ?? []) {
      const prop = property(rule.property);
      if (!prop) continue;
      if (rule.op === 'checked') props[prop.id] = true;
      else if (rule.op === 'is' && rule.value && (hasOptions(prop) || prop.type === 'person')) {
        props[prop.id] = prop.type === 'person' ? [Number(rule.value)] : rule.value;
      }
    }
    return props;
  }

  async function addRow({ props = {}, beforeId = null, afterId = null, edit = true } = {}) {
    if (!db.can_edit) return null;
    try {
      await schemaSaves;
      const row = await written(api.post(`${url}/rows`, {
        title: '',
        props: { ...filterDefaults(currentView()), ...props },
        before_id: beforeId,
        after_id: afterId,
      }));
      if (destroyed) return null;
      const anchor = beforeId ?? afterId;
      const index = db.rows.findIndex((item) => item.id === anchor);
      if (index < 0) db.rows.push(row);
      else db.rows.splice(beforeId ? index : index + 1, 0, row);
      db.rows.forEach((item, position) => {
        item.position = position + 1;
      });
      // Known to the rest of the application at once; the tree is not fetched again.
      addRowPage(databaseId, row);
      if (edit) editTitleOf = row.id;
      refreshRows();
      return row;
    } catch (error) {
      toastError(error, t('Could not add a row'));
      return null;
    }
  }

  async function deleteRow(row) {
    try {
      await written(api.delete(`/api/pages/${row.id}`));
      if (destroyed) return;
      db.rows = db.rows.filter((item) => item.id !== row.id);
      refreshRows();
      removePage(row.id);
      toast(t('Moved to the recycle bin'), {
        action: {
          label: t('Undo'),
          onClick: async () => {
            try {
              await api.post(`/api/trash/${row.id}/restore`);
              await load();
              refreshTree();
            } catch (error) {
              toastError(error);
            }
          },
        },
      });
    } catch (error) {
      toastError(error, t('Could not delete the row'));
    }
  }

  /** Put `row` before or after another row (manual order). */
  async function moveRow(row, { beforeId = null, afterId = null }) {
    const anchor = beforeId ?? afterId;
    if (anchor === row.id) return;
    const rows = db.rows.filter((item) => item.id !== row.id);
    const index = rows.findIndex((item) => item.id === anchor);
    if (index < 0) rows.push(row);
    else rows.splice(beforeId ? index : index + 1, 0, row);
    rows.forEach((item, position) => {
      item.position = position + 1;
    });
    db.rows = rows;
    refreshRows();
    try {
      await written(api.patch(`${url}/rows/${row.id}`, { before_id: beforeId, after_id: afterId }));
    } catch (error) {
      toastError(error, t('Could not move the row'));
      load();
    }
  }

  // -- property menus ---------------------------------------------------------------

  /** `onPick(type)` for a plain property, `onPreset(preset)` for a calculated one. */
  function chooseType(anchor, onPick, onPreset, placement = 'bottom-end') {
    openMenu({
      anchor,
      placement,
      items: [
        { heading: t('New property') },
        ...ADDABLE_TYPES.map((type) => ({
          label: TYPES[type].label,
          icon: TYPES[type].icon,
          onSelect: () => onPick(type),
        })),
        { separator: true },
        { heading: t('From another database') },
        {
          label: t('Relation'),
          icon: 'relation',
          description: t('Link rows to pages of another database'),
          onSelect: () => onPick('relation'),
        },
        {
          label: t('Rollup'),
          icon: 'rollup',
          description: t('Show or sum up a property of the linked pages'),
          onSelect: () => onPick('rollup'),
        },
        { separator: true },
        { heading: t('Calculated') },
        ...PRESETS.map((preset) => ({
          label: preset.label,
          icon: preset.icon,
          description: preset.description,
          onSelect: () => onPreset(preset),
        })),
      ],
    });
  }

  /** Every database the person can open, this one first. */
  function databases() {
    const all = [...store.pages.values()].filter((page) => page.kind === 'database');
    return all.sort((a, b) => (b.id === databaseId) - (a.id === databaseId) || (a.title || '').localeCompare(b.title || ''));
  }

  /** Which database a new relation links to. */
  function chooseDatabase(anchor, onPick) {
    openMenu({
      anchor,
      placement: 'bottom-end',
      items: [
        { heading: t('Link to which database?') },
        ...databases().map((page) => ({
          label: page.title || t('Untitled'),
          ...(page.icon ? { emoji: page.icon } : { icon: 'database' }),
          hint: page.id === databaseId ? t('This database') : null,
          onSelect: () => onPick(page),
        })),
      ],
    });
  }

  /** Change what a rollup shows. */
  function editRollup(prop, anchor) {
    if (!db.can_edit) return;
    openRollupEditor(property(prop.id) ?? prop, anchor, {
      properties: () => db.properties,
      onProperty: saveProperty,
      placement: 'bottom-start',
    });
  }

  /** A name no other property has: "Days", "Days 2"… */
  function freeName(wanted) {
    const used = new Set(db.properties.map((prop) => prop.name.toLowerCase()));
    let name = wanted;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${wanted} ${n}`;
    return name;
  }

  function newProperty(type) {
    const name = freeName(TYPES[type].label);
    const prop = { id: newId('p'), name, type };
    if (type === 'formula') {
      prop.expression = '';
      prop.format = 'number';
    }
    if (hasOptions(prop)) {
      prop.options =
        type === 'status'
          ? [
              { id: newId('o'), name: t('Not started'), color: 'gray', group: 'todo' },
              { id: newId('o'), name: t('In progress'), color: 'blue', group: 'in_progress' },
              { id: newId('o'), name: t('Done'), color: 'green', group: 'complete' },
            ]
          : [];
    }
    if (type === 'number') prop.format = 'number';
    return prop;
  }

  /** Add a property at the end, or next to another one (`beside`, `side`). */
  function addProperty(anchor, { beside = null, side = 'right', onAdded = null } = {}) {
    const place = (prop) => {
      onAdded?.(prop);
      if (beside) {
        const view = currentView();
        const order = orderedProperties(view).map((item) => item.id);
        order.splice(order.indexOf(beside.id) + (side === 'left' ? 0 : 1), 0, prop.id);
        view.order = order;
      }
      saveProperties([...db.properties, prop]);
      return root.querySelector(`[data-header="${prop.id}"]`);
    };
    chooseType(
      anchor,
      (type) => {
        if (type === 'relation') {
          chooseDatabase(anchor, (target) => {
            const prop = {
              id: newId('p'),
              name: freeName(target.title || t('Relation')),
              type: 'relation',
              database_id: target.id,
            };
            const cell = place(prop);
            if (cell) propertyMenu(prop, cell, { rename: true });
          });
          return;
        }
        if (type === 'rollup') {
          const relation = db.properties.find((prop) => prop.type === 'relation');
          if (!relation) {
            toast(t('Add a relation first: a rollup shows something about the pages it links to'));
            return;
          }
          const prop = {
            id: newId('p'),
            name: freeName(t('Rollup')),
            type: 'rollup',
            relation: relation.id,
            target: 'title',
            aggregate: 'show',
          };
          const cell = place(prop);
          editRollup(prop, cell ?? anchor);
          return;
        }
        const prop = newProperty(type);
        const cell = place(prop);
        if (cell) propertyMenu(prop, cell, { rename: true });
      },
      (preset) => {
        if (preset.key === 'formula') {
          const prop = newProperty('formula');
          const cell = place(prop);
          if (cell) editFormula(prop, cell);
          return;
        }
        // A ready-made formula: choose what it works on, nothing to write.
        openPresetBuilder({
          preset,
          anchor,
          properties: db.properties,
          onCreate: ({ name, expression, format }) => {
            place({ id: newId('p'), name: freeName(name), type: 'formula', expression, format });
          },
        });
      },
    );
  }

  /** Write or change the formula of a calculated property. */
  function editFormula(prop, anchor) {
    if (!db.can_edit) return;
    const current = property(prop.id) ?? prop;
    openFormulaEditor({
      anchor,
      prop: current,
      properties: db.properties,
      sampleRow: visibleRows(currentView())[0] ?? null,
      onSave: (changes) => saveProperty({ ...(property(prop.id) ?? current), ...changes }),
    });
  }

  async function duplicateProperty(prop) {
    try {
      await schemaSaves;
      const result = await api.post(`${url}/properties/${prop.id}/duplicate`);
      if (destroyed) return;
      db = result;
      render();
    } catch (error) {
      toastError(error, t('Could not duplicate the property'));
    }
  }

  /** The menu of a property (a column of the table), laid out as in Notion. */
  function propertyMenu(prop, anchor, { rename = false, at = null } = {}) {
    const view = currentView();
    const isTitle = prop.type === 'title';
    const latest = () => property(prop.id) ?? prop;
    const name = h('input', { class: 'input', type: 'text', value: prop.name, 'aria-label': t('Property name'), maxLength: 100 });
    const commitName = () => {
      const next = name.value.trim();
      const current = property(prop.id);
      if (!next || !current || next === current.name) return;
      // Formulas call properties by name: they follow the new one.
      saveProperties(
        db.properties.map((item) => {
          if (item.id === current.id) return { ...item, name: next };
          if (item.type !== 'formula' || !item.expression) return item;
          const expression = renameProperty(item.expression, current.name, next);
          return expression === item.expression ? item : { ...item, expression };
        }),
      );
    };
    name.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        popover.close();
      }
    });
    const row = (label, iconName, onClick, { danger = false, hint = null, keep = false, more = false } = {}) => {
      const el = h(
        'div',
        { class: `menu-item${danger ? ' is-danger' : ''}`, role: 'menuitem', tabIndex: -1 },
        icon(iconName, 16),
        h('span', { class: 'menu-label' }, label),
        hint ? h('span', { class: 'menu-hint' }, hint) : null,
        more ? icon('chevron-right', 14) : null,
      );
      el.addEventListener('click', () => {
        if (!keep) popover.close();
        onClick(el);
      });
      return el;
    };
    const submenu = (el, items) => openMenu({ anchor: el, placement: 'right-start', items });
    const separator = () => h('div', { class: 'menu-separator' });
    const wrapped = (view.wrap ?? []).includes(prop.id);
    const calc = view.calc ?? {};
    const sorted = (view.sort ?? []).find((rule) => rule.property === prop.id)?.direction;

    const content = h(
      'div',
      { class: 'menu db-property-menu' },
      h(
        'div',
        { class: 'db-property-name' },
        h('span', { class: 'db-property-type', title: TYPES[prop.type].label }, icon(TYPES[prop.type].icon, 16)),
        name,
      ),
      prop.type === 'formula' ? row(t('Edit formula'), 'formula', () => editFormula(prop, anchor)) : null,
      prop.type === 'rollup' ? row(t('Edit rollup'), 'rollup', () => editRollup(prop, anchor)) : null,
      prop.type === 'relation' && relatedDatabase(latest())
        ? row(
            t('Open “{name}”', { name: relatedDatabase(latest()).title || t('Untitled') }),
            'external',
            () => openPage(latest().database_id),
          )
        : null,
      hasOptions(prop) || prop.type === 'number'
        ? row(
            t('Edit property'),
            'sliders',
            (el) => openPropertyEditor(latest(), el, { onProperty: saveProperty }),
            { keep: true, more: true },
          )
        : null,
      isTitle || !ADDABLE_TYPES.includes(prop.type)
        ? null
        : row(
            t('Change type'),
            'refresh',
            (el) =>
              submenu(
                el,
                ADDABLE_TYPES.map((type) => ({
                  label: TYPES[type].label,
                  icon: TYPES[type].icon,
                  checked: type === latest().type,
                  onSelect: () => {
                    popover.close();
                    const current = latest();
                    if (type === current.type) return;
                    const next = { id: current.id, name: current.name, type };
                    if (hasOptions(next)) next.options = current.options ?? newProperty(type).options;
                    if (type === 'number') next.format = 'number';
                    saveProperty(next);
                  },
                })),
              ),
            { hint: TYPES[prop.type].label, keep: true, more: true },
          ),
      separator(),
      row(t('Filter'), 'filter', () => {
        const [op] = filterOps(prop)[0];
        changeView({ filter: [...(view.filter ?? []), { property: prop.id, op, value: null }] }, { full: true });
        openFilters(toolbar.querySelector('[data-control="filter"]'));
      }),
      row(
        t('Sort'),
        'sort',
        (el) =>
          submenu(el, [
            {
              label: t('Ascending'),
              icon: 'arrow-up',
              checked: sorted === 'asc',
              onSelect: () => {
                popover.close();
                changeView({ sort: [{ property: prop.id, direction: 'asc' }] }, { full: true });
              },
            },
            {
              label: t('Descending'),
              icon: 'arrow-down',
              checked: sorted === 'desc',
              onSelect: () => {
                popover.close();
                changeView({ sort: [{ property: prop.id, direction: 'desc' }] }, { full: true });
              },
            },
            sorted
              ? {
                  label: t('Remove sort'),
                  icon: 'x',
                  onSelect: () => {
                    popover.close();
                    changeView({ sort: view.sort.filter((rule) => rule.property !== prop.id) }, { full: true });
                  },
                }
              : null,
          ]),
        { keep: true, more: true },
      ),
      GROUPABLE.has(prop.type)
        ? row(t('Group'), 'rows', () => {
            // Grouping is what a board does: this view becomes one, grouped by the property.
            changeView({ type: 'board', groupBy: prop.id }, { full: true });
          }, { hint: view.type === 'board' && view.groupBy === prop.id ? t('Grouped') : t('As a board') })
        : null,
      view.type === 'table'
        ? row(
            t('Calculate'),
            'sum',
            (el) =>
              submenu(el, [
                { label: t('None'), checked: !calc[prop.id], onSelect: () => { popover.close(); changeView({ calc: { ...calc, [prop.id]: undefined } }); } },
                ...CALCULATIONS.map(([key, label]) => ({
                  label,
                  checked: calc[prop.id] === key,
                  onSelect: () => {
                    popover.close();
                    changeView({ calc: { ...calc, [prop.id]: key } });
                  },
                })),
              ]),
            { keep: true, more: true },
          )
        : null,
      isTitle
        ? null
        : row(t('Hide'), 'eye-off', () => changeView({ hidden: [...new Set([...(view.hidden ?? []), prop.id])] }, { full: true })),
      view.type === 'table'
        ? row(wrapped ? t('Unwrap content') : t('Wrap content'), 'wrap', () => {
            const wrap = new Set(view.wrap ?? []);
            if (wrapped) wrap.delete(prop.id);
            else wrap.add(prop.id);
            changeView({ wrap: [...wrap] });
          })
        : null,
      separator(),
      isTitle ? null : row(t('Insert left'), 'insert-left', () => addProperty(anchor, { beside: prop, side: 'left' })),
      row(t('Insert right'), 'insert-right', () => addProperty(anchor, { beside: prop, side: 'right' })),
      isTitle ? null : row(t('Duplicate property'), 'copy', () => duplicateProperty(prop)),
      isTitle
        ? null
        : row(t('Delete property'), 'trash-2', async () => {
            const sure = await confirmDialog({
              title: t('Delete “{name}”?', { name: latest().name }),
              message: t('The property and its values are removed from every row.'),
              confirmLabel: t('Delete'),
              danger: true,
            });
            if (sure) saveProperties(db.properties.filter((item) => item.id !== prop.id));
          }),
    );
    const popover = openPopover({
      // A right click opens the menu where the pointer is.
      anchor: at ? () => new DOMRect(at.x, at.y, 0, 0) : anchor,
      placement: 'bottom-start',
      offset: 2,
      className: 'menu-popover',
      content,
      restoreFocus: false,
      onClose: commitName,
    });
    if (rename) {
      name.focus();
      name.select();
    }
  }

  // -- rows -------------------------------------------------------------------------

  async function duplicateRow(row) {
    try {
      await written(api.post(`/api/pages/${row.id}/duplicate`));
      await load();
      refreshTree();
    } catch (error) {
      toastError(error, t('Could not duplicate the row'));
    }
  }

  /** What can be done with a row: the handle's menu and the right-click menu. */
  function rowMenu(row, anchor, { at = null } = {}) {
    const editable = db.can_edit && row.can_edit;
    openMenu({
      anchor: at ? () => new DOMRect(at.x, at.y, 0, 0) : anchor,
      items: [
        { label: t('Open in side peek'), icon: 'peek', onSelect: () => openPeek(row.id) },
        { label: t('Open as a full page'), icon: 'maximize', onSelect: () => openPage(row.id) },
        { label: t('Open in a new tab'), icon: 'external', onSelect: () => window.open(pagePath(row.id), '_blank', 'noopener') },
        { separator: true },
        { label: t('Copy link'), icon: 'link', onSelect: () => copyPageLink(row.id) },
        editable ? { label: t('Duplicate'), icon: 'copy', onSelect: () => duplicateRow(row) } : null,
        editable ? { label: t('Add a row below'), icon: 'plus', onSelect: () => addRow({ afterId: row.id }) } : null,
        editable
          ? {
              label: t('Color'),
              icon: 'palette',
              // Shown on the row here, and on its entry in the calendar.
              submenu: colorItems(row.color, (color) => updateRow(row, { color })),
            }
          : null,
        editable ? { separator: true } : null,
        editable ? { label: t('Delete'), icon: 'trash-2', danger: true, hint: 'Del', onSelect: () => deleteRow(row) } : null,
      ],
    });
  }

  /** Menu items to choose a colour of the palette; "Default" removes it. */
  function colorItems(current, onPick) {
    return COLORS.map((color) => ({
      label: color === 'default' ? t('No color') : t(color[0].toUpperCase() + color.slice(1)),
      swatch: color,
      checked: (current ?? 'default') === color,
      onSelect: () => onPick(color === 'default' ? null : color),
    }));
  }

  function setDatabaseColor(color) {
    db.color = color;
    pushViews.cancel();
    pushSchema(() => ({ views: db.views, color: db.color ?? null }));
  }

  // -- view menus -------------------------------------------------------------------

  function selectView(id) {
    viewId = id;
    storageSet(viewKey, id);
    render();
  }

  function addView(anchor) {
    const create = (type, name) => {
      const groupable = db.properties.find((prop) => GROUPABLE.has(prop.type));
      const view = { id: newId('v'), name, type };
      if (type === 'board') view.groupBy = groupable?.id ?? null;
      if (type === 'form') view.form = defaultForm(db.properties);
      db.views = [...db.views, view];
      selectView(view.id);
      pushViews();
    };
    openMenu({
      anchor,
      items: [
        { heading: t('New view') },
        ...VIEW_KINDS.map(([type, name, description]) => ({
          label: name,
          icon: VIEW_ICONS[type],
          description,
          onSelect: () => create(type, name),
        })),
      ],
    });
  }

  /** The address that shows a form by itself, for the people who fill it in. */
  async function copyFormLink(view) {
    const link = `${location.origin}${pagePath(databaseId)}?form=${view.id}`;
    if (await copyText(link)) toast(t('Link to the form copied'), { type: 'success', duration: 2500 });
    else toast(link, { duration: 10000 });
  }

  function viewMenu(view, anchor) {
    const hidden = new Set(view.hidden ?? []);
    openMenu({
      anchor,
      items: [
        {
          label: t('Rename…'),
          icon: 'pencil',
          onSelect: async () => {
            const name = await promptDialog({ title: t('Rename view'), value: view.name });
            if (name) changeView({ name }, { full: true });
          },
        },
        {
          label: t('Layout'),
          icon: VIEW_ICONS[view.type],
          submenu: VIEW_KINDS.map(([type, label]) => ({
            label,
            icon: VIEW_ICONS[type],
            checked: view.type === type,
            onSelect: () => {
              const groupable = db.properties.find((prop) => GROUPABLE.has(prop.type));
              changeView(
                {
                  type,
                  groupBy: view.groupBy ?? groupable?.id ?? null,
                  ...(type === 'form' && !view.form ? { form: defaultForm(db.properties) } : {}),
                },
                { full: true },
              );
            },
          })),
        },
        view.type === 'gallery'
          ? {
              label: t('Card preview'),
              icon: 'image',
              submenu: [
                ['cover', t('Page cover')],
                ['none', t('None')],
              ].map(([preview, label]) => ({
                label,
                checked: (view.preview ?? 'cover') === preview,
                onSelect: () => changeView({ preview }),
              })),
            }
          : null,
        view.type === 'gallery'
          ? {
              label: t('Card size'),
              icon: 'maximize',
              submenu: [
                ['small', t('Small')],
                ['medium', t('Medium')],
                ['large', t('Large')],
              ].map(([size, label]) => ({
                label,
                checked: (view.size ?? 'medium') === size,
                onSelect: () => changeView({ size }),
              })),
            }
          : null,
        view.type === 'form'
          ? { label: t('Copy the link to the form'), icon: 'link', onSelect: () => copyFormLink(view) }
          : null,
        view.type === 'board'
          ? {
              label: t('Group by'),
              icon: 'rows',
              submenu: db.properties
                .filter((prop) => GROUPABLE.has(prop.type))
                .map((prop) => ({
                  label: prop.name,
                  icon: TYPES[prop.type].icon,
                  checked: view.groupBy === prop.id,
                  onSelect: () => changeView({ groupBy: prop.id }, { full: true }),
                })),
            }
          : null,
        view.type === 'form'
          ? null
          : {
              label: t('Conditional color'),
              icon: 'paint',
              hint: (view.colors ?? []).length ? String(view.colors.length) : null,
              onSelect: () => openColors(toolbar.querySelector('[data-control="colors"]') ?? anchor),
            },
        view.type === 'form' ? null : {
          label: t('Properties'),
          icon: 'eye',
          submenu: db.properties
            .filter((prop) => prop.type !== 'title')
            .map((prop) => ({
              label: prop.name,
              icon: TYPES[prop.type].icon,
              checked: !hidden.has(prop.id),
              onSelect: () => {
                const next = new Set(view.hidden ?? []);
                if (next.has(prop.id)) next.delete(prop.id);
                else next.add(prop.id);
                changeView({ hidden: [...next] }, { full: true });
              },
            })),
        },
        {
          label: t('Color in the calendar'),
          icon: 'palette',
          // For every row that has no colour of its own.
          submenu: colorItems(db.color, setDatabaseColor),
        },
        { separator: true },
        {
          label: t('Duplicate view'),
          icon: 'copy',
          onSelect: () => {
            const copy = { ...JSON.parse(JSON.stringify(view)), id: newId('v'), name: `${view.name} copy` };
            db.views = [...db.views, copy];
            selectView(copy.id);
            pushViews();
          },
        },
        {
          label: t('Delete view'),
          icon: 'trash-2',
          danger: true,
          disabled: db.views.length < 2,
          onSelect: () => {
            db.views = db.views.filter((item) => item.id !== view.id);
            selectView(db.views[0].id);
            pushViews();
          },
        },
      ],
    });
  }

  // -- filters and sorts --------------------------------------------------------------

  function choice(options, value, onChange, label) {
    const select = h(
      'select',
      { class: 'select', 'aria-label': label },
      options.map(([key, text]) => h('option', { value: key, selected: String(key) === String(value) }, text)),
    );
    select.addEventListener('change', () => onChange(select.value));
    return select;
  }

  function rulesPopover(anchor, { title, emptyText, addLabel, rows, add }) {
    const list = h('div', { class: 'db-rules' });
    const draw = () => {
      const items = rows(draw);
      replace(
        list,
        h('div', { class: 'db-rules-title' }, title),
        items.length ? items : h('div', { class: 'db-rules-empty' }, emptyText),
        h(
          'button',
          {
            class: 'button button-ghost button-small db-rules-add',
            type: 'button',
            onclick: (event) =>
              openMenu({
                anchor: event.currentTarget,
                items: db.properties.map((prop) => ({
                  label: prop.name,
                  icon: TYPES[prop.type].icon,
                  onSelect: () => {
                    add(prop);
                    draw();
                  },
                })),
              }),
          },
          icon('plus', 14),
          addLabel,
        ),
      );
    };
    draw();
    openPopover({
      anchor,
      placement: 'bottom-end',
      className: 'db-rules-popover',
      content: list,
      restoreFocus: false,
      onClose: () => {
        if (!destroyed) renderToolbar();
      },
    });
  }

  function filterValue(prop, rule, update) {
    const needsValue = filterOps(prop).find(([op]) => op === rule.op)?.[2];
    if (!needsValue) return null;
    if (hasOptions(prop)) {
      return choice([['', t('Select…')], ...(prop.options ?? []).map((option) => [option.id, option.name])], rule.value ?? '', (value) => update({ value: value || null }), t('Value'));
    }
    if (prop.type === 'person') {
      return choice([['', t('Select…')], ...[...store.users].map(([id, name]) => [id, name])], rule.value ?? '', (value) => update({ value: value || null }), t('Value'));
    }
    if (prop.type === 'date') {
      return dateInput({ value: rule.value, label: t('Value'), onChange: (value) => update({ value }, false) }).el;
    }
    const input = h('input', {
      class: 'input',
      type: 'text',
      inputMode: prop.type === 'number' ? 'decimal' : null,
      value: rule.value ?? '',
      placeholder: t('Value'),
      'aria-label': t('Value'),
    });
    input.addEventListener('input', () => {
      const raw = input.value.trim();
      update({ value: raw === '' ? null : prop.type === 'number' ? (parseNumber(raw) ?? 0) : raw }, false);
    });
    return input;
  }

  function openFilters(anchor) {
    if (!anchor) return;
    rulesPopover(anchor, {
      title: t('Show rows where'),
      emptyText: t('No filters. Every row is shown.'),
      addLabel: t('Add a filter'),
      add: (prop) => {
        const [op] = filterOps(prop)[0];
        changeView({ filter: [...(currentView().filter ?? []), { property: prop.id, op, value: null }] });
      },
      rows: (draw) =>
        (currentView().filter ?? []).map((rule, index) => {
          const prop = property(rule.property);
          if (!prop) return null;
          const update = (changes, redraw = true) => {
            const next = [...currentView().filter];
            next[index] = { ...next[index], ...changes };
            changeView({ filter: next });
            if (redraw) draw();
          };
          return h(
            'div',
            { class: 'db-rule' },
            choice(db.properties.map((item) => [item.id, item.name]), prop.id, (id) => {
              const [op] = filterOps(property(id))[0];
              update({ property: id, op, value: null });
            }, t('Property')),
            choice(filterOps(prop).map(([op, label]) => [op, label]), rule.op, (op) => update({ op }), t('Condition')),
            filterValue(prop, rule, update),
            h(
              'button',
              {
                class: 'icon-button',
                type: 'button',
                'aria-label': t('Remove filter'),
                title: t('Remove filter'),
                onclick: () => {
                  changeView({ filter: currentView().filter.filter((_, i) => i !== index) });
                  draw();
                },
              },
              icon('x', 14),
            ),
          );
        }),
    });
  }

  /**
   * Conditional colours of a view, as in Notion: rows that meet a condition
   * are shown in a colour, the whole row or only the cell the rule is about.
   * The first rule a row meets wins.
   */
  function openColors(anchor) {
    if (!anchor) return;
    rulesPopover(anchor, {
      title: t('Conditional color'),
      emptyText: t('No color settings. Add one to color the rows that meet a condition.'),
      addLabel: t('New color setting'),
      add: (prop) => {
        const [op] = filterOps(prop)[0];
        const used = new Set((currentView().colors ?? []).map((rule) => rule.color));
        const color = COLORS.slice(1).find((item) => !used.has(item)) ?? 'yellow';
        changeView({
          colors: [...(currentView().colors ?? []), { property: prop.id, op, value: null, color, scope: 'row' }],
        });
      },
      rows: (draw) =>
        (currentView().colors ?? []).map((rule, index) => {
          const prop = property(rule.property);
          if (!prop) return null;
          const update = (changes, redraw = true) => {
            const next = [...currentView().colors];
            next[index] = { ...next[index], ...changes };
            changeView({ colors: next });
            if (redraw) draw();
          };
          const swatch = h(
            'button',
            {
              class: 'db-color-pick',
              type: 'button',
              title: t('Color'),
              'aria-label': t('Color'),
              onclick: () =>
                openMenu({
                  anchor: swatch,
                  items: COLORS.slice(1).map((color) => ({
                    label: t(color[0].toUpperCase() + color.slice(1)),
                    swatch: color,
                    checked: rule.color === color,
                    onSelect: () => update({ color }),
                  })),
                }),
            },
            h('span', { class: 'db-swatch', dataset: { color: rule.color } }),
          );
          return h(
            'div',
            { class: 'db-rule db-color-rule' },
            choice(db.properties.map((item) => [item.id, item.name]), prop.id, (id) => {
              const [op] = filterOps(property(id))[0];
              update({ property: id, op, value: null });
            }, t('Property')),
            choice(filterOps(prop).map(([op, label]) => [op, label]), rule.op, (op) => update({ op }), t('Condition')),
            filterValue(prop, rule, update),
            swatch,
            choice(
              [
                ['row', t('Whole row')],
                ['cell', t('Only the cell')],
              ],
              rule.scope ?? 'row',
              (scope) => update({ scope }),
              t('What is colored'),
            ),
            h(
              'button',
              {
                class: 'icon-button',
                type: 'button',
                'aria-label': t('Remove color setting'),
                title: t('Remove color setting'),
                onclick: () => {
                  changeView({ colors: currentView().colors.filter((_, i) => i !== index) });
                  draw();
                },
              },
              icon('x', 14),
            ),
          );
        }),
    });
  }

  /** The colours the rules of a view give a row: { row, cells: { property id: colour } }. */
  function tintOf(row, view) {
    const result = { row: null, cells: {} };
    for (const rule of view.colors ?? []) {
      const prop = property(rule.property);
      if (!prop) continue;
      // A rule that still waits for its value colours nothing.
      const needsValue = filterOps(prop).find(([op]) => op === rule.op)?.[2];
      if (needsValue && (rule.value === null || rule.value === undefined || rule.value === '')) continue;
      if (!matchesFilter(row, prop, rule)) continue;
      if (rule.scope === 'cell') result.cells[prop.id] ??= rule.color;
      else result.row ??= rule.color;
    }
    return result;
  }

  /** How many properties this view does not show. */
  function hiddenCount(view) {
    const hidden = new Set(view.hidden ?? []);
    return db.properties.filter((prop) => hidden.has(prop.id)).length;
  }

  /**
   * Which properties a view shows: the columns of a table, the lines on the
   * cards of a board. Each view has its own choice, and the list stays open
   * while properties are switched on and off.
   */
  function openProperties(anchor) {
    const list = h('div', { class: 'db-rules db-props' });
    const draw = () => {
      const view = currentView();
      const board = view.type === 'board';
      const heading =
        { board: t('Shown on the cards'), gallery: t('Shown on the cards'), feed: t('Shown in the feed') }[view.type] ??
        t('Shown in this table');
      const hidden = new Set(view.hidden ?? []);
      // The name is always shown; a board shows what it is grouped by as its columns.
      const listed = orderedProperties(view).filter((prop) => prop.type !== 'title' && !(board && prop.id === view.groupBy));
      const setHidden = (ids) => {
        changeView({ hidden: [...ids] });
        draw();
      };
      replace(
        list,
        h(
          'div',
          { class: 'db-props-head' },
          h('span', { class: 'db-rules-title' }, heading),
          h(
            'span',
            { class: 'db-props-all' },
            h('button', { type: 'button', onclick: () => setHidden([]) }, t('Show all')),
            h('button', { type: 'button', onclick: () => setHidden(listed.map((prop) => prop.id)) }, t('Hide all')),
          ),
        ),
        listed.length
          ? listed.map((prop) => {
              const shown = !hidden.has(prop.id);
              return h(
                'button',
                {
                  class: `db-prop-toggle${shown ? ' is-shown' : ''}`,
                  type: 'button',
                  role: 'switch',
                  'aria-checked': String(shown),
                  dataset: { prop: prop.id },
                  onclick: () => {
                    const next = new Set(hidden);
                    if (shown) next.add(prop.id);
                    else next.delete(prop.id);
                    setHidden(next);
                  },
                },
                icon(TYPES[prop.type].icon, 15),
                h('span', { class: 'db-prop-toggle-name' }, prop.name),
                icon(shown ? 'eye' : 'eye-off', 15),
              );
            })
          : h('div', { class: 'db-rules-empty' }, t('This database has no other properties yet.')),
      );
    };
    draw();
    openPopover({
      anchor,
      placement: 'bottom-end',
      className: 'db-rules-popover',
      content: list,
      restoreFocus: false,
      onClose: () => {
        if (!destroyed) renderToolbar();
      },
    });
  }

  function openSorts(anchor) {
    rulesPopover(anchor, {
      title: t('Sort by'),
      emptyText: t('No sorting. Rows keep the order you give them by dragging.'),
      addLabel: t('Add a sort'),
      add: (prop) => changeView({ sort: [...(currentView().sort ?? []), { property: prop.id, direction: 'asc' }] }),
      rows: (draw) =>
        (currentView().sort ?? []).map((rule, index) => {
          const update = (changes) => {
            const next = [...currentView().sort];
            next[index] = { ...next[index], ...changes };
            changeView({ sort: next });
            draw();
          };
          return h(
            'div',
            { class: 'db-rule' },
            choice(db.properties.map((item) => [item.id, item.name]), rule.property, (id) => update({ property: id }), t('Property')),
            choice(
              [
                ['asc', t('Ascending')],
                ['desc', t('Descending')],
              ],
              rule.direction,
              (direction) => update({ direction }),
              t('Direction'),
            ),
            h(
              'button',
              {
                class: 'icon-button',
                type: 'button',
                'aria-label': t('Remove sort'),
                title: t('Remove sort'),
                onclick: () => {
                  changeView({ sort: currentView().sort.filter((_, i) => i !== index) });
                  draw();
                },
              },
              icon('x', 14),
            ),
          );
        }),
    });
  }

  // -- rendering ----------------------------------------------------------------------

  const saveTitle = debounce(async (value) => {
    try {
      const result = await api.patch(`/api/pages/${databaseId}`, { title: value });
      db.title = result.title;
      patchPage(databaseId, { title: result.title });
    } catch (error) {
      toastError(error, t('Could not rename the database'));
    }
  }, 500);

  function renderTitle() {
    if (!inline) {
      titleBar.hidden = true;
      return;
    }
    const input = h('input', {
      class: 'db-title',
      type: 'text',
      value: db.title,
      placeholder: t('New database'),
      readOnly: !db.can_edit,
      'aria-label': t('Database name'),
      maxLength: 300,
    });
    input.addEventListener('input', () => {
      db.title = input.value;
      saveTitle(input.value);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') input.blur();
    });
    replace(
      titleBar,
      h('span', { class: 'db-title-icon' }, db.icon || icon('database', 18)),
      input,
      h(
        'a',
        { class: 'icon-button db-open', href: pagePath(databaseId), dataset: { link: '' }, title: t('Open as a full page'), 'aria-label': t('Open as a full page') },
        icon('maximize', 15),
      ),
    );
  }

  function renderToolbar() {
    const view = currentView();
    toolbar.hidden = isFormOnly();
    // A form has no rows to filter, sort or search.
    const listing = view.type !== 'form';
    const tabs = db.views.map((item) => {
      const active = item.id === view.id;
      const tab = h(
        'button',
        {
          class: `db-tab${active ? ' is-active' : ''}`,
          type: 'button',
          role: 'tab',
          'aria-selected': active ? 'true' : 'false',
          title: active && db.can_edit ? t('View options') : item.name,
        },
        icon(VIEW_ICONS[item.type], 15),
        h('span', null, item.name),
      );
      tab.addEventListener('click', () => {
        if (!active) selectView(item.id);
        else if (db.can_edit) viewMenu(item, tab);
      });
      return tab;
    });
    const control = (name, label, iconName, count, onClick, text = null) => {
      const button = h(
        'button',
        {
          class: `db-control${count ? ' is-on' : ''}`,
          type: 'button',
          title: label,
          'aria-label': label,
          dataset: { control: name },
        },
        icon(iconName, 15),
        count ? h('span', null, text ?? `${label} · ${count}`) : null,
      );
      button.addEventListener('click', () => onClick(button));
      return button;
    };
    const search = h('input', {
      class: 'db-search',
      type: 'text',
      value: query,
      placeholder: t('Type to search…'),
      'aria-label': t('Search this database'),
      hidden: !searchOpen && !query,
    });
    search.addEventListener('input', () => {
      query = search.value;
      renderBody();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        query = '';
        searchOpen = false;
        render();
      }
    });
    replace(
      toolbar,
      h(
        'div',
        { class: 'db-tabs', role: 'tablist' },
        tabs,
        db.can_edit
          ? h(
              'button',
              {
                class: 'db-tab db-tab-add',
                type: 'button',
                title: t('Add a view'),
                'aria-label': t('Add a view'),
                onclick: (event) => addView(event.currentTarget),
              },
              icon('plus', 15),
            )
          : null,
      ),
      h(
        'div',
        { class: 'db-controls' },
        listing ? control('filter', t('Filter'), 'filter', (view.filter ?? []).length, openFilters) : null,
        listing ? control('sort', t('Sort'), 'sort', (view.sort ?? []).length, openSorts) : null,
        listing && db.can_edit
          ? control('colors', t('Conditional color'), 'paint', (view.colors ?? []).length, openColors)
          : null,
        listing && db.can_edit
          ? control(
              'properties',
              view.type === 'board' ? t('Properties shown on the cards') : t('Properties shown in this view'),
              'eye',
              hiddenCount(view),
              openProperties,
              `${hiddenCount(view)} hidden`,
            )
          : null,
        listing
          ? control('search', t('Search'), 'search', 0, () => {
              searchOpen = true;
              search.hidden = false;
              search.focus();
            })
          : null,
        listing ? search : null,
        db.can_edit ? control('view', t('View options'), 'more', 0, (button) => viewMenu(view, button)) : null,
        listing && db.can_edit
          ? h(
              'button',
              { class: 'button button-primary button-small db-new', type: 'button', onclick: () => addRow() },
              t('New'),
            )
          : null,
      ),
    );
  }

  /** The table on screen, for changes that touch a few rows only. */
  let table = null;

  /**
   * Rows were added, removed, moved or changed (`dirty`: the ids of changed
   * ones). A table redraws those lines only; a board is drawn again.
   */
  function refreshRows(dirty = []) {
    const view = currentView();
    if (!table || view.type !== 'table') {
      renderBody();
      return;
    }
    table.sync(visibleRows(view), new Set(dirty));
    if (editTitleOf) {
      const id = editTitleOf;
      editTitleOf = null;
      table.edit(id, 'title');
    }
  }

  /** The form a link asked for, when this page shows nothing else. */
  function isFormOnly() {
    const view = formOnly ? db?.views.find((item) => item.id === formOnly && item.type === 'form') : null;
    return Boolean(view);
  }

  /** A form changed in its builder: stored without drawing it again. */
  function saveForm(view, form) {
    view.form = form;
    pushViews();
  }

  /** Rows as they are on the server now, without touching what is on screen. */
  async function refetchRows() {
    try {
      const result = await api.get(url);
      if (destroyed) return;
      db.rows = result.rows;
      db.related = mergeRelated(db.related, result.related ?? {});
      excerpts = null;
    } catch {
      // The next load shows them.
    }
  }

  function renderBody() {
    const view = currentView();
    db.related ??= {};
    bindSchema(db.properties, db.related);
    bodyCleanup?.();
    bodyCleanup = null;
    root.classList.toggle('is-form-only', isFormOnly());
    const scroller = body.querySelector('.db-scroll');
    const scroll = scroller ? [scroller.scrollLeft, scroller.scrollTop] : null;
    const editing = editTitleOf;
    editTitleOf = null;
    const context = {
      db,
      view,
      rows: visibleRows(view),
      properties: shownProperties(view),
      canEdit: db.can_edit,
      /** Manual order only makes sense while nothing sorts the rows. */
      sorted: (view.sort ?? []).length > 0,
      editTitleOf: editing,
      property,
      updateRow,
      addRow,
      deleteRow,
      moveRow,
      saveProperty,
      changeView,
      propertyMenu,
      addProperty,
      editFormula,
      editRollup,
      tint: (row) => tintOf(row, view),
      // A row opens beside the database, as in Notion; Ctrl+click and the
      // middle button open it in a new tab.
      openRow: (row, event) => (wantsNewTab(event) ? openPage(row.id, event) : openPeek(row.id)),
      rowMenu,
      peekedId: peekedPageId(),
      excerpts: () => {
        excerpts ??= api.get(`${url}/excerpts`).then(
          (result) => result.excerpts,
          () => ({}),
        );
        return excerpts;
      },
      // Forms.
      formOnly: isFormOnly(),
      filling: isFormOnly() || previewed.has(view.id),
      setFilling: (on) => {
        if (on) previewed.add(view.id);
        else previewed.delete(view.id);
        renderBody();
      },
      saveForm: (form) => saveForm(view, form),
      copyFormLink: () => copyFormLink(view),
      afterSubmit: refetchRows,
      redraw: renderBody,
    };
    table = null;
    let drawn;
    if (view.type === 'board') drawn = renderBoard(context);
    else if (view.type === 'gallery') drawn = renderGallery(context);
    else if (view.type === 'feed') {
      const feed = renderFeed(context);
      bodyCleanup = feed.destroy;
      drawn = feed.el;
    } else if (view.type === 'form') drawn = renderForm(context);
    else {
      table = renderTable(context);
      drawn = table.el;
    }
    replace(body, drawn);
    const next = body.querySelector('.db-scroll');
    if (next && scroll) {
      [next.scrollLeft, next.scrollTop] = scroll;
    }
    body.querySelector('[data-autofocus]')?.focus();
  }

  function render() {
    if (!db || destroyed) return;
    renderTitle();
    renderToolbar();
    renderBody();
  }

  async function load() {
    try {
      const before = writes;
      const result = await api.get(url);
      if (destroyed) return;
      // Something was written while the answer was on its way: ask again,
      // or a row that was just deleted would come back on the screen.
      if (before !== writes) {
        reload();
        return;
      }
      db = result;
      excerpts = null;
      // A link to a form opens that form.
      if (isFormOnly()) viewId = formOnly;
      render();
    } catch (error) {
      if (destroyed) return;
      replace(
        root,
        h(
          'div',
          { class: 'db-missing' },
          icon('database', 18),
          error?.status === 404
            ? t('This database was deleted, or it is not shared with you.')
            : t('The database could not be loaded.'),
        ),
      );
    }
  }

  load();
  // A row changed somewhere else (in the side peek, on its own page): follow.
  const reload = debounce(() => {
    if (!destroyed && db) load();
  }, 250);
  const subscriptions = [
    on('row-updated', ({ databaseId: changed }) => {
      if (changed === databaseId) reload();
    }),
    on('peek', ({ closed }) => {
      if (!db || destroyed) return;
      renderBody();
      // What was written or deleted in the panel shows up when it closes.
      if (closed) reload();
    }),
    // A comment was written on a row's page: its count follows.
    on('row-comments', ({ databaseId: changed, rowId, count }) => {
      const row = changed === databaseId && db && !destroyed ? db.rows.find((item) => item.id === rowId) : null;
      if (!row || row.comments === count) return;
      row.comments = count;
      if (currentView().type === 'table') refreshRows([rowId]);
    }),
    // Dates and numbers are written another way now.
    on('prefs', () => {
      if (db && !destroyed) render();
    }),
  ];
  return {
    reload: load,
    destroy() {
      pushViews.flush();
      saveTitle.flush();
      reload.cancel();
      for (const unsubscribe of subscriptions) unsubscribe();
      bodyCleanup?.();
      destroyed = true;
    },
  };
}
