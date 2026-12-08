// Choosing which properties a view shows — the lines on the cards of a
// board, the columns of a table — and the user form for somebody else's account.
import { expect, test } from '@playwright/test';
import { api, personalWorkspaceId, signIn } from './helpers.js';

const getDatabase = async (page, id) => (await page.request.get(`/api/databases/${id}`)).json();

test('a board shows only the properties chosen for it, and numbers carry their names', async ({ page }) => {
  const session = await signIn(page);
  const created = await api(page, session, 'POST', '/api/databases', {
    workspace_id: await personalWorkspaceId(page),
    title: `Trips ${Date.now()}`,
    view: 'board',
  });
  let database = await getDatabase(page, created.id);
  const date = database.properties.find((prop) => prop.type === 'date');
  const status = database.properties.find((prop) => prop.type === 'status');
  database = await api(page, session, 'PATCH', `/api/databases/${created.id}`, {
    properties: [
      ...database.properties,
      { id: 'pkind', name: 'Kind', type: 'select', options: [{ id: 'osolo', name: 'solo', color: 'green' }] },
      { id: 'pdays', name: 'Days', type: 'formula', expression: 'days(prop("Date"))' },
      { id: 'pwork', name: 'Working days', type: 'formula', expression: 'workdays(prop("Date"))' },
      { id: 'pcost', name: 'Cost', type: 'number' },
    ],
  });
  await api(page, session, 'POST', `/api/databases/${created.id}/rows`, {
    title: 'France',
    props: { [status.id]: status.options[0].id, [date.id]: { start: '2027-05-03', end: '2027-05-09' }, pkind: 'osolo', pcost: 146 },
  });
  await page.goto(`/p/${created.id}`);
  const card = page.locator('.db-card', { hasText: 'France' });
  const lines = card.locator('.db-card-prop');
  // A bare number says what it is; a tag or a date speaks for itself. (Of that week
  // in May 2027 only two days are working days: Easter Monday, a day in lieu of
  // 1 May and St George's Day fall in it.)
  await expect(lines).toHaveText(['03.05.2027 → 09.05.2027', 'solo', 'Days7', 'Working days2', 'Cost146']);
  await expect(card.locator('.db-card-prop-name')).toHaveText(['Days', 'Working days', 'Cost']);

  // "Properties": what the cards of this view show. The list stays open.
  await page.locator('.db-control[data-control="properties"]').click();
  const list = page.locator('.db-props');
  await expect(list.locator('.db-rules-title')).toHaveText('Shown on the cards');
  // Not listed: the name, and the property the board is grouped by.
  await expect(list.locator('.db-prop-toggle-name')).toHaveText(['Assignee', 'Date', 'Kind', 'Days', 'Working days', 'Cost']);
  await list.locator('.db-prop-toggle', { hasText: 'Working days' }).click();
  await list.locator('.db-prop-toggle', { hasText: 'Cost' }).click();
  await expect(list).toBeVisible();
  await expect(list.locator('.db-prop-toggle', { hasText: 'Cost' })).toHaveAttribute('aria-checked', 'false');
  await expect(lines).toHaveText(['03.05.2027 → 09.05.2027', 'solo', 'Days7']);
  await page.keyboard.press('Escape');
  await expect(page.locator('.db-control[data-control="properties"]')).toHaveText('2 hidden');
  await expect
    .poll(async () => (await getDatabase(page, created.id)).views.find((view) => view.type === 'board').hidden)
    .toEqual(['pwork', 'pcost']);

  // Each view has its own choice: the table still has every column.
  await page.locator('.db-tab', { hasText: 'Table' }).click();
  await expect(page.locator('.db-th-name')).toHaveText(['Name', 'Status', 'Assignee', 'Date', 'Kind', 'Days', 'Working days', 'Cost']);
  await page.locator('.db-control[data-control="properties"]').click();
  await expect(page.locator('.db-props .db-rules-title')).toHaveText('Shown in this table');
  await page.locator('.db-props .db-prop-toggle', { hasText: 'Assignee' }).click();
  await expect(page.locator('.db-th-name')).toHaveText(['Name', 'Status', 'Date', 'Kind', 'Days', 'Working days', 'Cost']);
  await page.keyboard.press('Escape');

  // Back on the board: still its own two, and "Show all" brings them back.
  await page.locator('.db-tab', { hasText: 'Board' }).click();
  await expect(lines).toHaveText(['03.05.2027 → 09.05.2027', 'solo', 'Days7']);
  await page.locator('.db-control[data-control="properties"]').click();
  await page.locator('.db-props').getByRole('button', { name: 'Hide all' }).click();
  await expect(lines).toHaveCount(0);
  await page.locator('.db-props').getByRole('button', { name: 'Show all' }).click();
  await expect(lines).toHaveCount(5);
  await expect
    .poll(async () => (await getDatabase(page, created.id)).views.find((view) => view.type === 'board').hidden)
    .toEqual([]);
  await page.reload();
  await expect(page.locator('.db-card', { hasText: 'France' }).locator('.db-card-prop')).toHaveCount(5);
});

test('the name of a new account is not treated as the e-mail of whoever creates it', async ({ page }) => {
  await signIn(page, 'admin');
  await page.goto('/');
  await page.locator('.sidebar-footer, .sidebar').getByText('Settings').first().click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: 'Users' }).click();
  await settings.getByRole('button', { name: 'Create user' }).click();
  const username = page.getByRole('dialog', { name: 'Create user' }).getByLabel('Username');
  // Told to the browser and to password managers: nothing to fill in or to offer here.
  await expect(username).toHaveAttribute('type', 'text');
  await expect(username).toHaveAttribute('autocomplete', 'off');
  await expect(username).not.toHaveAttribute('name', /user|mail|login/i);
  for (const attribute of ['data-1p-ignore', 'data-lpignore', 'data-bwignore', 'data-protonpass-ignore']) {
    await expect(username).toHaveAttribute(attribute, 'true');
  }
  await expect(username).toHaveAttribute('data-form-type', 'other');
});
