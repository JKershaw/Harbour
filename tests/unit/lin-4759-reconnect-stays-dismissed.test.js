// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 item 3), retargeted by LIN-4771: the account page's Reconnect list, the
 * cases tests/unit/lin-4771-reconnect-on-account-page.test.js does not reach. Since LIN-4771 the account page is the
 * one place a workspace to reconnect is listed (the workspace menu neither lists nor counts them).
 *
 * 1. A removal stays removed across devices. Two browsers of one account each see a lost workspace and an edge-held
 *    line; the person dismisses both on the laptop. The phone's account page then lists neither: the edge-held line
 *    because the page reads the account fresh (a removed edge is no line), the lost one because the page skips a lost
 *    entry whose workspace the account has removed and the next reconcile drops it from the lost list.
 * 2. A workspace both on the lost list and held by an edge is listed once.
 * 3. A workspace the session holds is not a line (it opens here), whatever its edge says.
 * 4. A line goes the moment the session holds its workspace again (reconnected), with no reconcile in between.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it, the real `GET /account` and Dismiss of routes/email-auth.js). A framed page
 * (`renderFrame` behind `frameViewerContext`) is the page navigation that runs the reconcile.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-reconnect-stays-dismissed.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { renderFrame, frameViewerContext } from '../../lib/components/frame.js';
import { LOST_WORKSPACES_FIELD } from '../../lib/workspace.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const JSON_ACCEPT = { headers: { Accept: 'application/json' } };

function mountFramedPage(app) {
  app.get('/workspace/:urlKey/page', frameViewerContext, (req, res) => {
    res.send(renderFrame({ place: 'home', urlKey: req.params.urlKey, workspaces: req.session.workspaces }));
  });
  // A test seam: a workspace this session lost to a failed credential, as `removeWorkspace(session, id, 'lost')` records it.
  app.post('/__test/plant-lost', (req, res) => {
    const { workspaceId, urlKey, provider } = req.body;
    req.session[LOST_WORKSPACES_FIELD] = [...(req.session[LOST_WORKSPACES_FIELD] || []), { id: workspaceId, urlKey, provider, name: urlKey }];
    req.session.save(() => res.json({ ok: true }));
  });
}

/** Every Reconnect line's key on the account page, in order (the line's own testid, not its Connect or Dismiss). */
function reconnectKeys(html) {
  return [...html.matchAll(/data-testid="account-home-reconnect-([^"]+)"/g)].map(m => m[1])
    .filter(k => !k.startsWith('go-') && !k.startsWith('dismiss-'));
}

describe('LIN-4759 beat 4 (LIN-4771: on the account page): Reconnect lines stay dismissed, list each workspace once, and leave out held ones', () => {
  let harness;
  let scopeSeq = 0;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountFramedPage }); });
  after(async () => { await harness?.close(); });

  async function signIn(browser, scope, workspaceId) {
    const res = await browser.post('/__test/sign-in', { provider: 'linear', scope, workspaceId, urlKey: workspaceId });
    assert.equal(res.status, 200, res.text.slice(0, 200));
    return JSON.parse((await browser.get('/__test/session', JSON_ACCEPT)).text).accountId;
  }

  /** A page navigation (so a due reconcile runs), then the account page's Reconnect lines. */
  async function accountLines(browser, urlKey) {
    const page = await browser.get(`/workspace/${urlKey}/page`);
    assert.equal(page.status, 200, page.text.slice(0, 200));
    const account = await browser.get('/account');
    assert.equal(account.status, 200, account.text.slice(0, 200));
    return reconnectKeys(account.text);
  }

  test('dismissed on one device, both lines leave the other device\'s account page, and stay gone at its reconciles', async () => {
    const s = harness.stores;
    const scope = `org-two-devices-${++scopeSeq}`;
    const laptop = harness.browser();
    const phone = harness.browser();
    const accountId = await signIn(laptop, scope, 'ws-home-2d');
    assert.equal(await signIn(phone, scope, 'ws-home-2d'), accountId, 'one account, two devices');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-edge-2d');
    await s.workspaceStore.registerWorkspace({ id: 'ws-edge-2d', urlKey: 'edge-2d', provider: 'linear' });
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-lost-2d');
    await s.workspaceStore.registerWorkspace({ id: 'ws-lost-2d', urlKey: 'lost-2d', provider: 'linear' });
    for (const browser of [laptop, phone]) {
      await browser.post('/__test/plant-lost', { workspaceId: 'ws-lost-2d', urlKey: 'lost-2d', provider: 'linear' });
      await browser.post('/__test/reset-reconcile-stamp', {});
    }
    assert.deepEqual((await accountLines(phone, 'ws-home-2d')).sort(), ['edge-2d', 'lost-2d'], 'the phone lists both to start with');
    assert.deepEqual((await accountLines(laptop, 'ws-home-2d')).sort(), ['edge-2d', 'lost-2d'], 'and so does the laptop');

    for (const [workspaceId, urlKey] of [['ws-edge-2d', 'edge-2d'], ['ws-lost-2d', 'lost-2d']]) {
      const res = await laptop.post('/account/workspaces/dismiss', { workspaceId, urlKey }, SAME_ORIGIN);
      assert.equal(res.status, 302, `the laptop dismisses ${urlKey}`);
    }
    assert.deepEqual(await accountLines(laptop, 'ws-home-2d'), [], 'gone from the laptop on its next page');

    assert.deepEqual(await accountLines(phone, 'ws-home-2d'), [], 'gone from the phone\'s account page');
    await phone.post('/__test/reset-reconcile-stamp', {});
    assert.deepEqual(await accountLines(phone, 'ws-home-2d'), [], 'and once its next reconcile runs');
    const phoneSession = JSON.parse((await phone.get('/__test/session', JSON_ACCEPT)).text);
    assert.deepEqual((phoneSession[LOST_WORKSPACES_FIELD] || []).map(e => e.urlKey), [], 'that reconcile took the removed workspace off the phone\'s lost list');

    await phone.post('/__test/reset-reconcile-stamp', {});
    assert.deepEqual(await accountLines(phone, 'ws-home-2d'), [], 'and it stays gone at the reconcile after');
  });

  test('a workspace on the lost list that an edge also holds is listed once', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const accountId = await signIn(browser, `org-both-${++scopeSeq}`, 'ws-home-both');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-both');
    await s.workspaceStore.registerWorkspace({ id: 'ws-both', urlKey: 'both-ws', provider: 'linear' });
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-both', urlKey: 'both-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});

    assert.deepEqual(await accountLines(browser, 'ws-home-both'), ['both-ws'], 'one line for the workspace');
  });

  test('a workspace the session holds is not a line, whatever its edge says', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const accountId = await signIn(browser, `org-held-${++scopeSeq}`, 'ws-held');
    // ws-held is in the session (its own credential); its edge is live with nothing the account could open it with.
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-held');
    await s.workspaceStore.registerWorkspace({ id: 'ws-held', urlKey: 'ws-held', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});

    assert.deepEqual(await accountLines(browser, 'ws-held'), []);
  });

  test('a line goes from the account page the moment the session holds its workspace again', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const scope = `org-readd-${++scopeSeq}`;
    const accountId = await signIn(browser, scope, 'ws-home-readd');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-readd');
    await s.workspaceStore.registerWorkspace({ id: 'ws-readd', urlKey: 'readd-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});
    assert.deepEqual(await accountLines(browser, 'ws-home-readd'), ['readd-ws'], 'the account holds it and nothing opens it');

    // Reconnected (added again) within the minute: no reconcile runs before the next page.
    await browser.post('/__test/sign-in', { provider: 'linear', scope, workspaceId: 'ws-readd', urlKey: 'readd-ws' });
    assert.deepEqual(await accountLines(browser, 'ws-home-readd'), [], 'a workspace the session holds is not one to reconnect');
  });
});
