// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4771: Dismiss works for a session with workspaces and no account (a PAT session, dev only).
 *
 * `GET /account` answers such a session (LIN-4705) and its Reconnect section draws Dismiss on each of the session's
 * lost lines. Before this, `POST /account/workspaces/dismiss` sent any session with no account to `/` before doing
 * anything, so the button did nothing and the line stayed; once the workspace menu stopped listing these lines
 * (LIN-4771), the account page is the only place to clear one, so "a dismissed workspace stays gone" needed this.
 *
 * With no account there is nothing of an account's to undo: no edge to mark, no owner credential, artifact or
 * Connection to release. The route only takes the line off the session's lost list, after the same refusals as for an
 * account (cross-site 403, nothing named 400, a held workspace 409), and a session with neither an account nor a
 * workspace still goes to `/`. The account-side stores are spied on: none is called.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted, the real `GET /account` and Dismiss of routes/email-auth.js).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4771-dismiss-without-account.test.js
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { LOST_WORKSPACES_FIELD } from '../../lib/workspace.js';
import { isSignedIn } from '../../lib/public-routes.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const CROSS_SITE = { headers: { 'Sec-Fetch-Site': 'cross-site' } };
const JSON_ACCEPT = { headers: { Accept: 'application/json' } };

function mountSeams(app) {
  // A test seam: a workspace this session lost to a failed credential, as `removeWorkspace(session, id, 'lost')` records it.
  app.post('/__test/plant-lost', (req, res) => {
    const { workspaceId, urlKey, provider } = req.body;
    req.session[LOST_WORKSPACES_FIELD] = [...(req.session[LOST_WORKSPACES_FIELD] || []), { id: workspaceId, urlKey, provider, name: urlKey }];
    req.session.save(() => res.json({ ok: true }));
  });
}

/** Every Reconnect line's key on the account page (the line's own testid, not its Connect or Dismiss). */
function reconnectKeys(html) {
  return [...html.matchAll(/data-testid="account-home-reconnect-([^"]+)"/g)].map(m => m[1])
    .filter(k => !k.startsWith('go-') && !k.startsWith('dismiss-'));
}

describe('LIN-4771: Dismiss on the account page works for a session with workspaces and no account', () => {
  let harness;
  const calls = [];
  before(async () => {
    const spy = (name) => async () => { calls.push(name); };
    harness = await startEmailAuthHarness({
      restore: true,
      mount: mountSeams,
      emailRoutes: { revokeWorkspaceArtifacts: spy('revokeWorkspaceArtifacts'), evictWorkspaceToken: (...args) => { calls.push('evictWorkspaceToken'); return args; } },
    });
    // The account-side steps of Dismiss, spied on the very store instances the router holds.
    const s = harness.stores;
    for (const [store, method] of [
      [s.accountWorkspaceStore, 'markRemovedForGroup'],
      [s.ownerCredentialStore, 'deleteAll'],
      [s.connectionStore, 'removeReferent'],
      [s.connectionStore, 'deleteIfUnreferenced'],
      [s.connectionStore, 'deleteConnection'],
      [s.workspaceRestore, 'readAccountWorkspaces'],
    ]) {
      assert.equal(typeof store[method], 'function', `${method} is a real method to spy on`);
      const real = store[method].bind(store);
      store[method] = async (...args) => { calls.push(method); return real(...args); };
    }
  });
  after(async () => { await harness?.close(); });
  beforeEach(() => { calls.length = 0; });

  /** A browser holding one workspace and no account, with one lost line. */
  async function noAccountBrowserWithLostLine() {
    const browser = harness.browser();
    await browser.post('/__test/plant-workspaces', { workspaceId: 'ws-pat', urlKey: 'pat-ws' });
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-gone', urlKey: 'gone-ws', provider: 'linear' });
    const session = JSON.parse((await browser.get('/__test/session', JSON_ACCEPT)).text);
    assert.equal(session.accountId, undefined, 'the session has no account');
    return browser;
  }

  test('the line is listed with Dismiss, Dismiss takes it off, and the next account page no longer lists it', async () => {
    const browser = await noAccountBrowserWithLostLine();
    const before = await browser.get('/account');
    assert.equal(before.status, 200);
    assert.deepEqual(reconnectKeys(before.text), ['gone-ws'], 'the account page lists the lost line');
    assert.match(before.text, /data-testid="account-home-reconnect-dismiss-gone-ws"/, 'with its Dismiss');

    const res = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-gone', urlKey: 'gone-ws' }, SAME_ORIGIN);
    assert.equal(res.status, 302);
    assert.equal(res.location, '/account', 'back to the account page, not signed out to /');

    const after = await browser.get('/account');
    assert.equal(after.status, 200);
    assert.deepEqual(reconnectKeys(after.text), [], 'the dismissed line stays gone');
    const session = JSON.parse((await browser.get('/__test/session', JSON_ACCEPT)).text);
    assert.deepEqual(session[LOST_WORKSPACES_FIELD] || [], [], 'it left the session\'s lost list');
    assert.deepEqual(session.workspaces.map(w => w.urlKey), ['pat-ws'], 'the workspace the session holds is untouched');
    assert.deepEqual(calls, [], 'no account-side step ran: no edge mark, credential delete, artifact revoke, eviction or account read');
  });

  test('naming it by urlKey alone clears it too', async () => {
    const browser = await noAccountBrowserWithLostLine();
    const res = await browser.post('/account/workspaces/dismiss', { urlKey: 'gone-ws' }, SAME_ORIGIN);
    assert.equal(res.status, 302);
    assert.deepEqual(reconnectKeys((await browser.get('/account')).text), []);
    assert.deepEqual(calls, []);
  });

  test('a cross-site Dismiss is still refused, and changes nothing', async () => {
    const browser = await noAccountBrowserWithLostLine();
    const res = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-gone', urlKey: 'gone-ws' }, CROSS_SITE);
    assert.equal(res.status, 403);
    assert.deepEqual(reconnectKeys((await browser.get('/account')).text), ['gone-ws'], 'the line is still there');
    assert.deepEqual(calls, []);
  });

  test('naming nothing is still a 400, and naming a workspace the session holds is still a 409', async () => {
    const browser = await noAccountBrowserWithLostLine();
    const none = await browser.post('/account/workspaces/dismiss', {}, SAME_ORIGIN);
    assert.equal(none.status, 400);
    const held = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-pat', urlKey: 'pat-ws' }, SAME_ORIGIN);
    assert.equal(held.status, 409, 'removing a held workspace is Settings › Sources, not Dismiss');
    const session = JSON.parse((await browser.get('/__test/session', JSON_ACCEPT)).text);
    assert.deepEqual(session.workspaces.map(w => w.urlKey), ['pat-ws'], 'the held workspace stays');
    assert.deepEqual(session[LOST_WORKSPACES_FIELD].map(e => e.urlKey), ['gone-ws'], 'and so does the lost line');
    assert.deepEqual(calls, []);
  });

  test('a session with neither an account nor a workspace is still sent to /, as GET /account sends it', async () => {
    const browser = harness.browser();
    await browser.get('/__test/session', JSON_ACCEPT); // a session row with nothing in it
    const res = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-x', urlKey: 'x' }, SAME_ORIGIN);
    assert.equal(res.status, 302);
    assert.equal(res.location, '/');
    assert.equal((await browser.get('/account')).location, '/', 'the page agrees');
    assert.deepEqual(calls, []);
  });
});

describe('LIN-4771: the account page and its controls admit by the signed-in gate predicate', () => {
  test('an account, or workspaces with no account, is admitted; neither is not', () => {
    assert.equal(isSignedIn({ accountId: 'A' }), true);
    assert.equal(isSignedIn({ accountId: 'A', workspaces: [] }), true);
    assert.equal(isSignedIn({ workspaces: [{ id: 'w', urlKey: 'w' }] }), true);
    assert.equal(isSignedIn({ workspaces: [] }), false);
    assert.equal(isSignedIn({ workspaces: 'w' }), false);
    assert.equal(isSignedIn({}), false);
    assert.equal(isSignedIn(undefined), false);
  });
});
