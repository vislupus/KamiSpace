// Feed view of a database: the pages one under another like posts, each with
// who wrote it, the beginning of its text and its discussion.
import { h, replace } from '../../lib/dom.js';
import { plural, t } from '../../lib/i18n.js';
import { icon } from '../../lib/icons.js';
import { formatDate, initials, timeAgo } from '../../lib/util.js';
import { mountComments } from '../comments.js';
import { pagePath } from '../router.js';
import { userName } from '../store.js';
import { cardFields } from './gallery.js';

function commentsLabel(count) {
  return count ? plural(count, '{count} comment', '{count} comments') : t('Comment');
}

/** @returns {{ el: HTMLElement, destroy(): void }} */
export function renderFeed(ctx) {
  const { canEdit } = ctx;
  const properties = ctx.properties.filter((prop) => prop.type !== 'title');
  // A feed reads from the newest page down, unless the view sorts its own way.
  const rows = ctx.sorted
    ? ctx.rows
    : [...ctx.rows].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
  const open = new Set();
  const excerpts = new Map();
  const feed = h('div', { class: 'db-feed' });

  for (const row of rows) {
    const author = userName(row.created_by) ?? t('Former member');
    const tint = ctx.tint(row).row;
    const excerpt = h('p', { class: 'db-post-excerpt', hidden: true });
    excerpts.set(String(row.id), excerpt);
    const discussion = h('div', { class: 'db-post-discussion page-comments', hidden: true });
    const count = h('span', null, commentsLabel(row.comments));
    let comments = null;
    const toggle = h(
      'button',
      {
        class: 'db-post-action',
        type: 'button',
        'aria-expanded': 'false',
        dataset: { comments: row.id },
        onclick: () => {
          if (comments) {
            comments.destroy();
            open.delete(comments);
            comments = null;
            discussion.hidden = true;
            replace(discussion);
            toggle.setAttribute('aria-expanded', 'false');
            return;
          }
          comments = mountComments({
            pageId: row.id,
            slot: discussion,
            feed: true,
            onCount: (number) => {
              row.comments = number;
              count.textContent = commentsLabel(number);
            },
          });
          open.add(comments);
          toggle.setAttribute('aria-expanded', 'true');
        },
      },
      icon('comment', 15),
      count,
    );
    const fields = cardFields(row, properties).filter(Boolean);
    const title = h(
      'a',
      {
        class: `db-post-title${row.title ? '' : ' db-untitled'}`,
        href: pagePath(row.id),
        onclick: (event) => {
          // Ctrl+click and the middle button are left to the browser: a new tab.
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          ctx.openRow(row, event);
        },
      },
      row.icon ? h('span', { class: 'db-post-icon', 'aria-hidden': 'true' }, row.icon) : null,
      row.title || t('Untitled'),
    );
    const post = h(
      'article',
      {
        class: `db-post${ctx.peekedId === row.id ? ' is-peeked' : ''}`,
        dataset: { row: row.id, ...(row.color ? { color: row.color } : {}), ...(tint ? { tint } : {}) },
      },
      h(
        'header',
        { class: 'db-post-head' },
        h('span', { class: 'db-avatar', 'aria-hidden': 'true' }, initials(author)),
        h('span', { class: 'db-post-author' }, author),
        h('time', { class: 'db-post-time', title: formatDate(row.created_at, true) }, timeAgo(row.created_at)),
        h(
          'button',
          {
            class: 'icon-button db-post-more',
            type: 'button',
            title: t('More'),
            'aria-label': t('Page options'),
            onclick: (event) => ctx.rowMenu(row, event.currentTarget),
          },
          icon('more', 15),
        ),
      ),
      title,
      fields.length ? h('div', { class: 'db-post-props' }, fields) : null,
      excerpt,
      h('footer', { class: 'db-post-foot' }, toggle),
      discussion,
    );
    post.addEventListener('contextmenu', (event) => {
      if (event.target.closest('a[href], input, textarea, .db-post-discussion')) return;
      event.preventDefault();
      ctx.rowMenu(row, post, { at: { x: event.clientX, y: event.clientY } });
    });
    feed.append(post);
    // A page that was just added is opened, to be written in.
    if (ctx.editTitleOf === row.id) setTimeout(() => post.isConnected && ctx.openRow(row), 0);
  }

  if (!rows.length) {
    feed.append(
      h(
        'div',
        { class: 'db-empty' },
        ctx.db.rows.length
          ? t('No rows match the filters or the search.')
          : canEdit
            ? t('Nothing here yet. Add the first page with “New”.')
            : t('Nothing here yet.'),
      ),
    );
  }

  ctx.excerpts().then((texts) => {
    for (const [id, element] of excerpts) {
      if (!texts[id] || !element.isConnected) continue;
      element.textContent = texts[id];
      element.hidden = false;
    }
  });

  return {
    el: h('div', { class: 'db-scroll' }, feed),
    destroy() {
      for (const comments of open) comments.destroy();
      open.clear();
    },
  };
}
