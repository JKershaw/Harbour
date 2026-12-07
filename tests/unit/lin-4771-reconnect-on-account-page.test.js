// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4771: workspaces that need reconnecting live beside adding a workspace, and can be dismissed there.
 *
 * The workspace menu is for moving between workspaces: it neither lists nor counts workspaces to reconnect (LIN-4759
 * put a Needs reconnecting list and an "N to reconnect" count there; this takes both out). The account page (`/account`)
 * is the one list: its Reconnect section (`#reconnect`) sits directly above Add a workspace, and each line has its own
 * Dismiss (and Connect, where the provider has a sign-in). A workspace on the session's lost list (a credential failed
 * while its connection stayed, lib/workspace.js `lostWorkspaces`) and an edge-held line (a live account-workspace edge
 * with nothing to open it with, read fresh by `accountPageView`, lib/account-workspace-restore.js) are both listed.
 * After Dismiss (`POST /account/workspaces/dismiss`) the line is gone on the next page, and stays gone when the next
 * reconcile runs (a removal stays removed).
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it, the real `GET /account` and Dismiss of routes/email-auth.js). The framed page
 * is the frame itself (`renderFrame`) behind `frameViewerContext`, called the way the page routes call it.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4771-reconnect-on-account-page.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { renderFrame, frameViewerContext } from '../../lib/components/frame.js';
import { LOST_WORKSPACES_FIELD } from '../../lib/workspace.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };

function mountFramedPage(app) {
  app.get('/workspace/:urlKey/page', frameViewerContext, (req, res) => {
    res.send(renderFrame({ place: 'home', urlKey: req.params.urlKey, workspaces: req.session.workspaces }));
  });
  // A test seam: a workspace this session lost to a failed credential, as `removeWorkspace(session, id, 'lost')` records it.
  app.post('/__test/plant-lost', (req, res) => {
    const { workspaceId, urlKey, provider, name } = req.body;
    req.session[LOST_WORKSPACES_FIELD] = [...(req.session[LOST_WORKSPACES_FIELD] || []), { id: workspaceId, urlKey, provider, name: name === undefined ? urlKey : name }];
    req.session.save(() => res.json({ ok: true }));
  });
}

/** The workspace menu of a framed page: from the toggle to the end of the menu. */
function menuOf(html) {
  const start = html.indexOf('data-testid="rail-workspace-toggle"');
  const end = html.indexOf('data-testid="rail-search"');
  assert.ok(start >= 0 && end > start, 'the page draws the workspace menu');
  return html.slice(start, end);
}

/** Every Reconnect line's key on the account page, in order (the line's own testid, not its Connect or Dismiss). */
function reconnectKeys(html) {
  return [...html.matchAll(/data-testid="account-home-reconnect-([^"]+)"/g)].map(m => m[1])
    .filter(k => !k.startsWith('go-') && !k.startsWith('dismiss-'));
}

/** Anything in a menu that says a workspace needs reconnecting, as LIN-4759 drew it. */
function assertMenuSaysNothingOfReconnecting(menu, where) {
  assert.doesNotMatch(menu, /rail-reconnect/, `${where}: no reconnect list, line or count in the menu`);
  assert.doesNotMatch(menu, /to reconnect/i, `${where}: the button counts nothing to reconnect`);
  assert.doesNotMatch(menu, /Needs reconnecting/i, `${where}: no Needs reconnecting heading`);
  assert.doesNotMatch(menu, /#reconnect/, `${where}: nothing in the menu links to the Reconnect section`);
}

describe('LIN-4771: workspaces to reconnect are listed on the account page, beside adding one, not in the workspace menu', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountFramedPage }); });
  after(async () => { await harness?.close(); });

  /** A signed-in browser holding ws-live, with one lost workspace and one edge-held Reconnect line. */
  async function browserNeedingTwoReconnects() {
    const s = harness.stores;
    const browser = harness.browser();
    const signIn = await browser.post('/__test/sign-in', { provider: 'linear', scope: 'org-live', workspaceId: 'ws-live', urlKey: 'ws-live' });
    assert.equal(signIn.status, 200, signIn.text.slice(0, 200));
    const { accountId } = JSON.parse((await browser.get('/__test/session', { headers: { Accept: 'application/json' } })).text);
    // An edge and its registry row, and no Connection naming it: the account holds it, nothing opens it.
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-edge');
    await s.workspaceStore.registerWorkspace({ id: 'ws-edge', urlKey: 'edge-ws', provider: 'linear' });
    // Lost by this session to a failed credential (its edge stays live).
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-lost');
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-lost', urlKey: 'lost-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});
    return browser;
  }

  test('the menu neither lists nor counts them; the account page lists both, each with Dismiss, above Add a workspace', async () => {
    const browser = await browserNeedingTwoReconnects();
    const page = await browser.get('/workspace/ws-live/page');
    assert.equal(page.status, 200);
    assertMenuSaysNothingOfReconnecting(menuOf(page.text), 'with a lost and an edge-held workspace');
    // Only the switch rows and the one Add row: the menu is for moving between workspaces.
    assert.match(menuOf(page.text), /data-testid="rail-workspace-ws-live"/);
    assert.match(menuOf(page.text), /data-testid="rail-workspace-add"/);

    // The same page after a reconcile has run (the reconcile used to write lines onto the session for the menu).
    const again = menuOf((await browser.get('/workspace/ws-live/page')).text);
    assertMenuSaysNothingOfReconnecting(again, 'after the reconcile');

    const account = await browser.get('/account');
    assert.equal(account.status, 200);
    assert.deepEqual(reconnectKeys(account.text).sort(), ['edge-ws', 'lost-ws'], 'the account page lists both, once each');
    for (const urlKey of ['lost-ws', 'edge-ws']) {
      assert.match(account.text, new RegExp(`data-testid="account-home-reconnect-dismiss-${urlKey}"`), `${urlKey} can be dismissed right there`);
    }
    const reconnectAt = account.text.indexOf('id="reconnect"');
    const addAt = account.text.indexOf('id="add-workspace"');
    assert.ok(reconnectAt >= 0, 'the Reconnect section keeps its anchor');
    assert.ok(addAt > reconnectAt, 'the Reconnect section sits beside (directly above) Add a workspace');
  });

  test('after Dismiss on the account page, each line is gone on the next page, and stays gone after the next reconcile', async () => {
    const browser = await browserNeedingTwoReconnects();
    assert.deepEqual(reconnectKeys((await browser.get('/account')).text).sort(), ['edge-ws', 'lost-ws'], 'both lines to start with');

    const edge = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-edge', urlKey: 'edge-ws' }, SAME_ORIGIN);
    assert.equal(edge.status, 302);
    assert.equal(edge.location, '/account', 'back to the list it was dismissed from');
    assert.deepEqual(reconnectKeys((await browser.get('/account')).text), ['lost-ws'], 'the dismissed edge-held line is gone; the other stays');

    const lost = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-lost', urlKey: 'lost-ws' }, SAME_ORIGIN);
    assert.equal(lost.status, 302);
    const afterBoth = (await browser.get('/account')).text;
    assert.deepEqual(reconnectKeys(afterBoth), [], 'the dismissed lost line is gone on the next page');
    assert.doesNotMatch(afterBoth, /id="reconnect"/, 'no lines, no section');

    await browser.post('/__test/reset-reconcile-stamp', {});
    await browser.get('/workspace/ws-live/page'); // a page navigation: the reconcile runs
    assert.deepEqual(reconnectKeys((await browser.get('/account')).text), [], 'a dismissed line does not come back when the next reconcile runs');
  });

  test('a Reconnect line whose workspace name is only spaces reads as its urlKey (LIN-4736: one label, workspaceLabel)', async () => {
    const browser = await browserNeedingTwoReconnects();
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-blank', urlKey: 'acme', provider: 'linear', name: '  ' });
    const account = (await browser.get('/account')).text;
    const row = account.match(/data-testid="account-home-reconnect-acme"[^>]*>\s*<span class="settings-row-label">([^<]*)</);
    assert.ok(row, 'the account page lists acme to reconnect');
    assert.equal(row[1].trim(), 'Reconnect acme');
  });
});
