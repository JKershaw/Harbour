// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4772: a workspace is shown by the name you recognise wherever it appears, on every device.
 *
 * The cause: a workspace's name was dropped when it was stored, not when it was drawn. Every bind records the
 * workspace's urlKey registry row (`recordWorkspace`, lib/workspace-registry.js), and the row held no name, so the
 * account restore (lib/account-workspace-restore.js) rebuilt every entry on another device with `name: urlKey`: a
 * GitHub workspace read `harbour-app` on the laptop that connected it and `gh-harbour-app-1a2b3c` on the phone. The
 * account page's Reconnect lines were named the same way, or by the raw workspaceId with no row.
 *
 * The fix keeps the name on the registry row and reads it back; a fresh GitHub workspace whose row predates that is
 * named by the repo its Connection is scoped to; the reconcile corrects entries already restored as their key and
 * heals unnamed rows from a device that knows the name.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it), the real `recordWorkspace` every bind calls, and the real `GET /account`.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4772-workspace-name-kept.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { startEmailAuthHarness, tokenFromOutbox } from '../fixtures/email-auth-harness.js';
import { recordWorkspace } from '../../lib/workspace-registry.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { createWorkspaceRestore, restoredName, accountPageViewOf } from '../../lib/account-workspace-restore.js';
import { createAccountReferentReader } from '../../lib/connection-credential.js';
import { removeWorkspace, lostWorkspaces, LOST_WORKSPACES_FIELD, WORKSPACE_NAME_MAX } from '../../lib/workspace.js';

const HOUR = 3600_000;
const FRESH_ID = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
const QUIET = { log() {} };

async function sessionOf(browser) {
  const res = await browser.get('/__test/session', { headers: { Accept: 'application/json' } });
  return JSON.parse(res.text);
}

async function emailAccount(stores, email) {
  const account = await stores.accountStore.createAccount();
  await stores.accountStore.linkIdentity(account._id, 'email', email);
  return account._id;
}

/** Sign in by email through the real send and confirm routes (a new device). */
async function signInByEmail(harness, email) {
  const browser = harness.browser();
  await browser.requestLink(email);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  const res = await browser.confirm(t, nonce);
  assert.equal(res.status, 302, `confirm redirects: ${res.text.slice(0, 200)}`);
  return browser;
}

/**
 * Device A connects a workspace as a bind does: the account's edge, the registry row through the real
 * `recordWorkspace` (given the whole session workspace, name included), and a Connection naming its urlKey.
 * `name: undefined` with `oldRow` writes the row the way it was written before LIN-4772 (no name).
 */
async function connect(stores, accountId, { id, name, urlKey, provider, scope, oldRow = false }) {
  await stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, id);
  if (oldRow) await stores.workspaceStore.registerWorkspace({ id, urlKey, provider });
  else await recordWorkspace(stores.workspaceStore, { id, name, urlKey, provider, accessToken: 'TOKEN-CANARY' }, { logger: QUIET });
  if (provider === 'local') return;
  const credentials = provider === 'jira'
    ? { token: `tok-${urlKey}`, tokenExpiresAt: Date.now() + HOUR, authType: 'oauth', cloudId: `cloud-${urlKey}` }
    : { token: `tok-${urlKey}`, tokenExpiresAt: Date.now() + HOUR };
  assert.ok(await stores.connectionStore.link(accountId, provider, scope, credentials, { urlKey, provider, scope }));
}

/** The label of each workspace row on the account page, by urlKey. */
function accountLabels(html) {
  const out = {};
  for (const m of html.matchAll(/data-testid="account-home-workspace-([^"]+)"[^>]*>([^<]*)</g)) out[m[1]] = m[2].trim();
  return out;
}

/** The label of each Reconnect line on the account page, by its key. */
function reconnectLabels(html) {
  const out = {};
  for (const m of html.matchAll(/data-testid="account-home-reconnect-([^"]+)"[^>]*>\s*<span class="settings-row-label">([^<]*)</g)) {
    if (!m[1].startsWith('go-') && !m[1].startsWith('dismiss-')) out[m[1]] = m[2].trim();
  }
  return out;
}

const nameOf = (session, urlKey) => session.workspaces.find(w => w.urlKey === urlKey)?.name;

describe('LIN-4772: a workspace keeps its name on every device', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true }); });
  after(async () => { await harness?.close(); });

  test('a GitHub, Jira, Linear and local workspace connected on one device show their names on another, and on /account', async () => {
    const s = harness.stores;
    const email = 'named-everywhere@x.io';
    const A = await emailAccount(s, email);
    await connect(s, A, { id: FRESH_ID, name: 'harbour-app', urlKey: 'gh-harbour-app-1a2b3c', provider: 'github', scope: 'acme/harbour-app' });
    await connect(s, A, { id: 'github:98765432', name: 'octo-john', urlKey: 'gh-98765432', provider: 'github', scope: 'octo-john/site' });
    await connect(s, A, { id: 'jira-ws', name: 'Acme Jira', urlKey: 'jira-cloud1-a1b2c3', provider: 'jira', scope: 'cloud-1' });
    await connect(s, A, { id: 'org-acme', name: 'Acme Inc', urlKey: 'acme', provider: 'linear', scope: 'org-acme' });
    await connect(s, A, { id: 'local-ws', name: 'Side Project', urlKey: 'side-project-9f8e', provider: 'local' });

    const phone = await signInByEmail(harness, email);
    const session = await sessionOf(phone);
    assert.equal(nameOf(session, 'gh-harbour-app-1a2b3c'), 'harbour-app');
    assert.equal(nameOf(session, 'gh-98765432'), 'octo-john', 'the account container keeps the login it was named for');
    assert.equal(nameOf(session, 'jira-cloud1-a1b2c3'), 'Acme Jira');
    assert.equal(nameOf(session, 'acme'), 'Acme Inc');
    assert.equal(nameOf(session, 'side-project-9f8e'), 'Side Project');

    const labels = accountLabels((await phone.get('/account')).text);
    assert.deepEqual(labels, {
      'gh-harbour-app-1a2b3c': 'harbour-app', 'gh-98765432': 'octo-john', 'jira-cloud1-a1b2c3': 'Acme Jira',
      acme: 'Acme Inc', 'side-project-9f8e': 'Side Project',
    });
    const row = await s.workspaceStore.getRegistryEntry('gh-harbour-app-1a2b3c');
    assert.equal(row.name, 'harbour-app', 'the name is kept with the account\'s record');
    assert.ok(!JSON.stringify(row).includes('TOKEN-CANARY'), 'nothing but the named fields reaches the row');
  });

  test('a row from before this change: a fresh GitHub workspace is named by its repo, a container by its binding\'s owner; Jira keeps the key', async () => {
    const s = harness.stores;
    const email = 'old-rows@x.io';
    const A = await emailAccount(s, email);
    await connect(s, A, { id: FRESH_ID.replace('3f2b', '4f2b'), urlKey: 'gh-harbour-app-4d5e6f', provider: 'github', scope: 'acme/harbour-app', oldRow: true });
    await connect(s, A, { id: 'github:1111', urlKey: 'gh-1111', provider: 'github', scope: 'octo/site', oldRow: true });
    await connect(s, A, { id: 'jira-old', urlKey: 'jira-cloud2-d4e5f6', provider: 'jira', scope: 'cloud-2', oldRow: true });

    const session = await sessionOf(await signInByEmail(harness, email));
    assert.equal(nameOf(session, 'gh-harbour-app-4d5e6f'), 'harbour-app', 'the repo its Connection is scoped to');
    assert.equal(nameOf(session, 'gh-1111'), 'octo', 'a container is named for the installation account that owns its binding\'s scope, not for the repo');
    assert.equal(nameOf(session, 'jira-cloud2-d4e5f6'), 'jira-cloud2-d4e5f6', 'a Jira scope is a cloud id: no better name is known');
  });

  test('a Reconnect line for an old GitHub container (no binding to name it by) takes the login on the account\'s github identity (finding-0f1dda7b)', async () => {
    const s = harness.stores;
    const email = 'container-login@x.io';
    const A = await emailAccount(s, email);
    // The account that signed in with GitHub records the login on its identity (establishAccount ... { name: creds.login }).
    assert.ok((await s.accountStore.linkIdentity(A, 'github', '5555', {}, { name: 'octo-reconnect' })).ok);
    await s.accountWorkspaceStore.bindAccountToWorkspace(A, 'github:5555');
    await s.workspaceStore.registerWorkspace({ id: 'github:5555', urlKey: 'gh-5555', provider: 'github' });
    // Another container whose user id has no identity name anywhere: nothing better is known, so it keeps the key.
    await s.accountWorkspaceStore.bindAccountToWorkspace(A, 'github:1111');
    await s.workspaceStore.registerWorkspace({ id: 'github:1111', urlKey: 'gh-1111', provider: 'github' });

    const html = (await (await signInByEmail(harness, email)).get('/account')).text;
    assert.equal(reconnectLabels(html)['gh-5555'], 'Reconnect octo-reconnect');
    assert.equal(reconnectLabels(html)['gh-1111'], 'Reconnect gh-1111', 'with no identity name it stays the key');
  });

  test('a container with a binding is named by the binding\'s owner, not by an identity name an org install refreshed (finding-d98cb319)', async () => {
    const s = harness.stores;
    const email = 'container-owner@x.io';
    const A = await emailAccount(s, email);
    // The person's identity name was refreshed by a later org install; the container itself was connected as octo-john.
    assert.ok((await s.accountStore.linkIdentity(A, 'github', '24681357', {}, { name: 'some-org' })).ok);
    await connect(s, A, { id: 'github:24681357', urlKey: 'gh-24681357', provider: 'github', scope: 'octo-john/site', oldRow: true });

    const phone = await signInByEmail(harness, email);
    assert.equal(nameOf(await sessionOf(phone), 'gh-24681357'), 'octo-john');
    assert.equal(accountLabels((await phone.get('/account')).text)['gh-24681357'], 'octo-john');
    // The reconcile of a device that holds the container under its key is the path that sees the identity names: the
    // owner must still win over the refreshed 'some-org'.
    const session = await sessionOf(phone);
    const held = { accountId: A, workspaces: [{ ...session.workspaces.find(w => w.urlKey === 'gh-24681357'), name: 'gh-24681357' }] };
    await s.workspaceRestore.reconcile(held);
    assert.equal(nameOf(held, 'gh-24681357'), 'octo-john', 'the reconcile names it by the owner, not the identity');
    assert.equal(restoredName({ id: 'github:24681357', urlKey: 'gh-24681357', provider: 'github' }, [], new Map([['24681357', 'some-org']])), 'some-org', 'with no binding the identity name is the fallback');
  });

  test('a Reconnect line is named by its registry row; with no row at all it shows the workspaceId (the known limit)', async () => {
    const s = harness.stores;
    const email = 'reconnect-named@x.io';
    const A = await emailAccount(s, email);
    await connect(s, A, { id: 'org-live', name: 'Live Org', urlKey: 'live-org', provider: 'linear', scope: 'org-live' });
    // Live edges with nothing to open them with: one named row, one with no row.
    await s.accountWorkspaceStore.bindAccountToWorkspace(A, FRESH_ID.replace('3f2b', '5f2b'));
    await recordWorkspace(s.workspaceStore, { id: FRESH_ID.replace('3f2b', '5f2b'), name: 'harbour-app', urlKey: 'gh-harbour-app-7a8b9c', provider: 'github' }, { logger: QUIET });
    await s.accountWorkspaceStore.bindAccountToWorkspace(A, 'github:22223333');

    const phone = await signInByEmail(harness, email);
    const lines = reconnectLabels((await phone.get('/account')).text);
    assert.deepEqual(lines, { 'gh-harbour-app-7a8b9c': 'Reconnect harbour-app', 'github:22223333': 'Reconnect github:22223333' });
  });
});

describe('LIN-4772: the reconcile corrects names already held and heals unnamed rows', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true }); });
  after(async () => { await harness?.close(); });

  async function accountWith(email, workspaces) {
    const s = harness.stores;
    const A = await emailAccount(s, email);
    for (const w of workspaces) await connect(s, A, w);
    return A;
  }
  const connectionEntry = (id, urlKey, scope, name) => ({
    id, name, urlKey, provider: 'github',
    bindings: [{ provider: 'github', scope, connectionId: 'c' }], activeBinding: { provider: 'github', scope },
  });

  test('a held entry restored as its key takes the real name; a held real name is never overwritten', async () => {
    const A = await accountWith('held-names@x.io', [
      { id: FRESH_ID.replace('3f2b', '6f2b'), name: 'harbour-app', urlKey: 'gh-harbour-app-0a0b0c', provider: 'github', scope: 'acme/harbour-app' },
      { id: 'org-held', name: 'Registry Name', urlKey: 'held-org', provider: 'linear', scope: 'org-held' },
    ]);
    // A device that restored before this change: entries named by their key; and one the person named differently.
    const session = { accountId: A, workspaces: [
      connectionEntry(FRESH_ID.replace('3f2b', '6f2b'), 'gh-harbour-app-0a0b0c', 'acme/harbour-app', 'gh-harbour-app-0a0b0c'),
      { id: 'org-held', name: 'Session Name', urlKey: 'held-org', provider: 'linear', bindings: [{ provider: 'linear', scope: 'org-held', connectionId: 'c' }], activeBinding: { provider: 'linear', scope: 'org-held' } },
    ] };
    const result = await harness.stores.workspaceRestore.reconcile(session);
    assert.equal(result.ok, true);
    assert.equal(nameOf(session, 'gh-harbour-app-0a0b0c'), 'harbour-app');
    assert.equal(nameOf(session, 'held-org'), 'Session Name', 'the session may know better than the registry');
  });

  test('a session-only legacy entry (its own credential) is never renamed: the account cannot judge it', async () => {
    const A = await accountWith('legacy-held@x.io', [
      { id: 'org-legacy', name: 'Legacy Org', urlKey: 'legacy-org', provider: 'linear', scope: 'org-legacy' },
    ]);
    const session = { accountId: A, workspaces: [{ id: 'org-legacy', name: 'legacy-org', urlKey: 'legacy-org', provider: 'linear', accessToken: 'tok' }] };
    await harness.stores.workspaceRestore.reconcile(session);
    assert.equal(nameOf(session, 'legacy-org'), 'legacy-org');
  });

  test('a named session entry heals its unnamed registry row, which then names it on the next device', async () => {
    const s = harness.stores;
    const email = 'heal-row@x.io';
    const id = FRESH_ID.replace('3f2b', '7f2b');
    // A GitHub container from before this change: the login is in no store, only in the session that connected it.
    const A = await accountWith(email, [{ id: 'github:4444', urlKey: 'gh-4444', provider: 'github', scope: 'octo/site', oldRow: true }]);
    await s.accountWorkspaceStore.bindAccountToWorkspace(A, id);
    await s.workspaceStore.registerWorkspace({ id, urlKey: 'gh-heal-1a1a1a', provider: 'github' });
    const laptop = { accountId: A, workspaces: [
      connectionEntry('github:4444', 'gh-4444', 'octo/site', 'octo-john'),
      connectionEntry(id, 'gh-heal-1a1a1a', 'acme/heal', 'heal'),
    ] };
    await s.workspaceRestore.reconcile(laptop);
    assert.equal((await s.workspaceStore.getRegistryEntry('gh-4444')).name, 'octo-john');
    assert.equal((await s.workspaceStore.getRegistryEntry('gh-4444')).provider, 'github', 'the heal adds the name and nothing else');
    assert.equal((await s.workspaceStore.getRegistryEntry('gh-heal-1a1a1a')).name, 'heal');

    const phone = await sessionOf(await signInByEmail(harness, email));
    assert.equal(nameOf(phone, 'gh-4444'), 'octo-john', 'the device that knew the name named it for the others');
  });

  test('a store that throws while healing leaves the reconcile\'s result as it was', async () => {
    const s = harness.stores;
    const A = await accountWith('heal-throws@x.io', [{ id: 'github:5555', urlKey: 'gh-5555', provider: 'github', scope: 'octo/x', oldRow: true }]);
    const throwing = Object.create(s.workspaceStore);
    throwing.registerWorkspace = async () => { throw new Error('mongodb://user:secret@host'); };
    const lines = [];
    const restore = createWorkspaceRestore({
      accountStore: s.accountStore, accountWorkspaceStore: s.accountWorkspaceStore, workspaceStore: throwing,
      readAccountReferents: createAccountReferentReader({ connectionStore: s.connectionStore, resolveCanonicalAccountId: (id) => s.accountStore.resolveCanonicalAccountId(id) }),
      logger: { error: (l) => lines.push(l), info: (l) => lines.push(l) },
    });
    const session = { accountId: A, workspaces: [connectionEntry('github:5555', 'gh-5555', 'octo/x', 'octo-jane')] };
    const result = await restore.reconcile(session);
    assert.equal(result.ok, true);
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.dropped, []);
    assert.equal(nameOf(session, 'gh-5555'), 'octo-jane');
    assert.equal((await s.workspaceStore.getRegistryEntry('gh-5555')).name, undefined);
    assert.ok(!lines.join('\n').includes('secret'), 'the store error\'s message is never logged');
  });
});

describe('LIN-4772: the registry row keeps a name only when it is one', () => {
  let client, dir, store;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lin-4772-'));
    client = new MangoClient(dir);
    await client.connect();
    store = new WorkspaceStore({ collection: client.db('t').collection('workspaces') });
  });
  after(async () => { await client?.close(); rmSync(dir, { recursive: true, force: true }); });

  test('an unnamed re-record (or one named by the key) leaves a stored name alone', async () => {
    await store.registerWorkspace({ id: 'w1', urlKey: 'keep', provider: 'github', name: 'Kept' });
    await store.registerWorkspace({ id: 'w1', urlKey: 'keep', provider: 'github' });
    await store.registerWorkspace({ id: 'w1', urlKey: 'keep', provider: 'github', name: 'keep' });
    await store.registerWorkspace({ id: 'w1', urlKey: 'keep', provider: 'github', name: '   ' });
    assert.equal((await store.getRegistryEntry('keep')).name, 'Kept');
    assert.equal((await store.getRegistryEntriesByIds(['w1'])).get('w1').name, 'Kept');
  });

  test('a name equal to the key stores none; extra fields never land; a long name is capped', async () => {
    await store.registerWorkspace({ id: 'w2', urlKey: 'same', provider: 'linear', name: 'same' });
    assert.deepEqual(Object.keys(await store.getRegistryEntry('same')).sort(), ['_id', 'createdAt', 'id', 'provider', 'updatedAt', 'urlKey']);
    assert.equal((await store.getRegistryEntriesByIds(['w2'])).get('w2').name, undefined);

    await store.registerWorkspace({ id: 'w3', urlKey: 'long', provider: 'jira', name: 'x'.repeat(10_000), accessToken: 'TOKEN-CANARY' });
    const row = await store.getRegistryEntry('long');
    assert.deepEqual(Object.keys(row).sort(), ['_id', 'createdAt', 'id', 'name', 'provider', 'updatedAt', 'urlKey']);
    assert.equal(row.name.length, WORKSPACE_NAME_MAX);
  });
});

describe('LIN-4772: the pure rules', () => {
  test('restoredName: the row\'s name, else a fresh GitHub workspace\'s repo, else the urlKey', () => {
    const gh = [{ provider: 'github', scope: 'acme/harbour-app' }];
    assert.equal(restoredName({ id: FRESH_ID, urlKey: 'gh-x', provider: 'github', name: 'Named' }, gh), 'Named');
    assert.equal(restoredName({ id: FRESH_ID, urlKey: 'gh-x', provider: 'github' }, gh), 'harbour-app');
    assert.equal(restoredName({ id: 'github:1', urlKey: 'gh-1', provider: 'github' }, gh), 'acme', 'a container: the owner of its binding\'s scope');
    assert.equal(restoredName({ id: 'github:1', urlKey: 'gh-1', provider: 'github' }, gh, new Map([['1', 'some-org']])), 'acme', 'the owner wins over an identity name an org install refreshed');
    assert.equal(restoredName({ id: 'github:1', urlKey: 'gh-1', provider: 'github' }, []), 'gh-1');
    assert.equal(restoredName({ id: 'github:1', urlKey: 'gh-1', provider: 'github' }, [], new Map([['1', 'octo']])), 'octo', 'no binding: the identity name');
    assert.equal(restoredName({ id: FRESH_ID, urlKey: 'jira-x', provider: 'jira' }, [{ provider: 'jira', scope: 'cloud-1' }]), 'jira-x');
    assert.equal(restoredName({ id: FRESH_ID, urlKey: 'gh-x', provider: 'github' }, []), 'gh-x');
  });

  test('a lost workspace keeps its real name or none, never its key; an old key-named lost entry shows the registry name', () => {
    const session = { workspaces: [
      { id: 'a', urlKey: 'gh-a', name: 'Repo A', provider: 'github' },
      { id: 'b', urlKey: 'gh-b', name: 'gh-b', provider: 'github' },
      { id: 'c', urlKey: 'gh-c', provider: 'github' },
    ] };
    for (const id of ['a', 'b', 'c']) removeWorkspace(session, id, 'lost');
    assert.deepEqual(lostWorkspaces(session).map(e => [e.urlKey, e.name]), [['gh-a', 'Repo A'], ['gh-b', null], ['gh-c', null]]);

    const old = { workspaces: [], [LOST_WORKSPACES_FIELD]: [{ id: 'd', urlKey: 'gh-d', provider: 'github', name: 'gh-d' }] };
    const view = accountPageViewOf(old, { ok: true, reconnect: [], removedIds: new Set(), names: new Map([['d', 'Repo D']]) });
    assert.deepEqual(view.reconnect.map(l => l.name), ['Repo D']);
    assert.deepEqual(accountPageViewOf(old).reconnect.map(l => l.name), [null], 'with no read, no name: the page shows the key (workspaceLabel)');
  });
});

describe('LIN-4772: census: nothing names a workspace by its urlKey', () => {
  // A workspace name set to its urlKey, or falling back to it, is how the name was lost (the restore's three builders
  // and the lost-list writer did it). Display code falls back through `workspaceLabel` (lib/workspace-lookup.js),
  // which never stores anything. Comment lines are skipped.
  const NAME_IS_KEY = /\bname:\s*(?:(?:\w+\??\.)*urlKey\b|[\w.?]+\s*(?:\|\||\?\?)\s*(?:\w+\??\.)*urlKey\b)/g;
  const scan = (text) => text.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).flatMap(l => l.match(NAME_IS_KEY) || []);

  test('the scan catches each shape that lost the name, and passes the fixed ones', () => {
    assert.equal(scan('const w = { id, name: urlKey, urlKey };').length, 1);
    assert.equal(scan('add({ ...line, name: line.urlKey });').length, 1);
    assert.equal(scan('const e = { name: workspace.name || workspace.urlKey };').length, 1);
    assert.equal(scan('const e = { name: w?.name ?? w?.urlKey };').length, 1);
    assert.equal(scan(' * a comment that says name: urlKey').length, 0);
    assert.equal(scan('const e = { name: named && named !== workspace.urlKey ? named : null };').length, 0);
    assert.equal(scan('const workspace = { id, name, urlKey, addedAt };').length, 0);
  });

  test('no production file stores a urlKey as a workspace name', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(import.meta.dirname, '../..');
    const walk = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);
    const hits = [...walk('lib'), ...walk('routes'), 'server.js']
      .flatMap(file => scan(fs.readFileSync(path.join(root, file), 'utf8')).map(hit => `${file}: ${hit}`));
    assert.deepEqual(hits, []);
  });
});
