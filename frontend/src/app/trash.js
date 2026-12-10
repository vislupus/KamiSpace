// Recycle bin: restore or permanently delete pages.
import { api } from '../lib/api.js';
import { h, replace } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { confirmDialog } from '../lib/modal.js';
import { toast, toastError } from '../lib/toast.js';
import { timeAgo } from '../lib/util.js';
import { purgePage, restorePage } from './actions.js';
import { pagePath } from './router.js';
import { on } from './store.js';
import { plural, t } from '../lib/i18n.js';

export function mountTrash({ container, topbar }) {
  document.title = 'Recycle bin · KamiSpace';
  replace(topbar, h('nav', { class: 'breadcrumbs' }, h('span', { class: 'crumb' }, t('Recycle bin'))));
  const list = h('div');
  const emptyButton = h(
    'button',
    { class: 'button button-small', type: 'button', hidden: true },
    t('Empty recycle bin'),
  );
  let destroyed = false;

  replace(
    container,
    h(
      'div',
      { class: 'listing' },
      h('div', { class: 'listing-head' }, h('h1', null, t('Recycle bin')), emptyButton),
      h(
        'p',
        { class: 'settings-desc' },
        t('Deleted pages stay here, with their sub-pages and files, until you delete them permanently.'),
      ),
      list,
    ),
  );

  async function load() {
    let items;
    try {
      items = await api.get('/api/trash');
    } catch (error) {
      toastError(error);
      return;
    }
    if (destroyed) return;
    emptyButton.hidden = !items.some((item) => item.can_purge);
    if (!items.length) {
      replace(
        list,
        h(
          'div',
          { class: 'empty' },
          icon('trash-2', 28),
          h('div', { class: 'empty-title' }, t('The recycle bin is empty')),
          h('div', null, t('Pages you delete will show up here.')),
        ),
      );
      return;
    }
    replace(
      list,
      items.map((item) =>
        h(
          'div',
          { class: 'list-row' },
          h('span', { class: 'tree-icon' }, item.icon || icon('file-text', 16)),
          h(
            'a',
            { class: 'list-main', href: pagePath(item.id), dataset: { link: '' } },
            h('div', { class: 'list-title' }, item.title || t('Untitled')),
            h(
              'div',
              { class: 'list-sub' },
              [
                t('Deleted {when}', { when: timeAgo(item.deleted_at) }),
                item.deleted_by_name ? `by ${item.deleted_by_name}` : null,
                item.workspace_name && item.workspace_name !== 'Personal' ? item.workspace_name : null,
                item.nested_count
                  ? `${item.nested_count} sub-page${item.nested_count === 1 ? '' : 's'}`
                  : null,
              ]
                .filter(Boolean)
                .join(' · '),
            ),
          ),
          h(
            'div',
            { class: 'row-actions' },
            h(
              'button',
              { class: 'button button-small', type: 'button', onclick: () => restorePage(item.id) },
              icon('restore', 14),
              t('Restore'),
            ),
            item.can_purge
              ? h(
                  'button',
                  {
                    class: 'icon-button',
                    type: 'button',
                    title: t('Delete permanently'),
                    'aria-label': t('Delete {name} permanently', { name: item.title || t('Untitled') }),
                    onclick: () => purgePage(item.id, item.title),
                  },
                  icon('trash-2', 15),
                )
              : null,
          ),
        ),
      ),
    );
  }

  emptyButton.addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: t('Empty the recycle bin?'),
      message: t('Every page in the recycle bin that you own will be deleted permanently, including versions and files. This cannot be undone.'),
      confirmLabel: t('Delete everything'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const result = await api.delete('/api/trash');
      toast(plural(result.purged, '{count} page deleted permanently', '{count} pages deleted permanently'));
      load();
    } catch (error) {
      toastError(error);
    }
  });

  const unsubscribe = on('trash-changed', load);
  load();
  return {
    flush: async () => {},
    destroy() {
      destroyed = true;
      unsubscribe();
    },
  };
}
