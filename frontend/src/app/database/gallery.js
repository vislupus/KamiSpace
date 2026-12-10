// Gallery view of a database: one card per row, with the cover of its page.
import { h } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';
import { icon } from '../../lib/icons.js';
import { editValue, renderValue, valueOf } from './values.js';

/** The values of a row the way a card lists them (shared with the feed). */
export function cardFields(row, properties) {
  return properties.map((prop) => {
    const value = valueOf(row, prop);
    const shown = renderValue(prop, value);
    // An unticked checkbox says nothing on a card.
    if (!shown || (prop.type === 'checkbox' && value !== true)) return null;
    // A bare number or tick does not say what it is: it gets its name.
    const named = typeof value === 'number' || typeof value === 'boolean';
    return h(
      'div',
      { class: `db-card-prop${named ? ' is-named' : ''}`, title: prop.name, dataset: { prop: prop.id } },
      named ? h('span', { class: 'db-card-prop-name' }, prop.name) : null,
      shown,
    );
  });
}

/** What every card of a row answers to: click, middle click, Enter, right click. */
export function bindRow(ctx, row, element) {
  element.addEventListener('click', (event) => ctx.openRow(row, event));
  element.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    ctx.rowMenu(row, element, { at: { x: event.clientX, y: event.clientY } });
  });
  element.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    ctx.openRow(row, event);
  });
  element.addEventListener('mousedown', (event) => {
    if (event.button === 1) event.preventDefault();
  });
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === element) ctx.openRow(row);
  });
}

export function renderGallery(ctx) {
  const { view, rows, canEdit } = ctx;
  const properties = ctx.properties.filter((prop) => prop.type !== 'title');
  const withCover = (view.preview ?? 'cover') === 'cover';
  const grid = h('div', { class: `db-gallery is-${view.size ?? 'medium'}` });

  for (const row of rows) {
    const editable = canEdit && row.can_edit;
    const tint = ctx.tint(row).row;
    const card = h(
      'div',
      {
        class: `db-gallery-card${ctx.peekedId === row.id ? ' is-peeked' : ''}`,
        tabIndex: 0,
        role: 'link',
        dataset: { row: row.id, ...(row.color ? { color: row.color } : {}), ...(tint ? { tint } : {}) },
      },
      withCover
        ? h(
            'div',
            { class: `db-gallery-cover${row.cover ? '' : ' is-empty'}` },
            row.cover
              ? h('img', { src: `/api/files/${row.cover}`, alt: '', loading: 'lazy', draggable: false })
              : row.icon
                ? h('span', { class: 'db-gallery-icon', 'aria-hidden': 'true' }, row.icon)
                : null,
          )
        : null,
      h(
        'div',
        { class: 'db-gallery-body' },
        h(
          'div',
          { class: `db-card-title${row.title ? '' : ' db-untitled'}` },
          row.icon ? `${row.icon} ` : '',
          row.title || t('Untitled'),
        ),
        cardFields(row, properties),
      ),
    );
    if (editable) {
      const rename = () =>
        editValue({ id: 'title', name: t('Name'), type: 'title' }, row.title, card.querySelector('.db-card-title'), {
          onChange: (next) => ctx.updateRow(row, { title: next ?? '' }),
          onProperty: () => {},
        });
      card.append(
        h(
          'div',
          { class: 'db-card-tools' },
          h(
            'button',
            {
              class: 'db-card-tool',
              type: 'button',
              title: t('Rename'),
              'aria-label': t('Rename'),
              onclick: (event) => {
                event.stopPropagation();
                rename();
              },
            },
            icon('pencil', 13),
          ),
          h(
            'button',
            {
              class: 'db-card-tool',
              type: 'button',
              title: t('More'),
              'aria-label': t('Card options'),
              onclick: (event) => {
                event.stopPropagation();
                ctx.rowMenu(row, event.currentTarget);
              },
            },
            icon('more', 13),
          ),
        ),
      );
      if (ctx.editTitleOf === row.id) setTimeout(() => card.isConnected && rename(), 0);
    }
    bindRow(ctx, row, card);
    grid.append(card);
  }

  if (canEdit) {
    grid.append(
      h('button', { class: 'db-gallery-new', type: 'button', onclick: () => ctx.addRow() }, icon('plus', 14), t('New page')),
    );
  }
  return h(
    'div',
    { class: 'db-scroll' },
    grid,
    !rows.length && ctx.db.rows.length
      ? h('div', { class: 'db-empty' }, t('No rows match the filters or the search.'))
      : null,
  );
}
