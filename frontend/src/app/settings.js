// Settings: account, appearance, workspaces and (for administrators) users,
// invitations, backups and the audit log. Loaded on demand.
import { api } from '../lib/api.js';
import { copyText } from '../lib/clipboard.js';
import { h, replace } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { openMenu } from '../lib/menu.js';
import { confirmDialog, openModal, promptDialog } from '../lib/modal.js';
import { getThemeChoice, setThemeChoice } from '../lib/theme.js';
import { toast, toastError } from '../lib/toast.js';
import { debounce, formatBytes, formatDate, timeAgo } from '../lib/util.js';
import { formatDate as formatDay } from '../lib/bgcalendar.js';
import { formatNumber } from '../lib/format.js';
import { LANGUAGES, language, t } from '../lib/i18n.js';
import { applyPrefs, emit, refreshTree, store } from './store.js';

function field(label, attributes = {}) {
  const input = h('input', { class: 'input', ...attributes });
  return { input, el: h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input) };
}

function formError() {
  return h('div', { class: 'form-error', role: 'alert' });
}

async function guarded(action, errorBox) {
  if (errorBox) errorBox.textContent = '';
  try {
    return await action();
  } catch (error) {
    if (errorBox) errorBox.textContent = error.message;
    else toastError(error);
    return undefined;
  }
}

// -- Account -----------------------------------------------------------------

function accountPane(pane) {
  const username = field(t('Username'), {
    value: store.user.username,
    maxLength: 64,
    required: true,
    autocapitalize: 'none',
    spellcheck: false,
    autocomplete: 'username',
  });
  const profileError = formError();
  const profile = h(
    'form',
    {
      class: 'form settings-form',
      onsubmit: async (event) => {
        event.preventDefault();
        const user = await guarded(
          () => api.patch('/api/account', { username: username.input.value }),
          profileError,
        );
        if (user) {
          store.user = user;
          username.input.value = user.username;
          await refreshTree();
          toast(t('Username changed'), { type: 'success', duration: 2500 });
        }
      },
    },
    username.el,
    h(
      'span',
      { class: 'field-hint' },
      t('This is the name you sign in with and the name others see. Letters, digits, dots, dashes and underscores.'),
    ),
    profileError,
    h('div', null, h('button', { class: 'button button-primary', type: 'submit' }, t('Save'))),
  );

  const current = field(t('Current password'), { type: 'password', autocomplete: 'current-password', required: true });
  const next = field(t('New password'), { type: 'password', autocomplete: 'new-password', required: true, minLength: 8 });
  const passwordError = formError();
  const password = h(
    'form',
    {
      class: 'form settings-form',
      onsubmit: async (event) => {
        event.preventDefault();
        const ok = await guarded(
          () =>
            api.post('/api/account/password', {
              current_password: current.input.value,
              new_password: next.input.value,
            }),
          passwordError,
        );
        if (ok) {
          current.input.value = '';
          next.input.value = '';
          toast(t('Password changed. Other devices were signed out.'), { type: 'success' });
          loadSessions();
        }
      },
    },
    current.el,
    next.el,
    h('span', { class: 'field-hint' }, t('At least 8 characters. Changing it signs out your other devices.')),
    passwordError,
    h('div', null, h('button', { class: 'button', type: 'submit' }, t('Change password'))),
  );

  const sessions = h('div');
  async function loadSessions() {
    const rows = await guarded(() => api.get('/api/account/sessions'));
    if (!rows) return;
    replace(
      sessions,
      rows.map((session) =>
        h(
          'div',
          { class: 'list-row' },
          icon('monitor', 16),
          h(
            'div',
            { class: 'list-main' },
            h(
              'div',
              { class: 'list-title' },
              session.user_agent ? describeAgent(session.user_agent) : t('Unknown device'),
              session.current ? h('span', { class: 'badge badge-accent', style: 'margin-left: 8px' }, t('This device')) : null,
            ),
            h('div', { class: 'list-sub' }, t('{value} · active {value2}', { value: session.ip ?? '', value2: timeAgo(session.last_seen_at) })),
          ),
          session.current
            ? null
            : h(
                'button',
                {
                  class: 'button button-small',
                  type: 'button',
                  onclick: async () => {
                    await guarded(() => api.delete(`/api/account/sessions/${session.id}`));
                    loadSessions();
                  },
                },
                t('Sign out'),
              ),
        ),
      ),
    );
  }

  replace(
    pane,
    h('h3', null, t('Username')),
    profile,
    h('h3', null, t('Password')),
    password,
    h('h3', null, t('Signed-in devices')),
    sessions,
  );
  loadSessions();
}

function describeAgent(agent) {
  const browser = /Firefox\//.test(agent)
    ? 'Firefox'
    : /Edg\//.test(agent)
      ? 'Edge'
      : /Chrome\//.test(agent)
        ? 'Chrome'
        : /Safari\//.test(agent)
          ? 'Safari'
          : t('Browser');
  const system = /Windows/.test(agent)
    ? 'Windows'
    : /Mac OS X/.test(agent)
      ? 'macOS'
      : /Android/.test(agent)
        ? 'Android'
        : /iPhone|iPad/.test(agent)
          ? 'iOS'
          : /Linux/.test(agent)
            ? 'Linux'
            : '';
  return system ? `${browser} on ${system}` : browser;
}

// -- Appearance --------------------------------------------------------------

function appearancePane(pane) {
  const options = [
    ['light', t('Light'), 'sun'],
    ['dark', t('Dark'), 'moon'],
    ['system', t('System'), 'monitor'],
  ];
  const group = h('div', { class: 'segmented', role: 'group', 'aria-label': t('Theme') });
  const render = () => {
    replace(
      group,
      options.map(([value, label, iconName]) =>
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': String(getThemeChoice() === value),
            onclick: () => {
              setThemeChoice(value);
              render();
            },
          },
          icon(iconName, 15),
          label,
        ),
      ),
    );
  };
  render();
  replace(
    pane,
    h('h3', null, t('Theme')),
    h('p', { class: 'settings-desc' }, t('Choose how KamiSpace looks on this device.')),
    group,
  );
}

// -- Language, dates and numbers -----------------------------------------------

function languagePane(pane) {
  const prefs = { ...store.user.prefs };
  const error = formError();

  async function save(changes) {
    const saved = await guarded(() => api.patch('/api/account/prefs', changes), error);
    if (!saved) return false;
    Object.assign(prefs, saved);
    store.user.prefs = saved;
    applyPrefs(saved);
    // Whatever is on the screen shows dates and numbers the new way.
    emit('prefs');
    return true;
  }

  function choice(label, name, options) {
    const group = h('div', { class: 'segmented', role: 'group', 'aria-label': label });
    const draw = () =>
      replace(
        group,
        options.map(([value, text]) =>
          h(
            'button',
            {
              type: 'button',
              'aria-pressed': String(prefs[name] === value),
              dataset: { value },
              onclick: async () => {
                if (prefs[name] === value) return;
                const changes = { [name]: value };
                // One sign cannot mean both things: the other one moves out of the way.
                if (name === 'decimal' && prefs.thousands === value) changes.thousands = 'space';
                if (name === 'thousands' && prefs.decimal === value) changes.decimal = value === 'comma' ? 'dot' : 'comma';
                if (await save(changes)) render();
              },
            },
            text,
          ),
        ),
      );
    draw();
    return h('div', { class: 'settings-choice', dataset: { pref: name } }, h('div', { class: 'field-label' }, label), group);
  }

  const languageGroup = h('div', { class: 'segmented', role: 'group', 'aria-label': t('Language') });
  replace(
    languageGroup,
    LANGUAGES.map(([value, name]) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(language === value),
          dataset: { value },
          onclick: async () => {
            if (language === value) return;
            // Every text on the screen changes: the page is loaded again.
            if (await save({ language: value })) location.reload();
          },
        },
        name,
      ),
    ),
  );

  function render() {
    const style = { thousands: prefs.thousands, decimal: prefs.decimal };
    const sample = (value) => formatNumber(value, { style });
    replace(
      pane,
      h('h3', null, t('Language')),
      h('p', { class: 'settings-desc' }, t('The language of menus, buttons and messages. What you write stays as you wrote it.')),
      languageGroup,
      h('h3', null, t('Dates')),
      h('p', { class: 'settings-desc' }, t('How dates are written everywhere: in tables, the calendar, tasks and history.')),
      choice(t('Format'), 'date_style', [
        ['dots', '24.12.2026'],
        ['slashes', '24/12/2026'],
        ['words', t('24 December 2026')],
      ]),
      h('div', { class: 'settings-sample', dataset: { sample: 'date' } }, t('Example: {value}', { value: formatDay('2026-12-24') })),
      h('h3', null, t('Numbers')),
      h('p', { class: 'settings-desc' }, t('With a space, digits are grouped from 10 000 on (9999 stays as it is).')),
      choice(t('Thousands'), 'thousands', [
        ['space', t('Space')],
        ['comma', t('Comma')],
        ['dot', t('Dot')],
        ['none', t('Nothing')],
      ]),
      choice(t('Decimals'), 'decimal', [
        ['comma', t('Comma')],
        ['dot', t('Dot')],
      ]),
      h(
        'div',
        { class: 'settings-sample', dataset: { sample: 'number' } },
        t('Example: {value}', { value: [9999, 10000, 1234567.89].map(sample).join('   ·   ') }),
      ),
      error,
      h('p', { class: 'field-hint', style: 'margin-top: 14px' }, t('These choices are yours alone; other people keep their own.')),
    );
  }
  render();
}

// -- Workspaces --------------------------------------------------------------

function memberPicker(onPick, excluded) {
  const input = h('input', { class: 'input', placeholder: t('Add a member by name…'), autocomplete: 'off' });
  const suggestions = h('div', { class: 'share-suggestions' });
  const lookup = debounce(async (query) => {
    if (!query) {
      replace(suggestions);
      return;
    }
    const people = await guarded(() => api.get(`/api/users?q=${encodeURIComponent(query)}`));
    if (!people || input.value.trim() !== query) return;
    const candidates = people.filter((user) => !excluded().has(user.id));
    replace(
      suggestions,
      candidates.length
        ? candidates.map((user) =>
            h(
              'button',
              {
                class: 'menu-item',
                type: 'button',
                style: 'width: 100%; text-align: left',
                onclick: () => {
                  input.value = '';
                  replace(suggestions);
                  onPick(user);
                },
              },
              icon('user-plus', 15),
              h('span', { class: 'menu-label' }, user.username),
            ),
          )
        : h('div', { class: 'palette-empty' }, t('No matching people')),
    );
  }, 150);
  input.addEventListener('input', () => lookup(input.value.trim()));
  return h('div', null, input, suggestions);
}

function workspacesPane(pane) {
  const isAdmin = store.user.is_admin;
  const list = h('div');
  const detail = h('div');

  async function load() {
    const workspaces = isAdmin
      ? await guarded(() => api.get('/api/admin/workspaces'))
      : store.workspaces.filter((workspace) => workspace.kind === 'team');
    if (!workspaces) return;
    replace(
      list,
      workspaces.length
        ? workspaces.map((workspace) =>
            h(
              'div',
              { class: 'list-row' },
              icon('building', 16),
              h(
                'div',
                { class: 'list-main' },
                h('div', { class: 'list-title' }, workspace.name),
                h(
                  'div',
                  { class: 'list-sub' },
                  [
                    workspace.role ? t('You are {role}', { role: t(workspace.role) }) : t('You are not a member'),
                    workspace.member_count !== undefined
                      ? `${workspace.member_count} member${workspace.member_count === 1 ? '' : 's'}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
              ),
              h(
                'button',
                { class: 'button button-small', type: 'button', onclick: () => openWorkspace(workspace) },
                workspace.role === 'owner' || isAdmin ? t('Manage') : t('Members'),
              ),
            ),
          )
        : h(
            'div',
            { class: 'empty' },
            icon('users', 26),
            h('div', { class: 'empty-title' }, t('No team workspaces yet')),
            h(
              'div',
              null,
              isAdmin
                ? t('Create one to share a space with your colleagues.')
                : t('An administrator can create one and add you to it.'),
            ),
          ),
    );
  }

  async function openWorkspace(workspace) {
    const canManage = workspace.role === 'owner' || isAdmin;
    const members = await guarded(() => api.get(`/api/workspaces/${workspace.id}/members`));
    if (!members) return;
    let current = members;

    const table = h('div');
    const apply = async (call) => {
      const updated = await guarded(call);
      if (updated) {
        current = updated;
        renderMembers();
        await refreshTree();
        load();
      }
    };

    function renderMembers() {
      replace(
        table,
        current.map((member) => {
          const select = h(
            'select',
            { class: 'select', disabled: !canManage, 'aria-label': t('Role of {username}', { username: member.username }) },
            h('option', { value: 'viewer' }, t('Viewer')),
            h('option', { value: 'editor' }, t('Editor')),
            h('option', { value: 'owner' }, t('Owner')),
          );
          select.value = member.role;
          select.addEventListener('change', () =>
            apply(() =>
              api.put(`/api/workspaces/${workspace.id}/members/${member.user_id}`, { role: select.value }),
            ).then(() => {
              select.value = current.find((m) => m.user_id === member.user_id)?.role ?? member.role;
            }),
          );
          return h(
            'div',
            { class: 'list-row' },
            h(
              'div',
              { class: 'list-main' },
              h('div', { class: 'list-title' }, member.username),
              member.is_active ? null : h('div', { class: 'list-sub' }, t('deactivated')),
            ),
            select,
            canManage
              ? h(
                  'button',
                  {
                    class: 'icon-button',
                    type: 'button',
                    title: t('Remove from workspace'),
                    'aria-label': t('Remove {username}', { username: member.username }),
                    onclick: () =>
                      apply(() => api.delete(`/api/workspaces/${workspace.id}/members/${member.user_id}`)),
                  },
                  icon('x', 15),
                )
              : null,
          );
        }),
      );
    }

    replace(
      detail,
      h('h3', null, workspace.name),
      h(
        'p',
        { class: 'settings-desc' },
        t('Owners manage members and every page. Editors create and edit pages. Viewers can only read.'),
      ),
      canManage
        ? memberPicker(
            (user) =>
              apply(() => api.put(`/api/workspaces/${workspace.id}/members/${user.id}`, { role: 'editor' })),
            () => new Set(current.map((member) => member.user_id)),
          )
        : null,
      table,
      canManage
        ? h(
            'div',
            { class: 'modal-actions', style: 'justify-content: flex-start' },
            h(
              'button',
              {
                class: 'button button-small',
                type: 'button',
                onclick: async () => {
                  const name = await promptDialog({ title: t('Rename workspace'), value: workspace.name });
                  if (!name) return;
                  const updated = await guarded(() => api.patch(`/api/workspaces/${workspace.id}`, { name }));
                  if (updated) {
                    workspace.name = updated.name;
                    await refreshTree();
                    load();
                    openWorkspace(workspace);
                  }
                },
              },
              t('Rename'),
            ),
            h(
              'button',
              {
                class: 'button button-small button-danger',
                type: 'button',
                onclick: async () => {
                  const confirmed = await confirmDialog({
                    title: t('Delete “{name}”?', { name: workspace.name }),
                    message: t('All pages, versions and files in this workspace will be deleted permanently for every member. This cannot be undone.'),
                    confirmLabel: t('Delete workspace'),
                    danger: true,
                  });
                  if (!confirmed) return;
                  const ok = await guarded(() => api.delete(`/api/workspaces/${workspace.id}`));
                  if (ok) {
                    replace(detail);
                    await refreshTree();
                    load();
                  }
                },
              },
              t('Delete workspace'),
            ),
          )
        : null,
    );
    renderMembers();
  }

  replace(
    pane,
    h(
      'div',
      { class: 'settings-toolbar' },
      h('h3', null, t('Team workspaces')),
      isAdmin
        ? h(
            'button',
            {
              class: 'button button-small button-primary',
              type: 'button',
              onclick: async () => {
                const name = await promptDialog({
                  title: t('New team workspace'),
                  label: t('Name'),
                  placeholder: t('e.g. Engineering'),
                  confirmLabel: t('Create'),
                });
                if (!name) return;
                const created = await guarded(() => api.post('/api/workspaces', { name }));
                if (created) {
                  await refreshTree();
                  await load();
                  openWorkspace({ ...created, member_count: 1 });
                }
              },
            },
            icon('plus', 14),
            t('New workspace'),
          )
        : null,
    ),
    h(
      'p',
      { class: 'settings-desc' },
      t('A team workspace is a shared space: every member can open its pages. Your Private section is only ever visible to you.'),
    ),
    list,
    detail,
  );
  load();
}

// -- Admin: users ------------------------------------------------------------

function usersPane(pane) {
  const table = h('div');
  const invites = h('div');
  const registration = h('input', { type: 'checkbox' });

  async function load() {
    const [users, pending, settings] = await Promise.all([
      guarded(() => api.get('/api/admin/users')),
      guarded(() => api.get('/api/admin/invites')),
      guarded(() => api.get('/api/admin/settings')),
    ]);
    if (!users) return;
    registration.checked = Boolean(settings?.allow_registration);
    replace(
      table,
      h(
        'table',
        { class: 'table' },
        h('thead', null, h('tr', null, [t('Username'), t('Role'), t('Last sign-in'), ''].map((text) => h('th', null, text)))),
        h(
          'tbody',
          null,
          users.map((user) =>
            h(
              'tr',
              null,
              h('td', null, h('div', { class: 'list-title' }, user.username)),
              h(
                'td',
                null,
                user.is_active
                  ? h('span', { class: `badge${user.is_admin ? ' badge-accent' : ''}` }, user.is_admin ? t('Administrator') : t('Member'))
                  : h('span', { class: 'badge' }, t('Deactivated')),
              ),
              h('td', { class: 'muted' }, user.last_login_at ? timeAgo(user.last_login_at) : t('Never')),
              h('td', { class: 'is-actions' }, userActions(user)),
            ),
          ),
        ),
      ),
    );
    replace(
      invites,
      pending?.length
        ? pending.map((invite) =>
            h(
              'div',
              { class: 'list-row' },
              icon('user-plus', 16),
              h(
                'div',
                { class: 'list-main' },
                h('div', { class: 'list-title' }, t('Invitation link')),
                h('div', { class: 'list-sub' }, t('Expires {value}{value2}', { value: formatDate(invite.expires_at), value2: invite.is_admin ? t(' · administrator') : '' })),
              ),
              h(
                'button',
                {
                  class: 'button button-small',
                  type: 'button',
                  onclick: async () => {
                    await guarded(() => api.delete(`/api/admin/invites/${invite.id}`));
                    load();
                  },
                },
                t('Revoke'),
              ),
            ),
          )
        : h('div', { class: 'muted' }, t('No pending invitations.')),
    );
  }

  function userActions(user) {
    const patch = async (changes) => {
      await guarded(() => api.patch(`/api/admin/users/${user.id}`, changes));
      load();
    };
    const resetPassword = async () => {
      const password = await promptDialog({
        title: t('New password for {username}', { username: user.username }),
        label: t('At least 8 characters. They will be signed out everywhere.'),
        type: 'password',
        confirmLabel: t('Set password'),
      });
      if (!password) return;
      const ok = await guarded(() => api.post(`/api/admin/users/${user.id}/password`, { password }));
      if (ok) toast(t('Password updated'), { type: 'success' });
    };
    // Deleting cannot be undone: what goes with the account is said first,
    // and the name has to be typed.
    const deleteAccount = async () => {
      const plan = await guarded(() => api.get(`/api/admin/users/${user.id}/deletion`));
      if (!plan) return;
      const typed = h('input', {
        class: 'input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: false,
        'aria-label': t('Username of the account to delete'),
        'data-1p-ignore': 'true',
        'data-lpignore': 'true',
      });
      const confirm = h('button', { class: 'button button-danger', type: 'submit', disabled: true }, t('Delete for good'));
      const error = formError();
      typed.addEventListener('input', () => {
        confirm.disabled = typed.value.trim().toLowerCase() !== user.username;
      });
      const modal = openModal({
        title: t('Delete the account “{name}”?', { name: user.username }),
        className: 'modal-small',
        content: h(
          'form',
          {
            class: 'form',
            onsubmit: async (event) => {
              event.preventDefault();
              if (confirm.disabled) return;
              confirm.disabled = true;
              const done = await guarded(() => api.delete(`/api/admin/users/${user.id}`), error);
              if (!done) {
                confirm.disabled = false;
                return;
              }
              modal.close();
              toast(t('The account “{name}” was deleted', { name: user.username }), { type: 'success' });
              await refreshTree();
              load();
            },
          },
          h(
            'ul',
            { class: 'modal-list' },
            h('li', null, t('The account can no longer sign in, and its name becomes free.')),
            h(
              'li',
              null,
              plan.pages
                ? t('Its private pages are deleted with their files: {count}.', { count: plan.pages })
                : t('It has no private pages.'),
            ),
            plan.spaces_removed.length
              ? h('li', null, t('Team spaces nobody else is in are deleted: {names}.', { names: plan.spaces_removed.join(', ') }))
              : null,
            plan.spaces_handed_over.map((space) =>
              h('li', null, t('“{space}” gets a new owner: {name}.', { space: space.name, name: space.to })),
            ),
            h('li', null, t('What it wrote in team spaces and on pages shared with it stays.')),
          ),
          h('p', { class: 'field-hint' }, t('A copy of the database is kept before anything is deleted (python -m app snapshots). To only close the account, deactivate it instead.')),
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, t('Type the username to confirm')), typed),
          error,
          h(
            'div',
            { class: 'modal-actions' },
            h('button', { class: 'button', type: 'button', onclick: () => modal.close() }, t('Cancel')),
            confirm,
          ),
        ),
      });
      typed.focus();
    };
    const button = h(
      'button',
      {
        class: 'icon-button',
        type: 'button',
        title: t('Manage user'),
        'aria-label': t('Manage {username}', { username: user.username }),
        'aria-haspopup': 'menu',
      },
      icon('more', 16),
    );
    button.addEventListener('click', () => {
      openMenu({
        anchor: button,
        placement: 'bottom-end',
        items: [
          {
            label: t('Change username…'),
            icon: 'pencil',
            onSelect: async () => {
              const name = await promptDialog({
                title: t('New username for {username}', { username: user.username }),
                value: user.username,
                confirmLabel: t('Rename'),
              });
              if (name) patch({ username: name });
            },
          },
          { label: t('Reset password…'), icon: 'key', onSelect: resetPassword },
          {
            label: user.is_admin ? t('Remove administrator role') : t('Make administrator'),
            icon: 'shield',
            onSelect: () => patch({ is_admin: !user.is_admin }),
          },
          { separator: true },
          user.is_active
            ? {
                label: t('Deactivate account'),
                icon: 'lock',
                danger: true,
                onSelect: () => patch({ is_active: false }),
              }
            : { label: t('Reactivate account'), icon: 'check', onSelect: () => patch({ is_active: true }) },
          user.id === store.user.id
            ? null
            : { label: t('Delete account…'), icon: 'trash-2', danger: true, onSelect: deleteAccount },
        ],
      });
    });
    return button;
  }

  function openCreateUser() {
    // The name of somebody else's account: not a sign-in of the person at the
    // keyboard. Password managers are told to leave the field alone (they
    // offer their own e-mail addresses and aliases for anything called
    // "username").
    const username = field(t('Username'), {
      required: true,
      type: 'text',
      name: 'new-account-name',
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: false,
      'data-1p-ignore': 'true',
      'data-lpignore': 'true',
      'data-bwignore': 'true',
      'data-protonpass-ignore': 'true',
      'data-form-type': 'other',
    });
    const password = field(t('Initial password'), { type: 'password', required: true, minLength: 8, autocomplete: 'new-password' });
    const admin = h('input', { type: 'checkbox' });
    const error = formError();
    const modal = openModal({
      title: t('Create user'),
      className: 'modal-small',
      content: h(
        'form',
        {
          class: 'form',
          onsubmit: async (event) => {
            event.preventDefault();
            const created = await guarded(
              () =>
                api.post('/api/admin/users', {
                  username: username.input.value,
                  password: password.input.value,
                  is_admin: admin.checked,
                }),
              error,
            );
            if (created) {
              modal.close();
              toast(t('Account “{username}” created', { username: created.username }), { type: 'success' });
              await refreshTree();
              load();
            }
          },
        },
        username.el,
        password.el,
        h('span', { class: 'field-hint' }, t('Tell them the username and password; they can change both later.')),
        h('label', { class: 'checkbox' }, admin, t('Administrator')),
        error,
        h(
          'div',
          { class: 'modal-actions' },
          h('button', { class: 'button', type: 'button', onclick: () => modal.close() }, t('Cancel')),
          h('button', { class: 'button button-primary', type: 'submit' }, t('Create user')),
        ),
      ),
    });
  }

  async function createInvite() {
    const invite = await guarded(() => api.post('/api/admin/invites', {}));
    if (!invite) return;
    load();
    const link = `${location.origin}${invite.path}`;
    const input = h('input', { class: 'input', value: link, readOnly: true, 'aria-label': t('Invitation link') });
    openModal({
      title: t('Invitation link'),
      content: [
        h('p', { class: 'settings-desc' }, t('Send this link to the person you are inviting. They choose their own username and password. It works once, expires in 7 days and is only shown now.')),
        h(
          'div',
          { class: 'copy-field' },
          input,
          h(
            'button',
            {
              class: 'button',
              type: 'button',
              onclick: async () => {
                input.select();
                if (await copyText(link)) toast(t('Link copied'), { type: 'success', duration: 2000 });
              },
            },
            icon('copy', 14),
            t('Copy'),
          ),
        ),
      ],
    });
    input.select();
  }

  registration.addEventListener('change', async () => {
    await guarded(() => api.put('/api/admin/settings', { allow_registration: registration.checked }));
  });

  replace(
    pane,
    h(
      'div',
      { class: 'settings-toolbar' },
      h('h3', null, t('Users')),
      h('button', { class: 'button button-small', type: 'button', onclick: createInvite }, icon('link', 14), t('Invite by link')),
      h('button', { class: 'button button-small button-primary', type: 'button', onclick: openCreateUser }, icon('plus', 14), t('Create user')),
    ),
    table,
    h('h3', null, t('Pending invitations')),
    invites,
    h('h3', null, t('Registration')),
    h('label', { class: 'checkbox' }, registration, t('Allow anyone who can reach this server to create an account')),
    h('p', { class: 'field-hint', style: 'margin-top: 6px' }, t('Off by default. With it off, new people join through accounts or invitation links you create.')),
  );
  load();
}

// -- Admin: backups ----------------------------------------------------------

function backupsPane(pane) {
  const list = h('div');
  const create = h('button', { class: 'button button-small button-primary', type: 'button' }, icon('database', 14), t('Create backup'));

  async function load() {
    const backups = await guarded(() => api.get('/api/admin/backups'));
    if (!backups) return;
    replace(
      list,
      backups.length
        ? backups.map((backup) =>
            h(
              'div',
              { class: 'list-row' },
              icon('archive', 16),
              h(
                'div',
                { class: 'list-main' },
                h('div', { class: 'list-title' }, backup.name),
                h('div', { class: 'list-sub' }, `${formatBytes(backup.size)} · ${formatDate(backup.created_at, true)}`),
              ),
              h(
                'a',
                { class: 'button button-small', href: `/api/admin/backups/${backup.name}`, download: backup.name },
                icon('download', 14),
                t('Download'),
              ),
              h(
                'button',
                {
                  class: 'icon-button',
                  type: 'button',
                  title: t('Delete backup'),
                  'aria-label': `Delete ${backup.name}`,
                  onclick: async () => {
                    const confirmed = await confirmDialog({
                      title: t('Delete this backup?'),
                      message: t('{name} will be removed from the server.', { name: backup.name }),
                      confirmLabel: t('Delete'),
                      danger: true,
                    });
                    if (!confirmed) return;
                    await guarded(() => api.delete(`/api/admin/backups/${backup.name}`));
                    load();
                  },
                },
                icon('trash-2', 15),
              ),
            ),
          )
        : h('div', { class: 'empty' }, icon('archive', 26), h('div', { class: 'empty-title' }, t('No backups yet'))),
    );
  }

  create.addEventListener('click', async () => {
    create.disabled = true;
    const backup = await guarded(() => api.post('/api/admin/backups'));
    create.disabled = false;
    if (backup) {
      toast(t('Backup created'), { type: 'success' });
      load();
    }
  });

  replace(
    pane,
    h('div', { class: 'settings-toolbar' }, h('h3', null, t('Backups')), create),
    h(
      'p',
      { class: 'settings-desc' },
      t('A backup contains a consistent copy of the database and every uploaded file. Backups are stored in data/backups on the server; download them to keep a copy elsewhere.'),
    ),
    list,
    h('h3', null, t('Restoring')),
    h(
      'p',
      { class: 'settings-desc' },
      t('Restoring replaces all current data, so it is done from the command line with the server stopped:'),
    ),
    h('div', { class: 'copy-field' }, h('input', { class: 'input', readOnly: true, value: 'uv run python -m app restore <backup-file>' })),
  );
  load();
}

// -- Admin: audit log --------------------------------------------------------

function auditPane(pane) {
  const table = h('div');
  replace(
    pane,
    h('h3', null, t('Activity log')),
    h('p', { class: 'settings-desc' }, t('Security-relevant events: sign-ins, sharing, user and workspace changes, backups.')),
    table,
  );
  guarded(() => api.get('/api/admin/audit?limit=200')).then((events) => {
    if (!events) return;
    replace(
      table,
      h(
        'table',
        { class: 'table' },
        h('thead', null, h('tr', null, [t('When'), t('Who'), t('Event'), t('Details')].map((text) => h('th', null, text)))),
        h(
          'tbody',
          null,
          events.map((event) =>
            h(
              'tr',
              null,
              h('td', { class: 'muted', style: 'white-space: nowrap' }, formatDate(event.created_at, true)),
              h('td', null, event.user_name ?? '—'),
              h('td', null, event.action),
              h(
                'td',
                { class: 'muted' },
                [
                  event.target_type ? `${event.target_type} ${event.target_id}` : null,
                  event.detail ? JSON.stringify(event.detail) : null,
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
          ),
        ),
      ),
    );
  });
}

// -- Dialog ------------------------------------------------------------------

export function openSettings(initial = 'account') {
  const sections = [
    { id: 'account', label: t('My account'), icon: 'user', render: accountPane },
    { id: 'appearance', label: t('Appearance'), icon: 'sun', render: appearancePane },
    { id: 'language', label: t('Language & formats'), icon: 'languages', render: languagePane },
    { id: 'workspaces', label: t('Workspaces'), icon: 'building', render: workspacesPane },
  ];
  if (store.user.is_admin) {
    sections.push(
      { heading: t('Administration') },
      { id: 'users', label: t('Users'), icon: 'users', render: usersPane },
      { id: 'backups', label: t('Backups'), icon: 'database', render: backupsPane },
      { id: 'audit', label: t('Activity log'), icon: 'shield', render: auditPane },
    );
  }
  const nav = h('nav', { class: 'settings-nav', 'aria-label': t('Settings sections') });
  const pane = h('div', { class: 'settings-pane' });

  function show(id) {
    const section = sections.find((entry) => entry.id === id) ?? sections[0];
    replace(
      nav,
      sections.map((entry) =>
        entry.heading
          ? h('div', { class: 'menu-heading' }, entry.heading)
          : h(
              'button',
              {
                class: `menu-item${entry.id === section.id ? ' is-active' : ''}`,
                type: 'button',
                style: 'width: 100%',
                'aria-current': entry.id === section.id ? 'true' : null,
                onclick: () => show(entry.id),
              },
              icon(entry.icon, 16),
              h('span', { class: 'menu-label', style: 'text-align: left' }, entry.label),
            ),
      ),
    );
    replace(pane);
    pane.scrollTop = 0;
    section.render(pane);
  }

  openModal({ title: t('Settings'), className: 'settings', content: [nav, pane] });
  show(initial);
}
