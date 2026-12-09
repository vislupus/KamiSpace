// The page's text size: what is under the title keeps its distance from it.
import { expect, test } from '@playwright/test';
import { api, doc, personalWorkspaceId, signIn } from './helpers.js';

/** Font size of the title and the gap between it and what follows, in pixels. */
const measure = (page, below) =>
  page.evaluate((selector) => {
    const title = document.querySelector('.page-title');
    const next = document.querySelector(selector);
    return {
      title: parseFloat(getComputedStyle(title).fontSize),
      gap: next.getBoundingClientRect().top - title.getBoundingClientRect().bottom,
    };
  }, below);

test('the room under the title grows with the text, on every kind of page', async ({ page }) => {
  const session = await signIn(page);
  const workspace = await personalWorkspaceId(page);
  const plain = await api(page, session, 'POST', '/api/pages', { title: 'Text', workspace_id: workspace, content: doc('First line') });
  const database = await api(page, session, 'POST', '/api/databases', { workspace_id: workspace, title: 'Events', view: 'board' });
  const row = await api(page, session, 'POST', `/api/databases/${database.id}/rows`, { title: 'A row' });
  const kinds = [
    [plain.id, '.doc > p', 'a page of text'],
    [database.id, '.db-toolbar', 'a database'],
    [row.id, '.row-props', 'a row of a database'],
  ];
  for (const [id, below, name] of kinds) {
    const seen = {};
    for (const size of [16, 24, 32]) {
      await api(page, session, 'PATCH', `/api/pages/${id}`, { text_size: size });
      await page.goto(`/p/${id}`);
      await expect(page.locator(below).first()).toBeVisible();
      seen[size] = await measure(page, below);
    }
    // The title is half as big again, and twice as big: so is the room under it.
    expect(seen[24].title / seen[16].title, name).toBeCloseTo(1.5, 1);
    expect(seen[16].gap, name).toBeGreaterThanOrEqual(10);
    expect(seen[24].gap, name).toBeGreaterThan(seen[16].gap * 1.25);
    expect(seen[32].gap, name).toBeGreaterThan(seen[16].gap * 1.6);
    // Never less, next to the title, than at the ordinary size.
    for (const size of [24, 32]) {
      expect(seen[size].gap / seen[size].title, `${name} at ${size}`).toBeGreaterThan((seen[16].gap / seen[16].title) * 0.8);
    }
  }
});
