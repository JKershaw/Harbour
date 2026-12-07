// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { swimLocalSeed } from '../fixtures/local-harness.js';
import { SELECTORS } from '../helpers.js';

// LIN-4773: the Passage Planner page, its flag and place, and the Passage Runner prompt route are retired. A stored
// `passagePlanner: true` is dropped by the feature-flag filter, and both retired URLs fall through to Express's default
// 404 (the LIN-3912 shape, header-nav.spec.js). The unit witness is tests/unit/passage-retired.test.js.
test('the retired passage URLs 404, and no planner place appears even with the old flag stored (LIN-4773)', async ({ page, seedLocal, localWorkerUrlKey }) => {
  await seedLocal(swimLocalSeed, { features: { roadmap: true, flightCompanion: true, passagePlanner: true } });
  await page.goto(`/workspace/${localWorkerUrlKey}/project`);
  await expect(page.locator(SELECTORS.nav.place('flight-companion'))).toHaveCount(1);
  await expect(page.locator(SELECTORS.nav.place('passage-planner'))).toHaveCount(0);
  expect((await page.request.get(`/workspace/${localWorkerUrlKey}/passage-planner`)).status()).toBe(404);
  expect((await page.request.get('/api/proxy/passage-runner/prompt', { headers: { Authorization: 'Bearer anything' } })).status()).toBe(404);
});
