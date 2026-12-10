// Property types of a database: how a value is shown, edited, compared,
// filtered and summed up. Shared by the table, the board and the property
// list at the top of a row's page.
import { api } from '../../lib/api.js';
import { addDays, formatDateTime, now, parseTime } from '../../lib/bgcalendar.js';
import { createMonthPicker, dateInput, timeInput } from '../../lib/datepicker.js';
import { h, replace } from '../../lib/dom.js';
import { decimalMark, formatNumber, parseNumber } from '../../lib/format.js';
import { FormulaError, dateValue, evaluate, isDate, sameName, toText } from '../../lib/formula.js';
import { t } from '../../lib/i18n.js';
import { icon } from '../../lib/icons.js';
import { openPopover } from '../../lib/popover.js';
import { initials } from '../../lib/util.js';
import { navigate, pagePath } from '../router.js';
import { store, userName } from '../store.js';

export const TYPES = {
  title: { label: t('Title'), icon: 'text' },
  text: { label: t('Text'), icon: 'align-left' },
  number: { label: t('Number'), icon: 'hash' },
  select: { label: t('Select'), icon: 'select' },
  multi_select: { label: t('Multi-select'), icon: 'list' },
  status: { label: t('Status'), icon: 'status' },
  date: { label: t('Date'), icon: 'calendar' },
  person: { label: t('Person'), icon: 'users' },
  checkbox: { label: t('Checkbox'), icon: 'checkbox' },
  url: { label: 'URL', icon: 'link' },
  formula: { label: t('Formula'), icon: 'formula' },
  relation: { label: t('Relation'), icon: 'relation' },
  rollup: { label: t('Rollup'), icon: 'rollup' },
};
/** Types whose values are worked out from other values and never typed in. */
export const COMPUTED_TYPES = new Set(['formula', 'rollup']);
/** Types set up in a way of their own: a formula is written, a relation needs its database. */
const SPECIAL_TYPES = new Set(['title', 'formula', 'relation', 'rollup']);
/** Types offered when adding a property (a database has exactly one title). */
export const ADDABLE_TYPES = Object.keys(TYPES).filter((type) => !SPECIAL_TYPES.has(type));
/** What a rollup can tell about the related rows. */
export const ROLLUPS = [
  ['show', t('Show the values')],
  ['count', t('Count the pages')],
  ['values', t('Count values')],
  ['unique', t('Count unique values')],
  ['sum', t('Sum')],
  ['average', t('Average')],
  ['min', t('Min')],
  ['max', t('Max')],
  ['checked', t('Checked')],
  ['percent_checked', t('Percent checked')],
];
export const COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];
export const NUMBER_FORMATS = [
  ['number', t('Number')],
  ['percent', t('Percent')],
  ['bar', t('Progress bar')],
];
const OPTION_TYPES = new Set(['select', 'multi_select', 'status']);

export function hasOptions(prop) {
  return OPTION_TYPES.has(prop.type);
}

export function newId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return prefix + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function nextColor(options) {
  const used = new Set(options.map((option) => option.color));
  return COLORS.slice(1).find((color) => !used.has(color)) ?? COLORS[1 + (options.length % 9)];
}

/** What a formula gives when it cannot be calculated. */
export class FormulaFailure {
  constructor(message) {
    this.message = message;
  }
}

export function isEmpty(value) {
  return (
    value === null ||
    value === undefined ||
    value === '' ||
    (Array.isArray(value) && !value.length) ||
    value instanceof FormulaFailure ||
    (value instanceof RollupList && !value.values.length)
  );
}

/** "23.11.2026", or "23.11.2026 14:30" for a date with a time. */
export const formatDate = formatDateTime;


// -- formulas ---------------------------------------------------------------------

/** Property → all properties of its database: a formula reads the others by name. */
const schemas = new WeakMap();

/** Property → what the relations of its database point at (see `related` of a database). */
const links = new WeakMap();

/**
 * Tell the formulas of a database which properties it has, and its relations
 * and rollups what is on the other side (`related`: database id → its name,
 * properties and the linked rows). Cheap; call it whenever they change.
 */
export function bindSchema(properties, related) {
  for (const prop of properties) {
    schemas.set(prop, properties);
    if (related !== undefined) links.set(prop, related);
  }
  // A rollup may read a formula of the other database.
  for (const entry of Object.values(related ?? {})) {
    for (const prop of entry.properties ?? []) schemas.set(prop, entry.properties);
  }
  return properties;
}

// -- relations and rollups --------------------------------------------------------

/** The database a relation points at, as far as it is known here, or null. */
export function relatedDatabase(prop) {
  return links.get(prop)?.[prop.database_id] ?? null;
}

/** The rows a relation of `row` links to (those the person may see). */
function relatedRows(row, relation) {
  const target = relatedDatabase(relation);
  if (!target) return [];
  const rows = [];
  for (const id of row.props?.[relation.id] ?? []) {
    const found = target.rows?.[id];
    if (!found) continue;
    found.id = id;
    rows.push(found);
  }
  return rows;
}

/** Several values of a property of another database, shown side by side. */
export class RollupList {
  constructor(prop, values) {
    this.prop = prop;
    this.values = values;
  }
}

function rollupValue(row, prop) {
  const properties = schemas.get(prop) ?? [];
  const relation = properties.find((item) => item.id === prop.relation && item.type === 'relation');
  const target = relation ? relatedDatabase(relation) : null;
  if (!target) return null;
  const rows = relatedRows(row, relation);
  const aggregate = prop.aggregate ?? 'show';
  if (aggregate === 'count') return rows.length;
  const of =
    target.properties.find((item) => item.id === prop.target) ?? target.properties.find((item) => item.type === 'title');
  // What the other side links to is not known here: no rollup of a rollup.
  if (!of || of.type === 'rollup' || of.type === 'relation') return null;
  if (aggregate === 'checked' || aggregate === 'percent_checked') {
    const checked = rows.filter((item) => valueOf(item, of) === true).length;
    if (aggregate === 'checked') return checked;
    return rows.length ? Math.round((checked / rows.length) * 100) : null;
  }
  const values = rows.map((item) => valueOf(item, of)).filter((value) => !isEmpty(value));
  if (aggregate === 'show') return new RollupList(of, values);
  if (aggregate === 'values') return values.length;
  if (aggregate === 'unique') return new Set(values.map((value) => JSON.stringify(value))).size;
  if ((aggregate === 'min' || aggregate === 'max') && values.length && values.every((value) => value?.start)) {
    // The earliest or the latest date.
    const sorted = [...values].sort((a, b) => String(a.start).localeCompare(String(b.start)));
    return new RollupList(of, [aggregate === 'min' ? sorted[0] : sorted.at(-1)]);
  }
  const numbers = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (!numbers.length) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  if (aggregate === 'sum') return Math.round(sum * 1e6) / 1e6;
  if (aggregate === 'average') return Math.round((sum / numbers.length) * 100) / 100;
  return aggregate === 'min' ? Math.min(...numbers) : Math.max(...numbers);
}

function relationChip(id, row, { link = false } = {}) {
  const content = [
    h('span', { class: 'db-relation-icon', 'aria-hidden': 'true' }, row.icon || icon('file-text', 13)),
    h('span', { class: 'db-relation-title' }, row.title || t('Untitled')),
  ];
  return link
    ? h('a', { class: 'db-relation', href: pagePath(id), dataset: { link: '' } }, content)
    : h('span', { class: 'db-relation' }, content);
}

/** A stored value the way a formula sees it. */
function formulaInput(row, prop) {
  const value = prop.type === 'title' ? row.title : (row.props?.[prop.id] ?? null);
  switch (prop.type) {
    case 'checkbox':
      return value === true;
    case 'select':
    case 'status':
      return prop.options?.find((option) => option.id === value)?.name ?? null;
    case 'multi_select':
      return (value ?? []).map((id) => prop.options?.find((option) => option.id === id)?.name).filter(Boolean);
    case 'person':
      return (value ?? []).map((id) => userName(id)).filter(Boolean);
    case 'date':
      return value?.start ? dateValue(value.start, value.end) : null;
    case 'relation':
      return relatedRows(row, prop).map((item) => item.title || t('Untitled'));
    case 'rollup': {
      const rolled = rollupValue(row, prop);
      return rolled instanceof RollupList ? rolled.values.map((item) => textOf(rolled.prop, item)) : rolled;
    }
    default:
      return value === '' ? null : value;
  }
}

/** Row → the formulas calculated for it, until something they read changes. */
const calculated = new WeakMap();

function formulaValue(row, prop, trail = []) {
  const properties = schemas.get(prop) ?? [prop];
  const today = now().date;
  let cache = calculated.get(row);
  if (!cache || cache.props !== row.props || cache.title !== row.title || cache.properties !== properties || cache.today !== today) {
    cache = { props: row.props, title: row.title, properties, today, values: new Map() };
    calculated.set(row, cache);
  }
  if (cache.values.has(prop.id)) return cache.values.get(prop.id);
  let value = null;
  if ((prop.expression ?? '').trim()) {
    const result = evaluate(prop.expression, {
      today,
      prop(name) {
        const target = properties.find((item) => sameName(item.name, name));
        if (!target) throw new FormulaError(t('There is no property “{name}”', { name }));
        if (target.type !== 'formula') return formulaInput(row, target);
        if (target === prop || trail.includes(target.id)) throw new FormulaError(t('The formula refers to itself'));
        const inner = formulaValue(row, target, [...trail, prop.id]);
        if (inner instanceof FormulaFailure) throw new FormulaError(`${target.name}: ${inner.message}`);
        return inner;
      },
    });
    value = 'error' in result ? new FormulaFailure(result.error) : result.value;
  }
  // Inside another formula the answer may be cut short by a loop: only what
  // was calculated from the top is remembered.
  if (!trail.length) cache.values.set(prop.id, value);
  return value;
}

/** The value of a property for a row (the title lives on the row itself). */
export function valueOf(row, prop) {
  if (prop.type === 'formula') return formulaValue(row, prop);
  if (prop.type === 'rollup') return rollupValue(row, prop);
  return prop.type === 'title' ? row.title : (row.props?.[prop.id] ?? null);
}

/** Check a formula against a database: null when it is fine, or what is wrong. */
export function formulaProblem(expression, prop, properties, row = null) {
  if (!expression.trim()) return null;
  const trial = { ...prop, expression };
  const all = properties.map((item) => (item.id === prop.id ? trial : item));
  bindSchema(all);
  const value = formulaValue(row ?? { id: 0, title: '', props: {} }, trial);
  bindSchema(properties);
  return value instanceof FormulaFailure ? value.message : null;
}

/** What a formula would show for a row, as text (for the preview in its editor). */
export function formulaPreview(expression, prop, properties, row) {
  const trial = { ...prop, expression };
  const all = properties.map((item) => (item.id === prop.id ? trial : item));
  bindSchema(all);
  const value = formulaValue(row, trial);
  bindSchema(properties);
  return value instanceof FormulaFailure ? { error: value.message } : { text: toText(value) };
}

function renderFormula(prop, value) {
  if (value instanceof FormulaFailure) {
    return h('span', { class: 'db-formula-error', title: value.message }, icon('warning', 13), t('Error'));
  }
  if (isEmpty(value)) return null;
  if (typeof value === 'number') return renderValue({ ...prop, type: 'number' }, value);
  if (typeof value === 'boolean') {
    return h('input', { type: 'checkbox', class: 'db-checkbox', checked: value, disabled: true, tabIndex: -1, 'aria-label': prop.name });
  }
  if (isDate(value)) return h('span', { class: 'db-date' }, toText(value));
  return h('span', { class: 'db-text' }, toText(value));
}

// -- showing ----------------------------------------------------------------------

export function optionPill(option, { status = false, onRemove = null } = {}) {
  return h(
    'span',
    { class: `db-pill${status ? ' is-status' : ''}`, dataset: { color: option.color || 'default' } },
    status ? h('span', { class: 'db-pill-dot' }) : null,
    h('span', { class: 'db-pill-text' }, option.name),
    onRemove
      ? h(
          'button',
          {
            class: 'db-pill-remove',
            type: 'button',
            'aria-label': t('Remove {name}', { name: option.name }),
            onmousedown: (event) => event.preventDefault(),
            onclick: (event) => {
              event.stopPropagation();
              onRemove();
            },
          },
          icon('x', 11),
        )
      : null,
  );
}

export function personChip(userId) {
  const name = userName(userId) ?? t('Former member');
  return h(
    'span',
    { class: 'db-person' },
    h('span', { class: 'db-avatar', 'aria-hidden': 'true' }, initials(name)),
    h('span', { class: 'db-person-name' }, name),
  );
}

function renderRollup(prop, value, options) {
  if (isEmpty(value)) return null;
  if (value instanceof RollupList) {
    const items = value.values.map((item) => renderValue(value.prop, item, options)).filter(Boolean);
    return items.length ? h('span', { class: 'db-pills db-rollup' }, items) : null;
  }
  const format = prop.aggregate === 'percent_checked' ? 'percent' : 'number';
  return renderValue({ ...prop, type: 'number', format }, value);
}

/**
 * DOM for a value, or null when there is nothing to show.
 * `links`: related pages are links (where a click does not edit the value).
 */
export function renderValue(prop, value, options = {}) {
  if (prop.type === 'formula') return renderFormula(prop, value);
  if (prop.type === 'rollup') return renderRollup(prop, value, options);
  if (isEmpty(value) && prop.type !== 'checkbox') return null;
  switch (prop.type) {
    case 'title':
    case 'text':
      return h('span', { class: 'db-text' }, value);
    case 'number': {
      if (prop.format === 'bar') {
        const percent = Math.max(0, Math.min(100, Number(value)));
        return h(
          'span',
          { class: 'db-progress' },
          h('span', { class: 'db-progress-number' }, `${formatNumber(value)}%`),
          h('span', { class: 'db-progress-track' }, h('span', { class: 'db-progress-fill', style: { width: `${percent}%` } })),
        );
      }
      return h('span', { class: 'db-number' }, prop.format === 'percent' ? `${formatNumber(value)}%` : formatNumber(value));
    }
    case 'select':
    case 'status': {
      const option = prop.options?.find((item) => item.id === value);
      return option ? optionPill(option, { status: prop.type === 'status' }) : null;
    }
    case 'multi_select': {
      const options = (value ?? []).map((id) => prop.options?.find((item) => item.id === id)).filter(Boolean);
      return options.length ? h('span', { class: 'db-pills' }, options.map((option) => optionPill(option))) : null;
    }
    case 'date':
      return h(
        'span',
        { class: 'db-date' },
        formatDate(value.start),
        value.end ? [' → ', formatDate(value.end)] : null,
      );
    case 'person':
      return h('span', { class: 'db-pills' }, value.map((id) => personChip(id)));
    case 'relation': {
      const rows = relatedDatabase(prop)?.rows ?? {};
      const chips = value.filter((id) => rows[id]).map((id) => relationChip(id, rows[id], options));
      return chips.length ? h('span', { class: 'db-pills' }, chips) : null;
    }
    case 'checkbox':
      return h('input', {
        type: 'checkbox',
        class: 'db-checkbox',
        checked: value === true,
        tabIndex: -1,
        'aria-label': prop.name,
      });
    case 'url':
      return h(
        'a',
        {
          class: 'db-url',
          href: value,
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
          onclick: (event) => event.stopPropagation(),
        },
        value.replace(/^https?:\/\//, ''),
      );
    default:
      return null;
  }
}

// -- editing ----------------------------------------------------------------------

/** An input laid exactly over the cell, the way Notion edits text and numbers. */
function editInline(prop, value, anchor, onChange, onTab = null) {
  const multiline = prop.type === 'text';
  const input = h(multiline ? 'textarea' : 'input', {
    class: 'db-inline-input',
    type: multiline ? null : 'text',
    inputMode: prop.type === 'number' ? 'decimal' : null,
    rows: multiline ? 1 : null,
    // A number is typed the way it is shown: with the person's decimal sign.
    value: prop.type === 'number' && value !== null && value !== undefined ? String(value).replace('.', decimalMark()) : (value ?? ''),
    placeholder: prop.type === 'url' ? 'https://…' : '',
    'aria-label': prop.name,
    spellcheck: prop.type === 'text',
  });
  let cancelled = false;
  const grow = () => {
    if (!multiline) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  };
  const rect = anchor.getBoundingClientRect();
  const popover = openPopover({
    anchor: () => new DOMRect(rect.left, rect.top - 6, rect.width, 0),
    placement: 'bottom-start',
    offset: 6,
    className: 'db-inline-popover',
    content: input,
    restoreFocus: false,
    onClose: () => {
      if (cancelled) return;
      let next = input.value.trim();
      if (prop.type === 'number') {
        const parsed = parseNumber(next.replace(/%$/, ''));
        next = next === '' || parsed === null ? null : parsed;
      } else if (prop.type === 'url' && next && !/^[a-z][a-z0-9+.-]*:|^\//i.test(next)) {
        next = `https://${next}`;
      }
      if ((next || null) !== (value ?? null)) onChange(next === '' ? null : next);
    },
  });
  popover.el.style.width = `${Math.max(rect.width, 200)}px`;
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelled = true;
      popover.close();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      popover.close();
    } else if (event.key === 'Tab' && onTab) {
      // The value is stored, then the next cell (or the one before) opens.
      event.preventDefault();
      popover.close();
      onTab(event.shiftKey ? -1 : 1);
    }
  });
  grow();
  input.focus();
  input.select?.();
}

/** The stages of a status, in the order they are shown. */
export const STATUS_GROUPS = [
  ['todo', t('To-do')],
  ['in_progress', t('In progress')],
  ['complete', t('Complete')],
];

/**
 * The small editor of one option, as in Notion: its name, Delete, the stage
 * (for a status) and the colours with a swatch each.
 * onChange(changes) is called for every edit; onDelete() removes the option.
 */
export function openOptionEditor(option, anchor, { status = false, onChange, onDelete, placement = 'right-start' }) {
  let current = { ...option };
  const name = h('input', { class: 'input', type: 'text', value: current.name, 'aria-label': t('Option name'), maxLength: 100 });
  const commitName = () => {
    const next = name.value.trim();
    if (next && next !== current.name) {
      current.name = next;
      onChange({ name: next });
    }
  };
  name.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      popover.close();
    }
  });
  const list = h('div', { class: 'db-option-colors' });
  const draw = () => {
    list.replaceChildren(
      ...(status
        ? [
            h('div', { class: 'menu-heading' }, t('Stage')),
            ...STATUS_GROUPS.map(([group, label]) =>
              h(
                'div',
                {
                  class: 'menu-item',
                  role: 'menuitemradio',
                  'aria-checked': String((current.group ?? 'todo') === group),
                  onclick: () => {
                    current.group = group;
                    onChange({ group });
                    draw();
                  },
                },
                h('span', { class: 'menu-label' }, label),
                (current.group ?? 'todo') === group ? icon('check', 15) : null,
              ),
            ),
          ]
        : []),
      h('div', { class: 'menu-heading' }, t('Colors')),
      ...COLORS.map((color) =>
        h(
          'div',
          {
            class: 'menu-item',
            role: 'menuitemradio',
            'aria-checked': String(current.color === color),
            onclick: () => {
              current.color = color;
              onChange({ color });
              draw();
            },
          },
          h('span', { class: 'db-swatch', dataset: { color } }),
          h('span', { class: 'menu-label' }, t(color[0].toUpperCase() + color.slice(1))),
          current.color === color ? icon('check', 15) : null,
        ),
      ),
    );
  };
  draw();
  const remove = h(
    'div',
    {
      class: 'menu-item',
      role: 'menuitem',
      onclick: () => {
        current = null;
        popover.close();
        onDelete();
      },
    },
    icon('trash-2', 16),
    h('span', { class: 'menu-label' }, t('Delete')),
  );
  const popover = openPopover({
    anchor,
    placement,
    offset: 4,
    className: 'menu-popover',
    content: h('div', { class: 'menu db-option-edit' }, h('div', { class: 'db-property-name' }, name), remove, h('div', { class: 'menu-separator' }), list),
    restoreFocus: false,
    onClose: () => {
      if (current) commitName();
    },
  });
  name.focus();
  name.select();
  return popover;
}

/**
 * "Edit property": the options of a select / multi-select / status (add,
 * reorder by dragging, rename, recolour, delete) or the format of a number.
 */
export function openPropertyEditor(prop, anchor, { onProperty, placement = 'right-start' }) {
  let current = { ...prop, options: [...(prop.options ?? [])] };
  const body = h('div', { class: 'menu db-property-edit' });
  const save = () => onProperty({ ...current });
  const status = current.type === 'status';
  let dragged = null;

  const optionRow = (option) => {
    const row = h(
      'div',
      { class: 'menu-item db-option-row', draggable: true, dataset: { option: option.id } },
      h('span', { class: 'db-option-grip', 'aria-hidden': 'true' }, icon('grip', 13)),
      h('span', { class: 'menu-label' }, optionPill(option, { status })),
      icon('chevron-right', 14),
    );
    row.addEventListener('click', () =>
      openOptionEditor(option, row, {
        status,
        onChange: (changes) => {
          current.options = current.options.map((item) => (item.id === option.id ? { ...item, ...changes } : item));
          save();
          draw();
        },
        onDelete: () => {
          current.options = current.options.filter((item) => item.id !== option.id);
          save();
          draw();
        },
      }),
    );
    row.addEventListener('dragstart', (event) => {
      dragged = option.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', option.name);
    });
    row.addEventListener('dragover', (event) => {
      if (!dragged || dragged === option.id) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      row.dataset.drop = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    });
    row.addEventListener('dragleave', () => delete row.dataset.drop);
    row.addEventListener('drop', (event) => {
      event.preventDefault();
      const before = row.dataset.drop === 'before';
      delete row.dataset.drop;
      const moved = current.options.find((item) => item.id === dragged);
      dragged = null;
      if (!moved || moved.id === option.id) return;
      const rest = current.options.filter((item) => item.id !== moved.id);
      // Dropped among the options of another stage, a status changes stage.
      const placed = status ? { ...moved, group: option.group ?? 'todo' } : moved;
      rest.splice(rest.findIndex((item) => item.id === option.id) + (before ? 0 : 1), 0, placed);
      current.options = rest;
      save();
      draw();
    });
    return row;
  };

  const addOption = (group = null) => {
    const input = h('input', { class: 'input', type: 'text', placeholder: t('Type a name and press Enter'), 'aria-label': t('New option'), maxLength: 100 });
    let done = false;
    const finish = () => {
      // Enter redraws the list, which blurs the field: only the first call counts.
      if (done) return;
      done = true;
      const text = input.value.trim();
      if (text) {
        current.options = [...current.options, { id: newId('o'), name: text, color: nextColor(current.options), ...(status ? { group: group ?? 'todo' } : {}) }];
        save();
      }
      draw();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        done = true;
        draw();
      }
    });
    input.addEventListener('blur', finish);
    return input;
  };

  function section(title, options, group = null) {
    const holder = h('div', { class: 'db-property-name', hidden: true });
    const add = h(
      'button',
      {
        class: 'icon-button',
        type: 'button',
        title: t('Add an option'),
        'aria-label': group ? t('Add an option to {title}', { title }) : t('Add an option'),
        onclick: () => {
          const input = addOption(group);
          holder.replaceChildren(input);
          holder.hidden = false;
          input.focus();
        },
      },
      icon('plus', 15),
    );
    return [h('div', { class: 'menu-heading db-options-head' }, h('span', null, title), add), holder, ...options.map(optionRow)];
  }

  function draw() {
    if (current.type === 'number') {
      body.replaceChildren(
        h('div', { class: 'menu-heading' }, t('Show as')),
        ...NUMBER_FORMATS.map(([format, label]) =>
          h(
            'div',
            {
              class: 'menu-item',
              role: 'menuitemradio',
              onclick: () => {
                current.format = format;
                save();
                draw();
              },
            },
            h('span', { class: 'menu-label' }, label),
            (current.format ?? 'number') === format ? icon('check', 15) : null,
          ),
        ),
      );
      return;
    }
    body.replaceChildren(
      ...(status
        ? STATUS_GROUPS.flatMap(([group, label]) =>
            section(label, current.options.filter((option) => (option.group ?? 'todo') === group), group),
          )
        : section(t('Options'), current.options)),
      ...(current.options.length ? [] : [h('div', { class: 'db-option-hint' }, t('No options yet. Add one with +.'))]),
    );
  }
  draw();
  return openPopover({ anchor, placement, offset: 4, className: 'menu-popover', content: body, restoreFocus: false });
}

/**
 * What a rollup shows: through which relation, which property of the other
 * database, and what is done with its values. `properties()` gives the
 * properties of this database as they are now.
 */
export function openRollupEditor(prop, anchor, { properties, onProperty, placement = 'right-start' }) {
  let current = { ...prop };
  const body = h('div', { class: 'db-rollup-edit' });
  const save = (changes) => {
    current = { ...current, ...changes };
    onProperty({ ...current });
    draw();
  };
  const field = (label, name, options, value, onChange) => {
    const select = h(
      'select',
      { class: 'select', 'aria-label': label, dataset: { rollup: name }, disabled: !options.length },
      options.map(([key, text]) => h('option', { value: key, selected: key === value }, text)),
    );
    select.addEventListener('change', () => onChange(select.value));
    return h('label', { class: 'db-rollup-field' }, h('span', null, label), select);
  };
  function draw() {
    const relations = properties().filter((item) => item.type === 'relation');
    const relation = relations.find((item) => item.id === current.relation) ?? null;
    const target = relation ? relatedDatabase(relation) : null;
    const readable = (target?.properties ?? []).filter((item) => item.type !== 'rollup' && item.type !== 'relation');
    replace(
      body,
      h('div', { class: 'menu-heading' }, t('Rollup')),
      field(
        t('Relation'),
        'relation',
        relations.map((item) => [item.id, item.name]),
        current.relation,
        (id) => save({ relation: id, target: 'title' }),
      ),
      field(
        t('Property'),
        'target',
        readable.map((item) => [item.id, item.name]),
        current.target ?? 'title',
        (id) => save({ target: id }),
      ),
      field(
        t('Calculate'),
        'aggregate',
        ROLLUPS,
        current.aggregate ?? 'show',
        (aggregate) => save({ aggregate }),
      ),
      relation && !target
        ? h('div', { class: 'db-option-hint' }, t('The database of this relation is not available to you.'))
        : null,
    );
  }
  draw();
  return openPopover({ anchor, placement, offset: 4, className: 'menu-popover', content: body, restoreFocus: false });
}

function editOptions(prop, value, anchor, { onChange, onProperty }) {
  const multi = prop.type === 'multi_select';
  const status = prop.type === 'status';
  let chosen = multi ? [...(value ?? [])] : value ? [value] : [];
  let options = prop.options ?? [];
  const search = h('input', {
    class: 'db-option-search',
    type: 'text',
    placeholder: t('Search for an option…'),
    'aria-label': t('Search or create an option'),
    autocomplete: 'off',
  });
  const chosenBox = h('div', { class: 'db-option-chosen' });
  const list = h('div', { class: 'db-option-list', role: 'listbox' });
  let active = 0;
  let visible = [];

  const commit = () => onChange(multi ? (chosen.length ? chosen : null) : (chosen[0] ?? null));
  const saveOptions = (next) => {
    options = next;
    onProperty({ ...prop, options });
  };
  const pick = (option) => {
    if (multi) {
      chosen = chosen.includes(option.id) ? chosen.filter((id) => id !== option.id) : [...chosen, option.id];
      search.value = '';
      commit();
      render();
      search.focus();
    } else {
      chosen = [option.id];
      commit();
      popover.close();
    }
  };
  const create = () => {
    const name = search.value.trim();
    if (!name) return;
    const option = { id: newId('o'), name, color: nextColor(options), ...(status ? { group: 'todo' } : {}) };
    saveOptions([...options, option]);
    pick(option);
  };
  const editOption = (option, button) =>
    openOptionEditor(option, button, {
      status,
      onChange: (changes) => {
        saveOptions(options.map((item) => (item.id === option.id ? { ...item, ...changes } : item)));
        render();
      },
      onDelete: () => {
        saveOptions(options.filter((item) => item.id !== option.id));
        if (chosen.includes(option.id)) {
          chosen = chosen.filter((id) => id !== option.id);
          commit();
        }
        render();
      },
    });

  function render() {
    chosenBox.replaceChildren(
      ...chosen
        .map((id) => options.find((option) => option.id === id))
        .filter(Boolean)
        .map((option) =>
          optionPill(option, {
            status,
            onRemove: () => {
              chosen = chosen.filter((id) => id !== option.id);
              commit();
              render();
            },
          }),
        ),
      search,
    );
    const query = search.value.trim().toLowerCase();
    const matching = options.filter((option) => !query || option.name.toLowerCase().includes(query));
    // A status lists its options stage by stage.
    visible = status
      ? STATUS_GROUPS.flatMap(([group]) => matching.filter((option) => (option.group ?? 'todo') === group))
      : matching;
    const exact = options.some((option) => option.name.toLowerCase() === query);
    const row = (option) => {
      const index = visible.indexOf(option);
      const more = h(
        'button',
        {
          class: 'db-option-more',
          type: 'button',
          'aria-label': t('Edit {name}', { name: option.name }),
          onclick: (event) => {
            event.stopPropagation();
            editOption(option, more);
          },
        },
        icon('more', 14),
      );
      return h(
        'div',
        {
          class: `db-option${index === active ? ' is-active' : ''}`,
          role: 'option',
          'aria-selected': chosen.includes(option.id) ? 'true' : 'false',
          onclick: () => pick(option),
        },
        optionPill(option, { status }),
        chosen.includes(option.id) ? icon('check', 14) : null,
        more,
      );
    };
    const rows = status
      ? STATUS_GROUPS.flatMap(([group, label]) => {
          const inGroup = visible.filter((option) => (option.group ?? 'todo') === group);
          return inGroup.length ? [h('div', { class: 'db-option-group' }, label), ...inGroup.map(row)] : [];
        })
      : visible.map(row);
    if (query && !exact) {
      rows.push(
        h(
          'div',
          {
            class: `db-option db-option-create${active >= visible.length ? ' is-active' : ''}`,
            role: 'option',
            onclick: create,
          },
          t('Create '),
          optionPill({ name: search.value.trim(), color: nextColor(options) }, { status }),
        ),
      );
    }
    list.replaceChildren(
      ...(status ? [] : [h('div', { class: 'db-option-hint' }, options.length ? t('Select an option or create one') : t('Type a name to create an option'))]),
      ...rows,
      h('div', { class: 'menu-separator' }),
      h(
        'div',
        {
          class: 'menu-item db-option-settings',
          role: 'menuitem',
          onclick: (event) =>
            openPropertyEditor({ ...prop, options }, event.currentTarget, {
              onProperty: (next) => {
                options = next.options ?? [];
                chosen = chosen.filter((id) => options.some((option) => option.id === id));
                onProperty(next);
                render();
              },
            }),
        },
        icon('sliders', 15),
        h('span', { class: 'menu-label' }, t('Edit property')),
      ),
    );
  }

  search.addEventListener('input', () => {
    active = 0;
    render();
    search.focus();
  });
  search.addEventListener('keydown', (event) => {
    const query = search.value.trim();
    const count = visible.length + (query && !options.some((o) => o.name.toLowerCase() === query.toLowerCase()) ? 1 : 0);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (count) active = (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      render();
      search.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (visible[active]) pick(visible[active]);
      else if (query) create();
    } else if (event.key === 'Backspace' && !search.value && chosen.length) {
      chosen = chosen.slice(0, -1);
      commit();
      render();
      search.focus();
    }
  });

  const popover = openPopover({
    anchor,
    placement: 'bottom-start',
    offset: 2,
    className: 'db-option-popover',
    content: h('div', { class: 'db-option-editor' }, chosenBox, list),
    restoreFocus: false,
  });
  render();
  search.focus();
}

function editDate(prop, value, anchor, onChange) {
  let current = value ? { ...value } : null;
  let withTime = Boolean(current?.start && current.start.length > 10);
  let withEnd = Boolean(current?.end);
  let active = 'start';
  const day = (moment) => (moment ? moment.slice(0, 10) : null);
  const clock = (moment) => (moment && moment.length > 10 ? moment.slice(11, 16) : null);
  const later = (time) => {
    const [hours, minutes] = time.split(':').map(Number);
    return hours >= 23 ? '23:59' : parseTime(`${hours + 1}:${String(minutes).padStart(2, '0')}`);
  };

  const apply = () => {
    let next = null;
    if (startDate.value) {
      const start = withTime ? `${startDate.value}T${startTime.value ?? '09:00'}` : startDate.value;
      next = { start };
      if (withEnd && endDate.value) {
        const end = withTime ? `${endDate.value}T${endTime.value ?? later(start.slice(11))}` : endDate.value;
        if (end > start) next.end = end;
      }
    }
    picker.select(next ? [day(next.start), day(next.end) ?? day(next.start)] : null);
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      current = next;
      onChange(next);
    }
  };

  const startDate = dateInput({ value: day(current?.start), label: t('Start date'), onChange: apply, onFocus: () => (active = 'start') });
  const endDate = dateInput({ value: day(current?.end), label: t('End date'), onChange: apply, onFocus: () => (active = 'end') });
  const startTime = timeInput({ value: clock(current?.start), label: t('Start time'), onChange: apply });
  const endTime = timeInput({ value: clock(current?.end), label: t('End time'), onChange: apply });
  const endRow = h('div', { class: 'db-date-fields' }, endDate.el, endTime.el);
  const picker = createMonthPicker({
    selected: current ? [day(current.start), day(current.end) ?? day(current.start)] : null,
    onPick: (picked) => {
      if (active === 'end' && withEnd && startDate.value && picked >= startDate.value) {
        endDate.set(picked);
      } else {
        // Moving the start keeps the length of a range.
        if (withEnd && endDate.value && startDate.value) {
          const length = Math.round((Date.parse(endDate.value) - Date.parse(startDate.value)) / 86_400_000);
          endDate.set(addDays(picked, Math.max(length, 0)));
        }
        startDate.set(picked);
        if (withEnd) active = 'end';
      }
      apply();
    },
  });
  const hasEnd = h('input', { type: 'checkbox', checked: withEnd });
  const hasTime = h('input', { type: 'checkbox', checked: withTime });
  const layout = () => {
    endRow.hidden = !withEnd;
    startTime.el.hidden = !withTime;
    endTime.el.hidden = !withTime;
  };
  hasEnd.addEventListener('change', () => {
    withEnd = hasEnd.checked;
    if (withEnd && !endDate.value && startDate.value) {
      endDate.set(withTime ? startDate.value : addDays(startDate.value, 1));
      if (withTime) endTime.set(later(startTime.value ?? '09:00'));
    }
    active = withEnd ? 'end' : 'start';
    layout();
    apply();
  });
  hasTime.addEventListener('change', () => {
    withTime = hasTime.checked;
    if (withTime && !startTime.value) {
      startTime.set('09:00');
      if (withEnd) endTime.set('10:00');
    }
    layout();
    apply();
  });
  layout();
  const popover = openPopover({
    anchor,
    placement: 'bottom-start',
    offset: 2,
    className: 'db-date-popover',
    restoreFocus: false,
    content: h(
      'div',
      { class: 'db-date-editor' },
      h('div', { class: 'db-date-fields' }, startDate.el, startTime.el),
      endRow,
      picker.el,
      h('label', { class: 'checkbox' }, hasEnd, t('End date')),
      h('label', { class: 'checkbox' }, hasTime, t('Include time')),
      h(
        'div',
        { class: 'due-shortcuts' },
        h(
          'button',
          {
            class: 'button button-small',
            type: 'button',
            onclick: () => {
              startDate.set(null);
              endDate.set(null);
              apply();
              popover.close();
            },
          },
          t('Clear'),
        ),
      ),
    ),
  });
  startDate.el.focus();
}

function editPeople(prop, value, anchor, onChange) {
  let chosen = [...(value ?? [])];
  const list = h('div', { class: 'db-option-list' });
  const render = () => {
    list.replaceChildren(
      h('div', { class: 'db-option-hint' }, t('Select one or more people')),
      ...[...store.users].map(([id]) =>
        h(
          'div',
          {
            class: 'db-option',
            role: 'option',
            'aria-selected': chosen.includes(id) ? 'true' : 'false',
            onclick: () => {
              chosen = chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id];
              onChange(chosen.length ? chosen : null);
              render();
            },
          },
          personChip(id),
          chosen.includes(id) ? icon('check', 14) : null,
        ),
      ),
    );
  };
  render();
  openPopover({
    anchor,
    placement: 'bottom-start',
    offset: 2,
    className: 'db-option-popover',
    content: h('div', { class: 'db-option-editor' }, list),
    restoreFocus: false,
  });
}

/** Choose the rows of the other database a relation links to. */
function editRelation(prop, value, anchor, onChange) {
  let chosen = [...(value ?? [])];
  const related = links.get(prop) ?? {};
  let rows = null;
  let failed = false;
  const search = h('input', {
    class: 'db-option-search',
    type: 'text',
    placeholder: t('Search for a page…'),
    'aria-label': t('Search for a page to link'),
    autocomplete: 'off',
  });
  const list = h('div', { class: 'db-option-list', role: 'listbox' });
  const toggle = (row) => {
    chosen = chosen.includes(row.id) ? chosen.filter((id) => id !== row.id) : [...chosen, row.id];
    // Known here from now on, so the cell can show it at once.
    if (related[prop.database_id]) {
      related[prop.database_id].rows[row.id] = { title: row.title, icon: row.icon, props: row.props };
    }
    onChange(chosen.length ? chosen : null);
    render();
    search.focus();
  };
  function render() {
    if (failed) {
      replace(list, h('div', { class: 'db-option-hint' }, t('The database of this relation is not available to you.')));
      return;
    }
    if (!rows) {
      replace(list, h('div', { class: 'db-option-hint' }, t('Loading…')));
      return;
    }
    const query = search.value.trim().toLowerCase();
    const matching = rows.filter((row) => !query || (row.title || '').toLowerCase().includes(query));
    // What is linked already comes first.
    const ordered = [
      ...matching.filter((row) => chosen.includes(row.id)),
      ...matching.filter((row) => !chosen.includes(row.id)),
    ].slice(0, 200);
    replace(
      list,
      h(
        'div',
        { class: 'db-option-hint' },
        t('Link pages of “{name}”', { name: related[prop.database_id]?.title || t('Untitled') }),
      ),
      ordered.map((row) =>
        h(
          'div',
          {
            class: 'db-option',
            role: 'option',
            'aria-selected': chosen.includes(row.id) ? 'true' : 'false',
            dataset: { row: row.id },
            onclick: () => toggle(row),
          },
          relationChip(row.id, row),
          chosen.includes(row.id) ? icon('check', 14) : null,
          h(
            'button',
            {
              class: 'db-option-more',
              type: 'button',
              title: t('Open'),
              'aria-label': t('Open {name}', { name: row.title || t('Untitled') }),
              onclick: (event) => {
                event.stopPropagation();
                popover.close();
                navigate(pagePath(row.id));
              },
            },
            icon('external', 13),
          ),
        ),
      ),
      ordered.length ? null : h('div', { class: 'db-option-hint' }, t('No pages found')),
    );
  }
  search.addEventListener('input', render);
  const popover = openPopover({
    anchor,
    placement: 'bottom-start',
    offset: 2,
    className: 'db-option-popover',
    content: h('div', { class: 'db-option-editor' }, h('div', { class: 'db-option-chosen' }, search), list),
    restoreFocus: false,
  });
  render();
  search.focus();
  if (!prop.database_id) {
    failed = true;
    render();
    return;
  }
  api.get(`/api/databases/${prop.database_id}`).then(
    (data) => {
      related[prop.database_id] ??= { title: data.title, icon: data.icon, properties: data.properties, rows: {} };
      rows = data.rows;
      render();
      popover.reposition();
    },
    () => {
      failed = true;
      render();
    },
  );
}

/**
 * Open the editor that fits the property.
 * onChange(value) stores the value; onProperty(prop) stores a changed
 * property (new or edited options).
 */
export function editValue(prop, value, anchor, { onChange, onProperty, onTab = null }) {
  switch (prop.type) {
    case 'formula':
    case 'rollup':
      // Calculated: there is nothing to type into the cell.
      break;
    case 'relation':
      editRelation(prop, value, anchor, onChange);
      break;
    case 'checkbox':
      onChange(value === true ? null : true);
      break;
    case 'select':
    case 'status':
    case 'multi_select':
      editOptions(prop, value, anchor, { onChange, onProperty });
      break;
    case 'date':
      editDate(prop, value, anchor, onChange);
      break;
    case 'person':
      editPeople(prop, value, anchor, onChange);
      break;
    default:
      editInline(prop, value, anchor, onChange, onTab);
  }
}

// -- sorting, filtering, summing up ------------------------------------------------

function sortKey(prop, value) {
  if (isEmpty(value)) return null;
  switch (prop.type) {
    case 'formula':
      if (typeof value === 'number') return value;
      if (typeof value === 'boolean') return value ? 1 : 0;
      return isDate(value) ? value.start : toText(value).toLowerCase();
    case 'rollup':
      return typeof value === 'number' ? value : textOf(prop, value).toLowerCase();
    case 'relation':
      return textOf(prop, value).toLowerCase() || null;
    case 'number':
      return Number(value);
    case 'select':
    case 'status': {
      const index = prop.options?.findIndex((option) => option.id === value) ?? -1;
      return index < 0 ? null : index;
    }
    case 'multi_select':
      return value.map((id) => prop.options?.find((option) => option.id === id)?.name ?? '').join(', ').toLowerCase();
    case 'date':
      return value.start;
    case 'person':
      return value.map((id) => userName(id) ?? '').join(', ').toLowerCase();
    case 'checkbox':
      return value === true ? 1 : 0;
    default:
      return String(value).toLowerCase();
  }
}

export function compareRows(a, b, prop, direction) {
  const left = sortKey(prop, valueOf(a, prop));
  const right = sortKey(prop, valueOf(b, prop));
  if (left === right) return 0;
  // Empty values go last, whichever way the sort runs.
  if (left === null) return 1;
  if (right === null) return -1;
  const order =
    typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
  return direction === 'desc' ? -order : order;
}

/** Text of a value, for search and "contains" filters. */
export function textOf(prop, value) {
  if (isEmpty(value)) return '';
  switch (prop.type) {
    case 'formula':
      return toText(value);
    case 'rollup':
      return value instanceof RollupList
        ? value.values.map((item) => textOf(value.prop, item)).join(', ')
        : String(value);
    case 'relation': {
      const rows = relatedDatabase(prop)?.rows ?? {};
      return value.filter((id) => rows[id]).map((id) => rows[id].title || '').join(', ');
    }
    case 'select':
    case 'status':
      return prop.options?.find((option) => option.id === value)?.name ?? '';
    case 'multi_select':
      return value.map((id) => prop.options?.find((option) => option.id === id)?.name ?? '').join(' ');
    case 'person':
      return value.map((id) => userName(id) ?? '').join(' ');
    case 'date':
      return [value.start, value.end].filter(Boolean).join(' ');
    case 'checkbox':
      return '';
    default:
      return String(value);
  }
}

/** Filter operators that make sense for a property type: [op, label, needsValue]. */
export function filterOps(prop) {
  switch (prop.type) {
    case 'formula':
    case 'rollup':
      return [
        ['is', '=', true],
        ['is_not', '≠', true],
        ['gt', '>', true],
        ['lt', '<', true],
        ['contains', t('Contains'), true],
        ['empty', t('Is empty'), false],
        ['not_empty', t('Is not empty'), false],
      ];
    case 'checkbox':
      return [
        ['checked', t('Is checked'), false],
        ['unchecked', t('Is not checked'), false],
      ];
    case 'number':
      return [
        ['is', '=', true],
        ['is_not', '≠', true],
        ['gt', '>', true],
        ['lt', '<', true],
        ['empty', t('Is empty'), false],
        ['not_empty', t('Is not empty'), false],
      ];
    case 'date':
      return [
        ['is', t('Is'), true],
        ['before', t('Is before'), true],
        ['after', t('Is after'), true],
        ['empty', t('Is empty'), false],
        ['not_empty', t('Is not empty'), false],
      ];
    case 'select':
    case 'status':
    case 'multi_select':
    case 'person':
      return [
        ['is', prop.type === 'multi_select' || prop.type === 'person' ? t('Contains') : t('Is'), true],
        ['is_not', prop.type === 'multi_select' || prop.type === 'person' ? t('Does not contain') : t('Is not'), true],
        ['empty', t('Is empty'), false],
        ['not_empty', t('Is not empty'), false],
      ];
    default:
      return [
        ['contains', t('Contains'), true],
        ['not_contains', t('Does not contain'), true],
        ['is', t('Is'), true],
        ['empty', t('Is empty'), false],
        ['not_empty', t('Is not empty'), false],
      ];
  }
}

export function matchesFilter(row, prop, rule) {
  const value = valueOf(row, prop);
  const wanted = rule.value;
  switch (rule.op) {
    case 'empty':
      return isEmpty(value);
    case 'not_empty':
      return !isEmpty(value);
    case 'checked':
      return value === true;
    case 'unchecked':
      return value !== true;
    default:
  }
  // A rule without a value does not filter yet (it is still being set up).
  if (isEmpty(wanted)) return true;
  const list = Array.isArray(value) ? value.map(String) : isEmpty(value) ? [] : [String(value)];
  switch (prop.type) {
    case 'formula':
    case 'rollup': {
      if (isEmpty(value)) return rule.op === 'is_not';
      const target = typeof wanted === 'number' ? wanted : (parseNumber(wanted) ?? NaN);
      if (typeof value === 'number' && Number.isFinite(target)) {
        if (rule.op === 'gt') return value > target;
        if (rule.op === 'lt') return value < target;
        if (rule.op === 'is') return value === target;
        if (rule.op === 'is_not') return value !== target;
      }
      const text = (prop.type === 'rollup' ? textOf(prop, value) : toText(value)).toLowerCase();
      const needle = String(wanted).toLowerCase();
      if (rule.op === 'gt') return text > needle;
      if (rule.op === 'lt') return text < needle;
      if (rule.op === 'is') return text === needle;
      if (rule.op === 'is_not') return text !== needle;
      return text.includes(needle);
    }
    case 'select':
    case 'status':
    case 'multi_select':
    case 'person': {
      const has = list.includes(String(wanted));
      return rule.op === 'is_not' ? !has : has;
    }
    case 'number': {
      if (isEmpty(value)) return false;
      const number = Number(value);
      const target = Number(wanted);
      if (rule.op === 'gt') return number > target;
      if (rule.op === 'lt') return number < target;
      return rule.op === 'is_not' ? number !== target : number === target;
    }
    case 'date': {
      if (isEmpty(value)) return false;
      const day = value.start.slice(0, 10);
      if (rule.op === 'before') return day < wanted;
      if (rule.op === 'after') return day > wanted;
      return day === wanted;
    }
    default: {
      const text = textOf(prop, value).toLowerCase();
      const needle = String(wanted).toLowerCase();
      if (rule.op === 'is') return text === needle;
      return rule.op === 'not_contains' ? !text.includes(needle) : text.includes(needle);
    }
  }
}

export const CALCULATIONS = [
  ['count', t('Count all')],
  ['values', t('Count values')],
  ['empty', t('Count empty')],
  ['sum', t('Sum')],
  ['average', t('Average')],
  ['min', t('Min')],
  ['max', t('Max')],
];

export function calculate(name, rows, prop) {
  const values = rows.map((row) => valueOf(row, prop));
  const filled = values.filter((value) => !isEmpty(value));
  if (name === 'count') return rows.length;
  if (name === 'values') return filled.length;
  if (name === 'empty') return rows.length - filled.length;
  const numbers = filled.filter((value) => typeof value !== 'object').map(Number).filter((value) => Number.isFinite(value));
  if (!numbers.length) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  if (name === 'sum') return formatNumber(Math.round(sum * 1e6) / 1e6);
  if (name === 'average') return formatNumber(Math.round((sum / numbers.length) * 100) / 100);
  if (name === 'min') return formatNumber(Math.min(...numbers));
  if (name === 'max') return formatNumber(Math.max(...numbers));
  return null;
}
