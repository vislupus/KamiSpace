// Settings: the language of the interface, how dates and numbers are
// written, and deleting an account for good.
import { expect, test } from '@playwright/test';
import { PASSWORD, api, personalWorkspaceId, signIn } from './helpers.js';

const SHOTS = process.env.KAMISPACE_SHOTS || '';
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

/** A person of their own for a test, so the choices of the others stay as they are. */
async function newPerson(browser, prefix) {
  const username = `${prefix}${Date.now()}`;
  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  const admin = await signIn(adminPage, 'admin');
  const user = await api(adminPage, admin, 'POST', '/api/admin/users', { username, password: PASSWORD });
  await adminContext.close();
  return { username, id: user.id };
}

async function openSettings(page, { settings = 'Settings', section }) {
  await page.locator('.workspace-button').click();
  await page.getByRole('menuitem', { name: settings }).click();
  const dialog = page.getByRole('dialog', { name: settings });
  await dialog.getByRole('button', { name: section }).click();
  return dialog;
}

test('the interface can be switched to Bulgarian and back', async ({ page, browser }) => {
  const person = await newPerson(browser, 'lang');
  const session = await signIn(page, person.username);
  const created = await api(page, session, 'POST', '/api/pages', {
    title: 'Notes',
    workspace_id: await personalWorkspaceId(page),
  });
  await page.goto(`/p/${created.id}`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('button', { name: 'Share' })).toBeVisible();

  let settings = await openSettings(page, { section: 'Language & formats' });
  await expect(settings.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true');
  await Promise.all([page.waitForEvent('load'), settings.getByRole('button', { name: 'Български' }).click()]);

  // The page was loaded again, in Bulgarian: top bar, sidebar, menus.
  await expect(page.locator('html')).toHaveAttribute('lang', 'bg');
  await expect(page.getByRole('button', { name: 'Споделяне' })).toBeVisible();
  await expect(page.locator('.sidebar')).toContainText('Моите задачи');
  await expect(page.locator('.sidebar')).toContainText('Кошче');
  await expect(page.locator('.sidebar')).not.toContainText('Recycle bin');

  await page.getByRole('button', { name: 'Меню на страницата' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toContainText('Облик и оформление');
  await expect(menu).toContainText('История на версиите');
  await expect(menu).toContainText('Експортиране като Markdown');
  await shot(page, 'bg-page-menu');
  await page.keyboard.press('Escape');

  // The block menu, with its groups.
  await page.locator('.doc').click();
  await page.keyboard.type('/');
  const slash = page.locator('.slash-menu');
  await expect(slash).toContainText('Основни блокове');
  await expect(slash).toContainText('Списък със задачи');
  await shot(page, 'bg-slash-menu');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  // What was typed is stored before going on (leaving with unsaved text asks first).
  await expect(page.locator('.save-state')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });

  // The choice is stored with the account, so it holds on another device.
  const prefs = (await (await page.request.get('/api/bootstrap')).json()).user.prefs;
  expect(prefs.language).toBe('bg');

  settings = await openSettings(page, { settings: 'Настройки', section: 'Език и формати' });
  await expect(settings.getByRole('button', { name: 'Български' })).toHaveAttribute('aria-pressed', 'true');
  await expect(settings).toContainText('Хиляди');
  await expect(settings).toContainText('Десетични');
  // In Bulgarian the month inside a date is written with a small letter.
  await settings.locator('[data-pref="date_style"]').getByRole('button', { name: '24 декември 2026' }).click();
  await expect(settings.locator('[data-sample="date"]')).toContainText('24 декември 2026');
  await shot(page, 'bg-settings');
  await page.keyboard.press('Escape');

  // After signing out, the sign-in page of this browser stays Bulgarian.
  await page.locator('.workspace-button').click();
  await page.getByRole('menuitem', { name: 'Изход' }).click();
  await expect(page.getByRole('button', { name: 'Вход' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'bg');
  await expect(page.getByLabel('Потребителско име')).toBeVisible();
  await shot(page, 'bg-sign-in');

  // And back to English.
  await signIn(page, person.username);
  await page.goto('/');
  settings = await openSettings(page, { settings: 'Настройки', section: 'Език и формати' });
  await Promise.all([page.waitForEvent('load'), settings.getByRole('button', { name: 'English' }).click()]);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.sidebar')).toContainText('Recycle bin');
});

test('dates and numbers are written the way chosen in the settings', async ({ page, browser }) => {
  const person = await newPerson(browser, 'formats');
  const session = await signIn(page, person.username);
  const created = await api(page, session, 'POST', '/api/databases', {
    workspace_id: await personalWorkspaceId(page),
    title: 'Budget',
    view: 'table',
  });
  const database = await (await page.request.get(`/api/databases/${created.id}`)).json();
  await api(page, session, 'PATCH', `/api/databases/${created.id}`, {
    properties: [...database.properties, { id: 'pamount', name: 'Amount', type: 'number' }, { id: 'pday', name: 'Day', type: 'date' }],
  });
  for (const [title, amount] of [
    ['Small', 9999],
    ['Round', 10000],
    ['Large', 1234567.891],
  ]) {
    await api(page, session, 'POST', `/api/databases/${created.id}/rows`, {
      title,
      props: { pamount: amount, pday: { start: '2026-12-24' } },
    });
  }
  await page.goto(`/p/${created.id}`);
  const cell = (title, column) => page.locator('.db-row', { hasText: title }).locator('.db-cell').nth(column);
  await expect(page.locator('.db-head .db-th-name', { hasText: 'Amount' })).toBeVisible();
  const columns = await page.locator('.db-head .db-th-name').allTextContents();
  const amount = columns.indexOf('Amount');
  const day = columns.indexOf('Day');
  expect(amount).toBeGreaterThan(0);
  expect(day).toBeGreaterThan(0);

  // To begin with: a space from 10 000 on, a decimal comma, dots in dates.
  await expect(cell('Small', amount)).toHaveText('9999');
  await expect(cell('Round', amount)).toHaveText('10 000');
  await expect(cell('Large', amount)).toHaveText('1 234 567,891');
  await expect(cell('Small', day)).toHaveText('24.12.2026');

  const settings = await openSettings(page, { section: 'Language & formats' });
  const choose = (pref, name) => settings.locator(`[data-pref="${pref}"]`).getByRole('button', { name, exact: true }).click();
  const pressed = (pref) => settings.locator(`[data-pref="${pref}"] [aria-pressed="true"]`);
  const sample = settings.locator('[data-sample="number"]');
  await expect(sample).toContainText('9999');
  await expect(sample).toContainText('10 000');

  // A comma between thousands: the decimal sign cannot stay a comma too.
  await choose('thousands', 'Comma');
  await expect(pressed('decimal')).toHaveText('Dot');
  await expect(sample).toContainText('9,999');
  await expect(sample).toContainText('1,234,567.89');
  await choose('date_style', '24/12/2026');
  await expect(settings.locator('[data-sample="date"]')).toContainText('24/12/2026');
  await shot(page, 'formats-settings');
  await page.keyboard.press('Escape');

  // The table behind the settings already shows them the new way.
  await expect(cell('Small', amount)).toHaveText('9,999');
  await expect(cell('Round', amount)).toHaveText('10,000');
  await expect(cell('Large', amount)).toHaveText('1,234,567.891');
  await expect(cell('Small', day)).toHaveText('24/12/2026');
  await shot(page, 'formats-table');

  // Stored with the account: still so after loading the page again.
  await page.reload();
  await expect(cell('Round', amount)).toHaveText('10,000');
  await expect(cell('Small', day)).toHaveText('24/12/2026');

  // Dots between thousands with a decimal comma, and the month in words.
  const again = await openSettings(page, { section: 'Language & formats' });
  await again.locator('[data-pref="thousands"]').getByRole('button', { name: 'Dot', exact: true }).click();
  await expect(again.locator('[data-pref="decimal"] [aria-pressed="true"]')).toHaveText('Comma');
  await again.locator('[data-pref="date_style"]').getByRole('button', { name: '24 December 2026' }).click();
  await again.locator('[data-pref="thousands"]').getByRole('button', { name: 'Nothing', exact: true }).click();
  await again.locator('[data-pref="thousands"]').getByRole('button', { name: 'Dot', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(cell('Large', amount)).toHaveText('1.234.567,891');
  await expect(cell('Small', amount)).toHaveText('9.999');
  await expect(cell('Small', day)).toHaveText('24 December 2026');

  // A number typed with the other decimal sign is still understood.
  await cell('Small', amount).click();
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+A`);
  await page.keyboard.type('12345.5');
  await page.keyboard.press('Enter');
  await expect(cell('Small', amount)).toHaveText('12.345,5');
  // Saved as the number it is (the save may still be on its way).
  await expect
    .poll(async () => {
      const stored = await (await page.request.get(`/api/databases/${created.id}`)).json();
      return stored.rows.find((row) => row.title === 'Small').props.pamount;
    })
    .toBe(12345.5);
});

test('an administrator deletes an account for good; deactivating stays possible', async ({ page, browser }) => {
  const person = await newPerson(browser, 'leaver');
  // The person has a private page of their own.
  const theirContext = await browser.newContext();
  const theirPage = await theirContext.newPage();
  const theirs = await signIn(theirPage, person.username);
  const note = await api(theirPage, theirs, 'POST', '/api/pages', {
    title: 'Private note',
    workspace_id: await personalWorkspaceId(theirPage),
  });

  await signIn(page, 'admin');
  await page.goto('/');
  const settings = await openSettings(page, { section: 'Users' });
  const row = settings.locator('tr', { hasText: person.username });
  await expect(row).toBeVisible();

  // Deactivating is still there, next to deleting.
  await row.getByRole('button', { name: `Manage ${person.username}` }).click();
  await expect(page.getByRole('menuitem', { name: 'Deactivate account' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Delete account…' }).click();

  const dialog = page.getByRole('dialog', { name: `Delete the account “${person.username}”?` });
  await expect(dialog).toContainText('Its private pages are deleted with their files: 1.');
  await expect(dialog).toContainText('A copy of the database is kept before anything is deleted');
  await expect(dialog).toContainText('Type the username to confirm');
  const confirm = dialog.getByRole('button', { name: 'Delete for good' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Username of the account to delete').fill('somebody else');
  await expect(confirm).toBeDisabled();
  await shot(page, 'delete-account');
  await dialog.getByLabel('Username of the account to delete').fill(person.username);
  await expect(confirm).toBeEnabled();
  await confirm.click();

  await expect(page.locator('.toast', { hasText: `The account “${person.username}” was deleted` })).toBeVisible();
  await expect(settings.locator('tr', { hasText: person.username })).toHaveCount(0);

  // The account is gone: its session ended, it cannot sign in, the page is gone.
  expect((await theirPage.request.get('/api/bootstrap')).status()).toBe(401);
  const login = await theirPage.request.post('/api/auth/login', { data: { username: person.username, password: PASSWORD } });
  expect(login.ok()).toBeFalsy();
  expect((await page.request.get(`/api/pages/${note.id}`)).status()).toBe(404);
  await theirContext.close();

  // Nobody can delete their own account from this menu.
  await settings.locator('tr', { hasText: 'admin' }).first().getByRole('button', { name: 'Manage admin' }).click();
  await expect(page.getByRole('menuitem', { name: 'Deactivate account' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Delete account…' })).toHaveCount(0);
});
