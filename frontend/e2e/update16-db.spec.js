// Databases: relations and rollups, conditional colours, the gallery, the
// feed with its comments, forms, and the number of comments in the table.
import { expect, test } from '@playwright/test';
import { api, personalWorkspaceId, signIn } from './helpers.js';

const SHOTS = process.env.KAMISPACE_SHOTS || '';
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

let session;

test.beforeEach(async ({ page }) => {
  session = await signIn(page);
});

const getDatabase = async (page, id) => (await page.request.get(`/api/databases/${id}`)).json();

/** A database of its own, filled through the API. `rows`: [name, status name?, extra values?]. */
async function makeDatabase(page, { title, view = 'table', properties = [], rows = [] }) {
  const created = await api(page, session, 'POST', '/api/databases', {
    workspace_id: await personalWorkspaceId(page),
    title,
    view,
  });
  let database = await getDatabase(page, created.id);
  if (properties.length) {
    await api(page, session, 'PATCH', `/api/databases/${created.id}`, {
      properties: [...database.properties, ...properties],
    });
    database = await getDatabase(page, created.id);
  }
  const status = database.properties.find((prop) => prop.type === 'status');
  for (const [name, state, extra = {}] of rows) {
    const option = status.options.find((item) => item.name === state);
    await api(page, session, 'POST', `/api/databases/${created.id}/rows`, {
      title: name,
      props: { ...(option ? { [status.id]: option.id } : {}), ...extra },
    });
  }
  return { ...(await getDatabase(page, created.id)), status };
}

const stored = async (page, id) => getDatabase(page, id);

test('a relation links rows of another database and a rollup sums up their values', async ({ page }) => {
  const stamp = Date.now();
  const projects = await makeDatabase(page, {
    title: `Projects ${stamp}`,
    properties: [{ id: 'pbudget', name: 'Budget', type: 'number' }],
    rows: [
      ['Website', 'Done', { pbudget: 1200 }],
      ['Shop', 'In progress', { pbudget: 12500.5 }],
      ['Archive', 'Not started'],
    ],
  });
  const tasks = await makeDatabase(page, { title: `Tasks ${stamp}`, rows: [['Write texts'], ['Take photos']] });
  await page.goto(`/p/${tasks.id}`);
  await expect(page.locator('.db-row[data-row]')).toHaveCount(2);

  // A relation asks which database it links to.
  await page.locator('.db-th-add').click();
  await page.getByRole('menuitem', { name: /^Relation/ }).click();
  await page.getByRole('menuitem', { name: `Projects ${stamp}` }).click();
  await expect(page.getByRole('textbox', { name: 'Property name' })).toHaveValue(`Projects ${stamp}`);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await stored(page, tasks.id)).properties.some((prop) => prop.type === 'relation')).toBe(true);
  const relation = (await stored(page, tasks.id)).properties.find((prop) => prop.type === 'relation');
  expect(relation.database_id).toBe(projects.id);

  // The cell lists the pages of the other database; two of them are linked.
  const first = page.locator('.db-row[data-row]').first();
  await first.locator(`[data-prop="${relation.id}"]`).click();
  const picker = page.locator('.db-option-editor');
  await expect(picker.locator('.db-option')).toHaveCount(3);
  await picker.getByRole('textbox').fill('sho');
  await expect(picker.locator('.db-option')).toHaveCount(1);
  await picker.locator('.db-option').click();
  await picker.getByRole('textbox').fill('');
  await picker.locator('.db-option', { hasText: 'Website' }).click();
  await shot(page, 'relation-picker');
  await page.keyboard.press('Escape');
  await expect(first.locator(`[data-prop="${relation.id}"] .db-relation`)).toHaveText(['Shop', 'Website']);

  // A rollup: the sum of the budgets of the linked projects.
  await page.locator('.db-th-add').click();
  await page.getByRole('menuitem', { name: /^Rollup/ }).click();
  const rollup = page.locator('.db-rollup-edit');
  await rollup.locator('[data-rollup="target"]').selectOption({ label: 'Budget' });
  await rollup.locator('[data-rollup="aggregate"]').selectOption('sum');
  await shot(page, 'rollup-editor');
  await page.keyboard.press('Escape');
  const rollupId = await expect
    .poll(async () => (await stored(page, tasks.id)).properties.find((prop) => prop.type === 'rollup')?.aggregate)
    .toBe('sum')
    .then(async () => (await stored(page, tasks.id)).properties.find((prop) => prop.type === 'rollup').id);
  // 1200 + 12500.5, written the way the person writes numbers (space, comma).
  await expect(first.locator(`[data-prop="${rollupId}"]`)).toHaveText('13 700,5');
  await expect(page.locator('.db-row[data-row]').nth(1).locator(`[data-prop="${rollupId}"]`)).toHaveText('');
  await shot(page, 'relation-rollup');

  // It can show the values themselves, and it is all there after a reload.
  await page.locator(`[data-header="${rollupId}"]`).click();
  await page.getByRole('menuitem', { name: 'Edit rollup' }).click();
  await page.locator('.db-rollup-edit [data-rollup="target"]').selectOption({ label: 'Status' });
  await page.locator('.db-rollup-edit [data-rollup="aggregate"]').selectOption('show');
  await page.keyboard.press('Escape');
  await expect(first.locator(`[data-prop="${rollupId}"] .db-pill`)).toHaveText(['In progress', 'Done']);
  await expect.poll(async () => (await stored(page, tasks.id)).properties.find((prop) => prop.id === rollupId).aggregate).toBe('show');
  await page.reload();
  await expect(page.locator('.db-row[data-row]').first().locator(`[data-prop="${relation.id}"] .db-relation`)).toHaveText(['Shop', 'Website']);
  await expect(page.locator('.db-row[data-row]').first().locator(`[data-prop="${rollupId}"] .db-pill`)).toHaveText(['In progress', 'Done']);

  // The row's own page shows the relation too, and it can be changed there.
  await page.locator('.db-row[data-row]').first().locator('.db-cell-title').hover();
  await page.locator('.db-row[data-row]').first().locator('.db-open-row').click();
  const peek = page.locator('.peek');
  await expect(peek.locator(`.row-prop-value[data-prop="${relation.id}"] .db-relation`)).toHaveText(['Shop', 'Website']);
});

test('conditional colors paint the rows or the cells that meet a condition', async ({ page }) => {
  const database = await makeDatabase(page, {
    title: `Colors ${Date.now()}`,
    rows: [
      ['One', 'Done'],
      ['Two', 'In progress'],
      ['Three', 'Done'],
    ],
  });
  await page.goto(`/p/${database.id}`);
  await expect(page.locator('.db-row[data-row]')).toHaveCount(3);
  await page.locator('[data-control="colors"]').click();
  await page.getByRole('button', { name: 'New color setting' }).click();
  await page.getByRole('menuitem', { name: 'Status' }).click();
  const rule = page.locator('.db-color-rule');
  await rule.getByLabel('Value').selectOption({ label: 'Done' });
  await expect(page.locator('.db-row[data-tint]')).toHaveCount(2);
  const color = await page.locator('.db-row[data-tint]').first().getAttribute('data-tint');
  await rule.getByRole('button', { name: 'Color', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Green' }).click();
  await expect(page.locator('.db-row[data-tint="green"]')).toHaveCount(2);
  expect(color).not.toBe('green');
  await shot(page, 'conditional-color');

  // Only the cell of the property the rule is about.
  await rule.getByLabel('What is colored').selectOption('cell');
  await expect(page.locator('.db-row[data-tint]')).toHaveCount(0);
  await expect(page.locator(`.db-cell[data-tint="green"][data-prop="${database.status.id}"]`)).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-control="colors"]')).toContainText('1');
  await expect
    .poll(async () => (await stored(page, database.id)).views[0].colors)
    .toEqual([{ property: database.status.id, op: 'is', value: database.status.options.find((o) => o.name === 'Done').id, color: 'green', scope: 'cell' }]);
  await page.reload();
  await expect(page.locator('.db-cell[data-tint="green"]')).toHaveCount(2);
});

test('a gallery shows the rows as cards and adds pages', async ({ page }) => {
  const database = await makeDatabase(page, {
    title: `Gallery ${Date.now()}`,
    rows: [
      ['Sofia', 'Done'],
      ['Plovdiv', 'In progress'],
    ],
  });
  await page.goto(`/p/${database.id}`);
  await page.getByRole('button', { name: 'Add a view' }).click();
  await page.getByRole('menuitem', { name: /^Gallery/ }).click();
  const cards = page.locator('.db-gallery-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first().locator('.db-card-title')).toHaveText('Sofia');
  await expect(cards.first().locator('.db-pill')).toHaveText('Done');
  await expect(cards.first().locator('.db-gallery-cover')).toBeVisible();

  // The size of the cards and what their upper part shows belong to the view.
  await page.locator('[data-control="view"]').click();
  await page.getByRole('menuitem', { name: 'Card size' }).hover();
  await page.getByRole('menuitem', { name: 'Large' }).click();
  await expect(page.locator('.db-gallery')).toHaveClass(/is-large/);
  await page.locator('[data-control="view"]').click();
  await page.getByRole('menuitem', { name: 'Card preview' }).hover();
  await page.getByRole('menuitem', { name: 'None' }).click();
  await expect(page.locator('.db-gallery-cover')).toHaveCount(0);
  await expect
    .poll(async () => {
      const view = (await stored(page, database.id)).views.find((item) => item.type === 'gallery');
      return [view?.size, view?.preview];
    })
    .toEqual(['large', 'none']);

  // "New page" adds a card and its name is typed at once.
  await page.locator('.db-gallery-new').click();
  await expect(page.locator('.db-inline-input')).toBeFocused();
  await page.keyboard.type('Varna');
  await page.keyboard.press('Enter');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(2).locator('.db-card-title')).toHaveText('Varna');
  await shot(page, 'gallery');

  // A card opens the page beside the database.
  await cards.first().click();
  await expect(page.locator('.peek .page-title')).toHaveValue('Sofia');
});

test('a feed shows the pages as posts with their text and their comments', async ({ page }) => {
  const database = await makeDatabase(page, { title: `Feed ${Date.now()}`, rows: [['Old news', 'Done'], ['Fresh news', 'In progress']] });
  const fresh = database.rows.find((row) => row.title === 'Fresh news');
  await api(page, session, 'PUT', `/api/pages/${fresh.id}/content`, {
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The first lines of the page are shown in the feed.' }] }] },
    base_revision: 1,
  });
  await page.goto(`/p/${database.id}`);
  await page.getByRole('button', { name: 'Add a view' }).click();
  await page.getByRole('menuitem', { name: /^Feed/ }).click();
  const posts = page.locator('.db-post');
  await expect(posts).toHaveCount(2);
  // The newest page comes first.
  await expect(posts.locator('.db-post-title')).toHaveText(['Fresh news', 'Old news']);
  await expect(posts.first().locator('.db-post-author')).toHaveText('alice');
  await expect(posts.first().locator('.db-post-excerpt')).toHaveText('The first lines of the page are shown in the feed.');

  // A comment is written right in the feed.
  await posts.first().locator('.db-post-action').click();
  const composer = posts.first().getByRole('textbox', { name: 'Add a comment…' });
  await composer.fill('Looks good to me');
  await composer.press('Enter');
  await expect(posts.first().locator('.comment-body')).toHaveText('Looks good to me');
  await expect(posts.first().locator('.db-post-action')).toHaveText('1 comment');
  await composer.fill('One more thing');
  await composer.press('Enter');
  await expect(posts.first().locator('.db-post-action')).toHaveText('2 comments');
  await shot(page, 'feed');

  // The table shows how many open comments a row has.
  await page.getByRole('tab', { name: 'Table' }).click();
  const row = page.locator(`.db-row[data-row="${fresh.id}"]`);
  await expect(row.locator('.db-row-comments')).toHaveText('2');
  await expect(page.locator('.db-row-comments')).toHaveCount(1);
  await shot(page, 'table-comments');
});

test('a form is built from the properties and its answers become rows', async ({ page, browser }) => {
  const database = await makeDatabase(page, { title: `Orders ${Date.now()}`, properties: [{ id: 'pqty', name: 'Quantity', type: 'number' }] });
  await page.goto(`/p/${database.id}`);
  await page.getByRole('button', { name: 'Add a view' }).click();
  await page.getByRole('menuitem', { name: /^Form/ }).click();

  // The builder: a title, a description and a question for every property.
  const builder = page.locator('.db-form.is-builder');
  await expect(builder.locator('.db-form-question')).toHaveCount(5);
  await builder.getByRole('textbox', { name: 'Form title' }).fill('Order something');
  await builder.getByRole('textbox', { name: 'Form description' }).fill('We deliver on Fridays.');
  const question = (name) => builder.locator('.db-form-question', { has: page.locator('.db-form-question-name', { hasText: name }) });
  await question('Quantity').getByRole('switch', { name: 'Required' }).click();
  await question('Quantity').getByRole('textbox').fill('How many pieces');
  await question('Assignee').getByRole('button', { name: 'Remove the question' }).click();
  await question('Date').getByRole('button', { name: 'Remove the question' }).click();
  await expect(builder.locator('.db-form-question')).toHaveCount(3);
  await question('Quantity').getByRole('button', { name: 'Move up' }).click();
  await expect(builder.locator('.db-form-question-name')).toHaveText([/^Name/, /^Quantity/, /^Status/]);
  await shot(page, 'form-builder');
  await expect
    .poll(async () => (await stored(page, database.id)).views.find((view) => view.type === 'form')?.form)
    .toEqual({
      title: 'Order something',
      description: 'We deliver on Fridays.',
      questions: [
        { property: 'title', required: true, description: '' },
        { property: 'pqty', required: true, description: 'How many pieces' },
        { property: database.status.id, required: false, description: '' },
      ],
    });
  const formView = (await stored(page, database.id)).views.find((view) => view.type === 'form');

  // The preview is the form as it is filled in; what is required is checked.
  await builder.locator('[data-form="preview"]').click();
  const form = page.locator('.db-form-sheet');
  await expect(form.locator('.db-form-heading')).toHaveText('Order something');
  await expect(form.locator('.db-form-intro')).toHaveText('We deliver on Fridays.');
  await expect(form.locator('.db-form-help')).toHaveText('How many pieces');
  await form.getByRole('button', { name: 'Submit' }).click();
  await expect(form.locator('.db-form-error:visible')).toHaveText(['This question needs an answer', 'This question needs an answer']);
  await form.getByRole('textbox', { name: 'Name' }).fill('Ten chairs');
  await form.getByRole('textbox', { name: 'Quantity' }).fill('10,5');
  await form.getByRole('radio', { name: 'In progress' }).click();
  await shot(page, 'form-fill');
  await form.getByRole('button', { name: 'Submit' }).click();
  await expect(page.locator('.db-form-done')).toContainText('Your answer was recorded');
  await shot(page, 'form-done');
  await expect
    .poll(async () => (await stored(page, database.id)).rows.map((row) => [row.title, row.props.pqty]))
    .toEqual([['Ten chairs', 10.5]]);
  await page.getByRole('tab', { name: 'Table' }).click();
  await expect(page.locator('.db-row[data-row] .db-cell-title .db-text')).toHaveText(['Ten chairs']);

  // Someone who can only read the database fills in the form through its link.
  const context = await browser.newContext();
  const bobPage = await context.newPage();
  const bob = await signIn(bobPage, 'bob');
  await api(page, session, 'PUT', `/api/pages/${database.id}/shares/${bob.user.id}`, { role: 'viewer' });
  await bobPage.goto(`/p/${database.id}?form=${formView.id}`);
  const bobForm = bobPage.locator('.db-form-sheet');
  await expect(bobForm.locator('.db-form-heading')).toHaveText('Order something');
  await expect(bobPage.locator('.db-toolbar')).toBeHidden();
  await expect(bobPage.locator('.db-form-bar')).toHaveCount(0);
  await bobForm.getByRole('textbox', { name: 'Name' }).fill('Two tables');
  await bobForm.getByRole('textbox', { name: 'Quantity' }).fill('2');
  await bobForm.getByRole('button', { name: 'Submit' }).click();
  await expect(bobPage.locator('.db-form-done')).toBeVisible();
  await expect
    .poll(async () => (await stored(page, database.id)).rows.map((row) => row.title))
    .toEqual(['Ten chairs', 'Two tables']);
  await context.close();
});

test('a database page uses the whole width, or the width it always had', async ({ page }) => {
  // A wide screen, where the two differ.
  await page.setViewportSize({ width: 2000, height: 900 });
  const database = await makeDatabase(page, { title: `Wide ${Date.now()}`, rows: [['A row']] });
  await page.goto(`/p/${database.id}`);
  await expect(page.locator('.db-row[data-row]')).toHaveCount(1);
  const width = async () => Math.round((await page.locator('.db').boundingBox()).width);
  expect(await width()).toBeGreaterThan(1550);
  await shot(page, 'database-wide');
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Appearance & layout' }).click();
  await page.locator('.appearance').getByRole('switch', { name: 'Full width' }).click();
  // Switched off it is as before: room for the columns, up to 1500 px, not
  // the narrow column of a text page.
  await expect.poll(width).toBeLessThanOrEqual(1500);
  expect(await width()).toBeGreaterThan(1300);
  await shot(page, 'database-narrow');
  await expect.poll(async () => (await api(page, session, 'GET', `/api/pages/${database.id}`)).full_width).toBe(false);
});
