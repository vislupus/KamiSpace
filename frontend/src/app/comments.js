// Comments on a page: the discussion under its title, comments on passages
// of its text, and the list of all discussions behind the button in the top
// bar. Also used inside the feed of a database, for one row at a time.
import { api } from '../lib/api.js';
import { flash, h, replace } from '../lib/dom.js';
import { t } from '../lib/i18n.js';
import { icon } from '../lib/icons.js';
import { openMenu } from '../lib/menu.js';
import { openPopover } from '../lib/popover.js';
import { toast, toastError } from '../lib/toast.js';
import { initials, timeAgo } from '../lib/util.js';

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `c${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** A field for writing a comment: Enter sends, Shift+Enter starts a new line. */
export function composer({ placeholder, value = '', onSubmit, onCancel = null, focus = false }) {
  const input = h('textarea', {
    class: 'comment-input',
    rows: 1,
    placeholder,
    'aria-label': placeholder,
    value,
  });
  const send = h(
    'button',
    { class: 'comment-send', type: 'submit', title: t('Send'), 'aria-label': t('Send'), disabled: !value.trim() },
    icon('send', 18),
  );
  const grow = () => {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    send.disabled = !input.value.trim();
  };
  let busy = false;
  const submit = async () => {
    const body = input.value.trim();
    if (!body || busy) return;
    busy = true;
    const done = await onSubmit(body);
    busy = false;
    if (done !== false && input.isConnected) {
      input.value = '';
      grow();
    }
  };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape' && onCancel) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  });
  const form = h(
    'form',
    {
      class: 'comment-composer',
      onsubmit: (event) => {
        event.preventDefault();
        submit();
      },
    },
    input,
    send,
  );
  if (focus) requestAnimationFrame(() => input.focus());
  requestAnimationFrame(grow);
  return form;
}

/**
 * The comments of one page.
 *
 * @param {object} options
 * @param {number} options.pageId
 * @param {() => object | null} [options.getEditor] the editor of the page, when it has text
 * @param {HTMLElement} [options.slot]     where the discussion about the page is drawn
 * @param {(count: number) => void} [options.onCount] open comments changed
 * @param {() => Promise<void>} [options.beforeWrite] save the page first
 * @param {boolean} [options.feed] the slot always shows every open discussion (a post in a feed)
 */
export function mountComments({
  pageId,
  getEditor = () => null,
  slot = null,
  onCount = null,
  beforeWrite = null,
  feed = false,
}) {
  const base = `/api/pages/${pageId}/comments`;
  let threads = [];
  let canComment = false;
  let composing = feed;
  let destroyed = false;
  let openPopoverHandle = null;
  /** Redraws whatever popover is showing discussions. */
  let redrawPopover = null;

  const openThreads = () => threads.filter((thread) => !thread.resolved);
  const count = () => openThreads().reduce((sum, thread) => sum + thread.comments.length, 0);

  function apply(data) {
    threads = data.threads;
    canComment = data.can_comment;
    if (destroyed) return;
    const inText = openThreads().filter((thread) => thread.kind === 'text');
    getEditor()?.commands.setOpenComments(
      inText.map((thread) => thread.key),
      Object.fromEntries(inText.map((thread) => [thread.key, thread.comments.length])),
    );
    renderSlot();
    redrawPopover?.();
    onCount?.(count());
  }

  async function load() {
    try {
      apply(await api.get(base));
    } catch {
      // No comments shown is better than an error on every page that is opened.
    }
  }

  async function call(request, fallback) {
    try {
      apply(await request());
      return true;
    } catch (error) {
      toastError(error, fallback);
      return false;
    }
  }

  const send = (body, extra = {}) =>
    call(() => api.post(base, { body, ...extra }), t('Could not add the comment'));

  // -- one comment, one discussion --------------------------------------------

  function commentView(comment) {
    const body = h('div', { class: 'comment-body' }, comment.body);
    const main = h(
      'div',
      { class: 'comment-main' },
      h(
        'div',
        { class: 'comment-head' },
        h('span', { class: 'comment-author' }, comment.author ?? t('Deleted account')),
        h('span', { class: 'comment-time' }, timeAgo(comment.created_at), comment.edited ? ` · ${t('edited')}` : ''),
      ),
      body,
    );
    const el = h(
      'div',
      { class: 'comment', dataset: { comment: comment.id } },
      h('span', { class: 'comment-avatar', 'aria-hidden': 'true' }, initials(comment.author ?? '?')),
      main,
    );
    if (comment.can_edit || comment.can_delete) {
      const more = h(
        'button',
        { class: 'icon-button comment-more', type: 'button', title: t('More'), 'aria-label': t('Comment actions'), 'aria-haspopup': 'menu' },
        icon('more', 15),
      );
      more.addEventListener('click', () =>
        openMenu({
          anchor: more,
          placement: 'bottom-end',
          items: [
            comment.can_edit
              ? {
                  label: t('Edit'),
                  icon: 'pencil',
                  onSelect: () => {
                    const editor = composer({
                      placeholder: t('Edit the comment'),
                      value: comment.body,
                      focus: true,
                      onCancel: () => editor.replaceWith(body),
                      onSubmit: (text) =>
                        call(() => api.patch(`/api/comments/${comment.id}`, { body: text }), t('Could not change the comment')),
                    });
                    body.replaceWith(editor);
                  },
                }
              : null,
            comment.can_delete
              ? {
                  label: t('Delete'),
                  icon: 'trash-2',
                  danger: true,
                  onSelect: () => call(() => api.delete(`/api/comments/${comment.id}`), t('Could not delete the comment')),
                }
              : null,
          ],
        }),
      );
      el.append(more);
    }
    return el;
  }

  function threadView(thread, { reply = true, quote = true } = {}) {
    const resolve = canComment
      ? h(
          'button',
          {
            class: 'button button-ghost button-small comment-resolve',
            type: 'button',
            title: thread.resolved ? t('Open the discussion again') : t('Mark as resolved'),
            onclick: () =>
              call(
                () => api.put(`${base}/${thread.key}/resolved`, { resolved: !thread.resolved }),
                t('Could not change the discussion'),
              ),
          },
          icon(thread.resolved ? 'restore' : 'resolve', 14),
          thread.resolved ? t('Reopen') : t('Resolve'),
        )
      : null;
    return h(
      'div',
      { class: `comment-thread${thread.resolved ? ' is-resolved' : ''}`, dataset: { thread: thread.key } },
      quote && thread.kind === 'text'
        ? getEditor()
          ? h(
              'button',
              {
                class: 'comment-quote',
                type: 'button',
                title: t('Show in the text'),
                onclick: () => showPassage(thread.key),
              },
              thread.quote || t('(text)'),
            )
          : h('div', { class: 'comment-quote is-static' }, thread.quote || t('(text)'))
        : null,
      thread.comments.map(commentView),
      h(
        'div',
        { class: 'comment-thread-foot' },
        reply && canComment && !thread.resolved
          ? composer({ placeholder: t('Reply…'), onSubmit: (body) => send(body, { thread: thread.key }) })
          : h('span'),
        resolve,
      ),
    );
  }

  // -- the discussion about the page, under its title ----------------------------

  function renderSlot() {
    if (!slot) return;
    const pageThreads = openThreads().filter((thread) => feed || thread.kind === 'page');
    const visible = feed || pageThreads.length > 0 || (composing && canComment);
    slot.hidden = !visible;
    if (!visible) {
      replace(slot);
      return;
    }
    // One running discussion: a new comment continues the one that is open.
    const current = pageThreads.filter((thread) => thread.kind === 'page').at(-1) ?? null;
    replace(
      slot,
      pageThreads.map((thread) => threadView(thread, { reply: false })),
      feed && !pageThreads.length && !canComment ? h('div', { class: 'comments-empty' }, t('No comments yet.')) : null,
      canComment
        ? composer({
            placeholder: t('Add a comment…'),
            focus: composing && !pageThreads.length,
            onCancel: () => {
              composing = false;
              renderSlot();
            },
            onSubmit: (body) => send(body, current ? { thread: current.key } : {}),
          })
        : null,
    );
  }

  // -- comments on a passage -------------------------------------------------------

  function passage(key) {
    return getEditor()?.view.dom.querySelector(`[data-thread="${key}"]`) ?? null;
  }

  function showPassage(key) {
    const element = passage(key);
    if (!element) {
      toast(t('The text this was about is no longer on the page'));
      return;
    }
    openPopoverHandle?.close({ focus: false });
    // A picture is shown as a whole, not just the mark in its corner.
    const picture = element.closest('.image-frame');
    (picture ?? element).scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (picture) {
      flash(picture, '--ink-yellow', { duration: 1600, hold: 0.5, ring: true });
      return;
    }
    for (const part of getEditor().view.dom.querySelectorAll(`[data-thread="${key}"]`)) {
      flash(part, '--ink-yellow', { duration: 1600, hold: 0.5 });
    }
  }

  function openThread(key, anchor) {
    const body = h('div', { class: 'comment-popover' });
    const draw = () => {
      const thread = threads.find((item) => item.key === key);
      if (!thread || thread.resolved) {
        handle.close({ focus: false });
        return;
      }
      replace(body, threadView(thread, { quote: false }));
      handle.reposition();
    };
    const handle = openPopover({
      anchor,
      placement: 'bottom-start',
      className: 'comments-popover',
      content: body,
      restoreFocus: false,
      onClose: () => {
        if (redrawPopover === draw) redrawPopover = null;
        if (openPopoverHandle === handle) openPopoverHandle = null;
      },
    });
    openPopoverHandle?.close({ focus: false });
    openPopoverHandle = handle;
    redrawPopover = draw;
    draw();
  }

  /** Clicking a highlighted passage opens its discussion. */
  function onEditorClick(event) {
    const target = event.target instanceof Element ? event.target.closest('[data-thread]') : null;
    if (!target || !getEditor()?.view.dom.contains(target)) return;
    // A click that selects text is not a click on the comment. (The mark on
    // a picture is a button: a click on it is always meant.)
    if (!target.matches('button') && !getEditor().state.selection.empty) return;
    openThread(target.dataset.thread, target);
  }
  const editorDom = getEditor()?.view.dom ?? null;
  editorDom?.addEventListener('click', onEditorClick);

  /** Comment on the selected text. */
  function startInline() {
    const editor = getEditor();
    if (!editor) return;
    if (!canComment || !editor.isEditable) {
      toast(t('You can read the comments on this page, but not add any'));
      return;
    }
    const { from, to } = editor.state.selection;
    const quote = editor.state.doc.textBetween(from, to, ' ').trim();
    if (from === to || !quote) {
      toast(t('Select the text you want to comment on first'));
      return;
    }
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to);
    const rect = new DOMRect(start.left, start.top, Math.max(1, end.right - start.left), end.bottom - start.top);
    const key = newKey();
    const handle = openPopover({
      anchor: () => rect,
      placement: 'bottom-start',
      className: 'comments-popover',
      restoreFocus: false,
      content: h(
        'div',
        { class: 'comment-popover' },
        h('div', { class: 'comment-quote is-static' }, quote.length > 140 ? `${quote.slice(0, 140)}…` : quote),
        composer({
          placeholder: t('Add a comment…'),
          focus: true,
          onCancel: () => handle.close(),
          onSubmit: async (body) => {
            // The passage is marked first and saved with the page, so the
            // comment never points at nothing.
            editor.chain().setTextSelection({ from, to }).setMark('comment', { id: key }).run();
            await beforeWrite?.();
            const ok = await send(body, { thread: key, kind: 'text', quote: quote.slice(0, 300) });
            if (!ok) {
              editor.chain().setTextSelection({ from, to }).unsetMark('comment').run();
              return false;
            }
            editor.commands.setTextSelection(to);
            handle.close({ focus: false });
            return true;
          },
        }),
      ),
    });
  }

  /**
   * Comment on a block as a whole (a picture). `getPos` says where the block
   * is; it keeps the id of its discussion in its `comment` attribute.
   */
  function startBlock({ getPos, anchor, label = '' }) {
    const editor = getEditor();
    if (!editor) return;
    const block = editor.state.doc.nodeAt(getPos());
    if (!block) return;
    // One discussion per block: while it is open, it is continued.
    const current = threads.find((thread) => thread.key === block.attrs.comment && !thread.resolved);
    if (current) {
      openThread(current.key, anchor);
      return;
    }
    if (!canComment || !editor.isEditable) {
      toast(t('You can read the comments on this page, but not add any'));
      return;
    }
    const key = newKey();
    const quote = (label ? t('Image: {name}', { name: label }) : t('Image')).slice(0, 300);
    const setKey = (value) => {
      const pos = getPos();
      const live = editor.state.doc.nodeAt(pos);
      if (!live || live.type !== block.type) return false;
      editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...live.attrs, comment: value }));
      return true;
    };
    const handle = openPopover({
      anchor,
      placement: 'bottom-end',
      className: 'comments-popover',
      restoreFocus: false,
      content: h(
        'div',
        { class: 'comment-popover' },
        h('div', { class: 'comment-quote is-static' }, quote),
        composer({
          placeholder: t('Add a comment…'),
          focus: true,
          onCancel: () => handle.close(),
          onSubmit: async (body) => {
            // The block is marked first and saved with the page, so the
            // comment never points at nothing.
            const before = editor.state.doc.nodeAt(getPos())?.attrs.comment ?? null;
            if (!setKey(key)) return false;
            await beforeWrite?.();
            const ok = await send(body, { thread: key, kind: 'text', quote });
            if (!ok) {
              setKey(before);
              return false;
            }
            handle.close({ focus: false });
            return true;
          },
        }),
      ),
    });
  }

  // -- everything, behind the button in the top bar -----------------------------------

  function openPanel(anchor) {
    const body = h('div', { class: 'comments-panel' });
    const draw = () => {
      const open = openThreads();
      const resolved = threads.filter((thread) => thread.resolved);
      replace(
        body,
        h('div', { class: 'comments-panel-title' }, t('Comments')),
        open.length
          ? open.map((thread) => threadView(thread))
          : h(
              'div',
              { class: 'comments-empty' },
              getEditor()
                ? t('No open discussions. Select some text and press the comment button, or comment on the page as a whole.')
                : t('No open discussions.'),
            ),
        canComment && slot && !open.some((thread) => thread.kind === 'page')
          ? h(
              'button',
              {
                class: 'button button-small comments-panel-add',
                type: 'button',
                onclick: () => {
                  handle.close({ focus: false });
                  startPageComment();
                },
              },
              icon('plus', 14),
              t('Comment on the page'),
            )
          : null,
        resolved.length
          ? [h('div', { class: 'comments-panel-title is-sub' }, t('Resolved')), resolved.map((thread) => threadView(thread))]
          : null,
      );
      handle.reposition();
    };
    const handle = openPopover({
      anchor,
      placement: 'bottom-end',
      className: 'comments-popover is-panel',
      content: body,
      onClose: () => {
        if (redrawPopover === draw) redrawPopover = null;
        if (openPopoverHandle === handle) openPopoverHandle = null;
      },
    });
    openPopoverHandle?.close({ focus: false });
    openPopoverHandle = handle;
    redrawPopover = draw;
    draw();
  }

  function startPageComment() {
    if (!slot || !canComment) return;
    composing = true;
    renderSlot();
    slot.scrollIntoView({ block: 'nearest' });
    slot.querySelector('.comment-composer:last-child textarea')?.focus();
  }

  load();

  return {
    load,
    startInline,
    startBlock,
    startPageComment,
    openPanel,
    threadView,
    count,
    canComment: () => canComment,
    hasPageDiscussion: () => openThreads().some((thread) => thread.kind === 'page'),
    destroy() {
      destroyed = true;
      editorDom?.removeEventListener('click', onEditorClick);
      openPopoverHandle?.close({ focus: false });
    },
  };
}
