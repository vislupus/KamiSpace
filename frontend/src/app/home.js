// Home: recent pages and quick ways to start writing.
import { h, kbd, replace } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { createPage } from './actions.js';
import { importMarkdown } from './import.js';
import { pagePath } from './router.js';
import { ancestorsOf, getPage, on, pageTitle, personalWorkspace, store } from './store.js';
import { t } from '../lib/i18n.js';

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5) return t('Good night');
  if (hour < 12) return t('Good morning');
  if (hour < 18) return t('Good afternoon');
  return t('Good evening');
}

function card(page) {
  const path = ancestorsOf(page.id).map(pageTitle).join(' / ');
  return h(
    'a',
    { class: 'page-card', href: pagePath(page.id), dataset: { link: '' } },
    h('span', { class: 'page-card-icon' }, page.icon || icon('file-text', 20)),
    h('span', { class: 'page-card-title' }, pageTitle(page)),
    path ? h('span', { class: 'page-card-sub' }, path) : null,
  );
}

export function mountHome({ container, topbar, shell }) {
  document.title = 'KamiSpace';
  replace(topbar, h('nav', { class: 'breadcrumbs' }, h('span', { class: 'crumb' }, t('Home'))));

  function render() {
    const recents = store.recents.map(getPage).filter(Boolean).slice(0, 8);
    const favorites = store.favorites.map(getPage).filter(Boolean);
    replace(
      container,
      h(
        'div',
        { class: 'home' },
        h('h1', { class: 'home-title' }, `${greeting()}, ${store.user.username}`),
        h('p', { class: 'home-sub' }, t('Pick up where you left off, or start something new.')),
        h(
          'div',
          { class: 'home-actions' },
          h(
            'button',
            {
              class: 'button button-primary',
              type: 'button',
              onclick: () => createPage({ workspaceId: personalWorkspace()?.id }),
            },
            icon('plus', 15),
            t('New page'),
          ),
          h(
            'button',
            {
              class: 'button',
              type: 'button',
              onclick: () => importMarkdown({ workspaceId: personalWorkspace()?.id }),
            },
            icon('file-up', 15),
            t('Import Markdown'),
          ),
          h(
            'button',
            { class: 'button', type: 'button', onclick: shell.openSearch },
            icon('search', 15),
            t('Search'),
            h('span', { class: 'kbd' }, kbd('Mod+K')),
          ),
        ),
        favorites.length
          ? [
              h('h2', { class: 'section-title' }, t('Favorites')),
              h('div', { class: 'card-grid', style: 'margin-bottom: 26px' }, favorites.map(card)),
            ]
          : null,
        h('h2', { class: 'section-title' }, t('Recently opened')),
        recents.length
          ? h('div', { class: 'card-grid' }, recents.map(card))
          : h(
              'div',
              { class: 'empty' },
              icon('note', 28),
              h('div', { class: 'empty-title' }, t('Your workspace is empty')),
              h('div', null, t('Create your first page to start writing.')),
            ),
      ),
    );
  }

  render();
  const unsubscribe = on('tree', render);
  return { flush: async () => {}, destroy: unsubscribe };
}
