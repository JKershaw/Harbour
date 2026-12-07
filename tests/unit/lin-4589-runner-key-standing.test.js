// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4589: a runner key can do everything a standing runner needs.
 *
 * As asked: "A runner key can get each session's key, as a queue token can today through
 * `/api/dispatch/broker-token`, and the owner can make a runner key that lasts as long as a
 * runner left running on a machine needs."
 *
 * Witnesses, each driven through the real routes (createProxyRoutes, createDispatchRoutes) over a
 * real ProxyTokenStore and DispatchQueueStore on mock collections:
 *   1. The mint: `{ purpose: 'simple-dispatcher' }` is owner-only, `take` only, label fixed, the
 *      `standing` profile (48h to pick up, then 90 days); never a grant from the body.
 *   2. The runner door, POST /api/proxy/runner/broker-token: a key that took the row gets
 *      `{ token[, expiresAt] }`; every other caller is refused BEFORE any mint (token-row count
 *      unchanged), declared or not, including a key with the same label and a legacy take.
 *   3. The queue door keeps its own policy: an itemless call and an undeclared row still mint there.
 *   4. The runner poll's `otherConsumerLastSeenAt` counts a live Simple Dispatcher key, never the
 *      caller's own or a kit key.
 *   5. Taking work and the key list read the key as Simple Dispatcher's.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4589-runner-key-standing.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { DispatchStoreFault } from '../../lib/errors.js';
import { ProxyTokenStore, DEFAULT_TOKEN_TTL_SECONDS } from '../../lib/proxy-tokens.js';
import { LIFETIME_PROFILES, resolveLifetimeProfile, RUNNER_GRANTS, SIMPLE_DISPATCHER_KEY_LABEL, isSimpleDispatcherKey } from '../../lib/proxy-scopes.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createDispatchRoutes } from '../../routes/dispatch.js';
import { mintBrokerToken } from '../../lib/dispatch-broker-mint.js';
import { takingWorkOf, otherConsumerLastSeenAt, wayStatus } from '../../lib/taking-work.js';
import { buildKeyList } from '../../lib/settings-keys.js';
import { takingWorkBody } from '../../lib/render-settings-workspace.js';
import { buildApp as buildProxyApp } from './lib/proxy-fake-deps.js';

const URL_KEY = 'acme';
const OWNER = 'account-A';
const WORKSPACE_ID = 'ws-1';
const DAY = 86400;

// ─────────────────────────────────────────────────────────────────────────────
// World
// ─────────────────────────────────────────────────────────────────────────────

function makeWorld({ owner = OWNER } = {}) {
  const tokenCollection = createMockCollection();
  const proxyTokenStore = new ProxyTokenStore({ collection: tokenCollection });
  proxyTokenStore.setOwnerCheck(async ({ accountId }) => ({ status: accountId === owner ? 'owner' : 'not-owner' }));
  const store = new DispatchQueueStore({ collection: createMockCollection(), historyCollection: createMockCollection() });
  const world = { tokenCollection, proxyTokenStore, store, dispatchTokens: [], session: { accountId: owner } };
  world.app = () => buildProxyApp({
    proxyTokenStore,
    dispatchQueueStore: store,
    dispatchTokenStore: { listTokens: async () => world.dispatchTokens },
    proxyEventStore: { recordEvent: async () => {}, recordCollapsedEvent: async () => {} },
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: URL_KEY, id: WORKSPACE_ID, provider: 'linear' };
      req.session = world.session;
      next();
    }
  });
  return world;
}

async function call(app, method, path, { token, body } = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const opts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** The owner presses New Simple Dispatcher key, and SD exchanges it on first start. */
async function makeSdKey(world) {
  const minted = await call(world.app(), 'POST', `/workspace/${URL_KEY}/api/proxy/tokens`, { body: { purpose: 'simple-dispatcher' } });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const exchanged = await call(world.app(), 'POST', '/api/proxy/token', { token: minted.body.token });
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  const doc = world.tokenCollection._docs.find(d => d.parentTokenId === minted.body.tokenId);
  return { bootstrap: minted.body, token: exchanged.body.token, tokenId: doc._id, doc };
}

/** A Claude Code runner kit key (the runner copy), exchanged. */
async function makeKitKey(world) {
  const boot = await world.proxyTokenStore.mintGrantBootstrap({ urlKey: URL_KEY, workspaceId: WORKSPACE_ID, ownerAccountId: OWNER, grants: [...RUNNER_GRANTS] });
  const working = await world.proxyTokenStore.exchangeBootstrapToken(boot.token);
  return { token: working.token, tokenId: working.tokenId };
}

/** A row, taken on the runner door by `key`. */
async function takeRow(world, key, { record = null, kind = 'implementation', issueIdentifier = 'LIN-1' } = {}) {
  const item = await world.store.addItem(URL_KEY, {
    prompt: 'do it', kind, harness: 'claude-code', issueIdentifier,
    ...(record ? { grantDeclaration: record } : {})
  });
  const taken = await call(world.app(), 'POST', `/api/proxy/runner/take/${item._id}`, { token: key.token });
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  return item._id;
}

const broker = (world, key, body) => call(world.app(), 'POST', '/api/proxy/runner/broker-token', { token: key.token, body });
const tokenRows = (world) => world.tokenCollection._docs.length;

function assertRefused(res, why) {
  assert.equal(res.status, 403, `${why}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.code, 'REFIRE_CALLER_NOT_PERMITTED', why);
  assert.equal('token' in res.body, false, `${why}: no token`);
}

/** Runs `fn` with console.warn/error captured. */
async function quietly(fn) {
  const saved = { warn: console.warn, error: console.error };
  const lines = [];
  console.warn = (...a) => lines.push(a.map(String).join(' '));
  console.error = (...a) => lines.push(a.map(String).join(' '));
  try { return { result: await fn(), lines }; } finally { Object.assign(console, saved); }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Lifetimes and the mint
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4589 — the standing lifetime profile', () => {
  test('working equals the hand key\'s and queue token\'s 90 days; pick-up is 48h', () => {
    assert.equal(LIFETIME_PROFILES.standing.workingTtlSeconds, DEFAULT_TOKEN_TTL_SECONDS);
    assert.equal(LIFETIME_PROFILES.standing.bootstrapTtlSeconds, 48 * 3600);
    assert.equal(resolveLifetimeProfile('standing'), 'standing');
  });

  test('an unknown profile name still resolves to runner', () => {
    for (const name of ['nope', undefined, null, 'constructor', '__proto__']) assert.equal(resolveLifetimeProfile(name), 'runner');
  });
});

describe('LIN-4589 — the owner makes a Simple Dispatcher key', () => {
  test('owner: a take-only bootstrap, label fixed, 48h to pick up; the working key lasts 90 days and carries take only', async () => {
    const world = makeWorld();
    const before = Date.now();
    const { bootstrap, doc, token } = await makeSdKey(world);
    assert.equal(bootstrap.kind, 'bootstrap');
    assert.equal(bootstrap.singleUse, true);
    assert.deepEqual(bootstrap.grants, ['take']);
    assert.equal(bootstrap.label, SIMPLE_DISPATCHER_KEY_LABEL);
    assert.equal(bootstrap.lifetimeProfile, 'standing');
    assert.match(bootstrap.message, /picked up once/);
    const pickUp = (Date.parse(bootstrap.expiresAt) - before) / 1000;
    assert.ok(Math.abs(pickUp - 48 * 3600) < 10, `pick-up window 48h, got ${pickUp}s`);

    assert.deepEqual(doc.grants, ['take'], 'the working key carries take only, never dispatch');
    assert.equal(doc.label, SIMPLE_DISPATCHER_KEY_LABEL);
    assert.equal(doc.createdBy, OWNER);
    const lasts = (new Date(doc.expiresAt).getTime() - before) / 1000;
    assert.ok(Math.abs(lasts - 90 * DAY) < 10, `working key 90 days, got ${lasts / DAY} days`);

    // It never enqueues: the dispatch grant gate refuses it.
    const enqueue = await call(world.app(), 'POST', '/api/proxy/dispatch', { token, body: { prompt: 'x' } });
    assert.equal(enqueue.status, 403);
    assert.equal(enqueue.body.code, 'DISPATCH_GRANT_REQUIRED');
  });

  test('a member is refused GRANT_OWNER_ONLY and nothing is minted', async () => {
    const world = makeWorld();
    world.session = { accountId: 'account-M' };
    const res = await call(world.app(), 'POST', `/workspace/${URL_KEY}/api/proxy/tokens`, { body: { purpose: 'simple-dispatcher' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, 'GRANT_OWNER_ONLY');
    assert.equal(tokenRows(world), 0);
  });

  test('the body cannot widen it: grants refused 400, a label or scope ignored', async () => {
    const world = makeWorld();
    const withGrants = await call(world.app(), 'POST', `/workspace/${URL_KEY}/api/proxy/tokens`, { body: { purpose: 'simple-dispatcher', grants: ['take', 'dispatch'] } });
    assert.equal(withGrants.status, 400);
    assert.equal(withGrants.body.code, 'GRANTS_NOT_CLIENT_SETTABLE');
    assert.equal(tokenRows(world), 0);
    const relabelled = await call(world.app(), 'POST', `/workspace/${URL_KEY}/api/proxy/tokens`, { body: { purpose: 'simple-dispatcher', label: 'mine', scope: 'read', profile: 'runner' } });
    assert.equal(relabelled.status, 201);
    assert.equal(relabelled.body.label, SIMPLE_DISPATCHER_KEY_LABEL);
    assert.equal(relabelled.body.scope, 'readWrite');
    assert.equal(relabelled.body.lifetimeProfile, 'standing');
  });

  test('New key (hand) still cannot make a take key, even named simple-dispatcher', async () => {
    const world = makeWorld();
    const res = await call(world.app(), 'POST', `/workspace/${URL_KEY}/api/proxy/tokens`, { body: { label: SIMPLE_DISPATCHER_KEY_LABEL, scope: 'readWrite' } });
    assert.equal(res.status, 201);
    const doc = world.tokenCollection._docs[0];
    assert.ok(!doc.grants || doc.grants.length === 0, 'a hand key carries no grant');
    assert.equal(isSimpleDispatcherKey({ ...doc, tokenId: doc._id }), false, 'so it never reads as Simple Dispatcher\'s');
  });

  test('revoking the bootstrap\'s lineage ends the working key (LIN-4689)', async () => {
    const world = makeWorld();
    const { bootstrap, token } = await makeSdKey(world);
    await world.proxyTokenStore.revokeToken(URL_KEY, bootstrap.tokenId, { workspaceId: WORKSPACE_ID, accountId: OWNER });
    const poll = await call(world.app(), 'GET', '/api/proxy/runner/poll', { token });
    assert.equal(poll.status, 401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The runner door
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4589 — POST /api/proxy/runner/broker-token: a runner key gets each session\'s key', () => {
  test('happy path: the key that took the row gets 201 { token, expiresAt }; it exchanges and carries the row\'s stage stamp', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    // A restricted stage (triage: ticket-fields), so the stamp carries its ticket (a work stamp stores none).
    const id = await takeRow(world, sd, { kind: 'triage', issueIdentifier: 'LIN-7' });
    const before = tokenRows(world);
    const res = await broker(world, sd, { itemId: id });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['expiresAt', 'token'], 'the queue door\'s plain reply shape');
    assert.equal(tokenRows(world), before + 1);
    const minted = world.tokenCollection._docs.at(-1);
    assert.equal(minted.label, 'refire-broker');
    assert.equal(minted.createdBy, OWNER);
    assert.equal(minted.writesTarget, 'LIN-7', 'LIN-4468: the refired row\'s ticket');
    assert.equal(minted.writes, 'ticket-fields', 'LIN-4468: the refired row\'s stage');
    const exchanged = await call(world.app(), 'POST', '/api/proxy/token', { token: res.body.token });
    assert.equal(exchanged.status, 200, 'the session key exchanges as usual');
  });

  test('a declared row: the key that took it, the recorded owner, gets { token } re-minted from the record', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const record = { grants: ['dispatch'], ownerAccountId: OWNER, workspaceId: WORKSPACE_ID, profile: 'worker', site: 'proxy-kickoff', declaredAt: '2026-12-01T00:00:00.000Z' };
    const id = await takeRow(world, sd, { record, kind: 'autopilot' });
    const res = await broker(world, sd, { itemId: id });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body), ['token']);
    const minted = world.tokenCollection._docs.at(-1);
    assert.deepEqual(minted.grants, ['dispatch'], 'the recorded grants');
    assert.equal(minted.lifetimeProfile, 'worker');
  });

  test('guard: another take key of the workspace, on an UNDECLARED row the first key took: 403, nothing minted', async () => {
    const world = makeWorld();
    const a = await makeSdKey(world);
    const b = await makeKitKey(world);
    const id = await takeRow(world, a);
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, b, { itemId: id }));
    assertRefused(res, 'kit key on SD\'s row');
    assert.equal(tokenRows(world), before, 'no token row inserted');
  });

  test('guard: the same on a DECLARED row: 403, nothing minted', async () => {
    const world = makeWorld();
    const a = await makeSdKey(world);
    const b = await makeKitKey(world);
    const record = { grants: ['dispatch'], ownerAccountId: OWNER, workspaceId: WORKSPACE_ID, profile: 'worker', site: 'proxy-kickoff', declaredAt: '2026-12-01T00:00:00.000Z' };
    const id = await takeRow(world, a, { record, kind: 'autopilot' });
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, b, { itemId: id }));
    assertRefused(res, 'kit key on SD\'s declared row');
    assert.equal(tokenRows(world), before);
  });

  test('guard: a DECLARED row recorded for account X, taken by a take key minted by account Y of the same workspace: 403, nothing minted', async () => {
    const world = makeWorld();
    // Both accounts own the workspace for the mint seam, so Y can hold a take key at all; the record names X.
    world.proxyTokenStore.setOwnerCheck(async () => ({ status: 'owner' }));
    const OTHER_OWNER = 'account-B';
    const boot = await world.proxyTokenStore.mintGrantBootstrap({ urlKey: URL_KEY, workspaceId: WORKSPACE_ID, ownerAccountId: OTHER_OWNER, grants: [...RUNNER_GRANTS] });
    const working = await world.proxyTokenStore.exchangeBootstrapToken(boot.token);
    const y = { token: working.token, tokenId: working.tokenId };
    assert.equal(world.tokenCollection._docs.find(d => d._id === y.tokenId).createdBy, OTHER_OWNER, 'precondition: the taker\'s owner is Y');
    const record = { grants: ['dispatch'], ownerAccountId: OWNER, workspaceId: WORKSPACE_ID, profile: 'worker', site: 'proxy-kickoff', declaredAt: '2026-12-01T00:00:00.000Z' };
    const id = await takeRow(world, y, { record, kind: 'autopilot' });
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, y, { itemId: id }));
    assertRefused(res, 'declared row recorded for another account (B1)');
    assert.equal(tokenRows(world), before, 'no token row inserted');
  });

  test('guard: a second Simple Dispatcher key, the SAME label but another id: 403 (a label check would pass it)', async () => {
    const world = makeWorld();
    const a = await makeSdKey(world);
    const b = await makeSdKey(world);
    assert.equal(a.doc.label, b.doc.label, 'precondition: both carry the server-fixed label');
    const id = await takeRow(world, a);
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, b, { itemId: id }));
    assertRefused(res, 'same label, other key');
    assert.equal(tokenRows(world), before);
  });

  test('guard: a row taken under a queue token (legacy take, same label): a runner key gets 403', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const item = await world.store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', harness: 'claude-code' });
    assert.ok(await world.store.takeItem(item._id, URL_KEY, SIMPLE_DISPATCHER_KEY_LABEL, null), 'legacy take');
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, sd, { itemId: item._id }));
    assertRefused(res, 'legacy take');
    assert.equal(tokenRows(world), before);
  });

  test('guard: no itemId, {} or a malformed one: 400, nothing minted', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const before = tokenRows(world);
    for (const body of [undefined, {}, { itemId: null }, { itemId: 'nope' }, { itemId: 7 }]) {
      const res = await broker(world, sd, body);
      assert.equal(res.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
    }
    assert.equal(tokenRows(world), before, 'no unbound mint on the runner door');
  });

  test('guard: a terminal row, a closed row and a missing row are refused; nothing minted', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const done = await takeRow(world, sd);
    const fb = await call(world.app(), 'POST', `/api/proxy/runner/feedback/${done}`, { token: sd.token, body: { message: '[done] finished' } });
    assert.equal(fb.status, 200, JSON.stringify(fb.body));
    const before = tokenRows(world);
    const { result: terminal } = await quietly(() => broker(world, sd, { itemId: done }));
    assertRefused(terminal, 'terminal row');
    const { result: missing } = await quietly(() => broker(world, sd, { itemId: '00000000-0000-4000-8000-000000000000' }));
    assertRefused(missing, 'missing row');
    // Queued, never taken.
    const queued = await world.store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', harness: 'claude-code' });
    const { result: notTaken } = await quietly(() => broker(world, sd, { itemId: queued._id }));
    assertRefused(notTaken, 'queued row');
    assert.equal(tokenRows(world), before);
  });

  test('guard: a key of another workspace cannot reach this workspace\'s row', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const id = await takeRow(world, sd);
    const otherBoot = await world.proxyTokenStore.mintGrantBootstrap({ urlKey: 'globex', workspaceId: 'ws-2', ownerAccountId: OWNER, grants: ['take'], label: SIMPLE_DISPATCHER_KEY_LABEL, profile: 'standing' });
    const other = await world.proxyTokenStore.exchangeBootstrapToken(otherBoot.token);
    const before = tokenRows(world);
    const { result: res } = await quietly(() => broker(world, { token: other.token }, { itemId: id }));
    assertRefused(res, 'other workspace');
    assert.equal(tokenRows(world), before);
  });

  test('guard: a key without take is refused at the mount', async () => {
    const world = makeWorld();
    const hand = await world.proxyTokenStore.createToken(URL_KEY, { label: 'laptop', scope: 'readWrite', createdBy: OWNER });
    const res = await broker(world, { token: hand.token }, { itemId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'TAKE_GRANT_REQUIRED');
  });

  test('guard: a store read fault is the retryable 503 and nothing is minted', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const id = await takeRow(world, sd);
    const before = tokenRows(world);
    for (const method of ['readTakenForUsage', 'getItemFeedback', 'getGrantDeclaration']) {
      const real = world.store[method];
      world.store[method] = async () => { throw new DispatchStoreFault(method, new Error('boom')); };
      try {
        const { result: res } = await quietly(() => broker(world, sd, { itemId: id }));
        assert.equal(res.status, 503, `${method}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.retryable, true, method);
      } finally { world.store[method] = real; }
    }
    assert.equal(tokenRows(world), before);
  });

  test('guard (helper): a caller with no key id or no owner is refused before any read', async () => {
    const reads = [];
    const store = new Proxy({}, { get: (_t, prop) => { reads.push(String(prop)); return async () => { throw new Error('read'); }; } });
    const minted = [];
    const proxyTokenStore = { createToken: async (...a) => { minted.push(a); return { token: 't' }; } };
    for (const caller of [{ owner: OWNER, label: 'x', tokenId: null }, { owner: null, label: 'x', tokenId: 'k1' }]) {
      let status = null; let body = null;
      const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; }, set() { return this; } };
      await quietly(() => mintBrokerToken(res, {
        policy: 'runner', proxyTokenStore, dispatchQueueStore: store, urlKey: URL_KEY,
        itemId: '00000000-0000-4000-8000-000000000000', caller, baseUrl: 'http://x'
      }));
      assert.equal(status, 403, JSON.stringify(caller));
      assert.equal(body.code, 'REFIRE_CALLER_NOT_PERMITTED');
    }
    assert.deepEqual(reads, [], 'no store read');
    assert.deepEqual(minted, [], 'no mint');
  });

  test('the helper refuses to run without a known policy', async () => {
    await assert.rejects(() => mintBrokerToken({}, { policy: undefined }), /unknown policy/);
    await assert.rejects(() => mintBrokerToken({}, { policy: 'any' }), /unknown policy/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. The queue door keeps its own policy
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4589 — the queue door is unchanged: the itemless call and an undeclared row still mint there', () => {
  function queueApp(world, token) {
    const app = express();
    app.use(express.json());
    app.use(createDispatchRoutes({
      dispatchQueueStore: world.store,
      dispatchTokenStore: { validateToken: async (t) => (t === 'qt' ? token : null) },
      workspaceFromUrl: (req, res, next) => next(),
      userPreferencesStore: {},
      proxyTokenStore: world.proxyTokenStore
    }));
    return app;
  }

  test('no itemId: 201 { token, expiresAt }, unstamped', async () => {
    const world = makeWorld();
    const app = queueApp(world, { urlKey: URL_KEY, label: 'sd', createdBy: OWNER });
    const res = await call(app, 'POST', '/api/dispatch/broker-token', { token: 'qt' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['expiresAt', 'token']);
    assert.equal(world.tokenCollection._docs.at(-1).writes ?? null, null);
  });

  test('an undeclared row another token took: 201 there (the runner door refuses the same)', async () => {
    const world = makeWorld();
    const item = await world.store.addItem(URL_KEY, { prompt: 'p', kind: 'triage', harness: 'claude-code', issueIdentifier: 'LIN-3' });
    await world.store.takeItem(item._id, URL_KEY, 'someone-else', null);
    const app = queueApp(world, { urlKey: URL_KEY, label: 'sd', createdBy: OWNER });
    const res = await call(app, 'POST', '/api/dispatch/broker-token', { token: 'qt', body: { itemId: item._id } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(world.tokenCollection._docs.at(-1).writesTarget, 'LIN-3');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. The runner poll's other-consumer stamp
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4589 — the kit keeps deferring to Simple Dispatcher on its runner key', () => {
  test('a kit poll sees the Simple Dispatcher key\'s recent use as otherConsumerLastSeenAt', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const kit = await makeKitKey(world);
    const oneMinuteAgo = new Date(Date.now() - 60_000);
    world.tokenCollection._docs.find(d => d._id === sd.tokenId).lastUsedAt = oneMinuteAgo;
    const res = await call(world.app(), 'GET', '/api/proxy/runner/poll', { token: kit.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.otherConsumerLastSeenAt, oneMinuteAgo.toISOString());
  });

  test('only the caller\'s own key and other kit keys are recent: null (the kit never defers to itself)', async () => {
    const world = makeWorld();
    const kit = await makeKitKey(world);
    await makeKitKey(world);
    for (const d of world.tokenCollection._docs) d.lastUsedAt = new Date();
    const res = await call(world.app(), 'GET', '/api/proxy/runner/poll', { token: kit.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.otherConsumerLastSeenAt, null);
  });

  test('Simple Dispatcher polling on its own key does not count itself', async () => {
    const world = makeWorld();
    const sd = await makeSdKey(world);
    const res = await call(world.app(), 'GET', '/api/proxy/runner/poll', { token: sd.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.otherConsumerLastSeenAt, null);
  });

  test('pure: grant-less keys named simple-dispatcher, expired and spent keys do not count; queue tokens still do', async () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const iso = (ms) => new Date(ms).toISOString();
    const rows = [
      { tokenId: 'hand', label: SIMPLE_DISPATCHER_KEY_LABEL, grants: [], kind: 'standard', lastUsedAt: iso(now - 1000), expiresAt: iso(now + 1e9) },
      { tokenId: 'expired', label: SIMPLE_DISPATCHER_KEY_LABEL, grants: ['take'], kind: 'standard', lastUsedAt: iso(now - 2000), expiresAt: iso(now - 1) },
      { tokenId: 'spent', label: SIMPLE_DISPATCHER_KEY_LABEL, grants: ['take'], kind: 'bootstrap', consumed: true, lastUsedAt: iso(now - 3000), expiresAt: iso(now + 1e9) },
      { tokenId: 'self', label: SIMPLE_DISPATCHER_KEY_LABEL, grants: ['take'], kind: 'standard', lastUsedAt: iso(now - 4000), expiresAt: iso(now + 1e9) }
    ];
    const proxyTokenStore = { listTokens: async () => rows };
    assert.equal(await otherConsumerLastSeenAt({ proxyTokenStore, urlKey: URL_KEY, callerTokenId: 'self', now }), null);
    const live = { tokenId: 'sd', label: SIMPLE_DISPATCHER_KEY_LABEL, grants: ['take'], kind: 'standard', lastUsedAt: iso(now - 5000), expiresAt: iso(now + 1e9) };
    rows.push(live);
    assert.equal(await otherConsumerLastSeenAt({ proxyTokenStore, urlKey: URL_KEY, callerTokenId: 'self', now }), live.lastUsedAt);
    const dispatchTokenStore = { listTokens: async () => [{ lastUsedAt: iso(now - 100) }] };
    assert.equal(await otherConsumerLastSeenAt({ dispatchTokenStore, proxyTokenStore, urlKey: URL_KEY, callerTokenId: 'self', now }), iso(now - 100));
    // Fail-soft: a failing proxy store counts as nothing seen.
    assert.equal(await otherConsumerLastSeenAt({ proxyTokenStore: { listTokens: async () => { throw new Error('x'); } }, urlKey: URL_KEY, now }), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Taking work, the key list and Settings read the key as Simple Dispatcher's
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4589 — Settings reads the key as Simple Dispatcher\'s', () => {
  const NOW = Date.parse('2026-12-06T12:00:00Z');
  const iso = (ms) => new Date(ms).toISOString();
  const sdBootstrap = (over = {}) => ({ tokenId: 'sb', label: SIMPLE_DISPATCHER_KEY_LABEL, scope: 'readWrite', kind: 'bootstrap', consumed: false, hasOwner: true, grants: ['take'], createdAt: iso(NOW - 1e3), lastUsedAt: null, expiresAt: iso(NOW + 36e5), ...over });
  const sdWorking = (over = {}) => ({ tokenId: 'sw', label: SIMPLE_DISPATCHER_KEY_LABEL, scope: 'readWrite', kind: 'standard', consumed: false, hasOwner: true, grants: ['take'], parentTokenId: 'sb', createdAt: iso(NOW - 1e3), lastUsedAt: iso(NOW - 6e4), expiresAt: iso(NOW + 90 * DAY * 1000), ...over });
  const kitWorking = (over = {}) => ({ tokenId: 'kw', label: '', scope: 'readWrite', kind: 'standard', consumed: false, hasOwner: true, grants: ['take', 'dispatch'], parentTokenId: 'kb', createdAt: iso(NOW - 1e3), lastUsedAt: iso(NOW - 6e4), expiresAt: iso(NOW + DAY * 1000), ...over });

  test('only a Simple Dispatcher runner key: the dispatcher is set up, the runner is not', () => {
    const tw = takingWorkOf({ proxyRows: [sdWorking()], now: NOW });
    assert.equal(tw.dispatcher.state, 'seen');
    assert.equal(tw.dispatcher.lastUsedAt, iso(NOW - 6e4));
    assert.equal(tw.runner.state, 'none');
  });

  test('a Simple Dispatcher key nobody picked up reads "waiting" in SD\'s words, not "Prompt copied"', () => {
    const tw = takingWorkOf({ proxyRows: [sdBootstrap()], now: NOW });
    assert.equal(tw.dispatcher.state, 'waiting');
    assert.equal(tw.runner.state, 'none');
    assert.equal(wayStatus(tw.dispatcher, String, 'dispatcher').text, 'Key made, Simple Dispatcher has not picked it up yet');
    const html = takingWorkBody({ urlKey: URL_KEY, keys: buildKeyList({ proxyRows: [sdBootstrap()], isOwner: true, urlKey: URL_KEY, now: NOW }), takingWork: tw, isOwner: true, now: NOW });
    assert.match(html, /data-testid="settings-dispatcher-status"[^>]*>Key made, Simple Dispatcher has not picked it up yet</);
    assert.doesNotMatch(html, /Prompt copied/);
  });

  test('a queue token beside an unexchanged SD key keeps the dispatcher out of "waiting"', () => {
    const tw = takingWorkOf({ proxyRows: [sdBootstrap()], dispatchRows: [{ tokenId: 'd1', expiresAt: iso(NOW + 1e9), lastUsedAt: null }], now: NOW });
    assert.equal(tw.dispatcher.state, 'unused');
  });

  test('only a kit key: as before (the runner way)', () => {
    const tw = takingWorkOf({ proxyRows: [kitWorking()], now: NOW });
    assert.equal(tw.dispatcher.state, 'none');
    assert.equal(tw.runner.state, 'seen');
  });

  test('the key list: SD\'s key is the dispatcher way, named by its kind, never the raw label; Agent access never lists it', () => {
    const keys = buildKeyList({ proxyRows: [sdWorking(), kitWorking()], isOwner: true, urlKey: URL_KEY, now: NOW });
    const sd = keys.find(k => k.id === 'sw');
    assert.equal(sd.way, 'dispatcher');
    assert.equal(sd.kind, 'Simple Dispatcher key');
    assert.equal(sd.name, 'Simple Dispatcher key');
    assert.equal(sd.label, '');
    assert.equal(keys.find(k => k.id === 'kw').way, 'runner');
    const html = takingWorkBody({ urlKey: URL_KEY, keys, takingWork: takingWorkOf({ proxyRows: [sdWorking(), kitWorking()], now: NOW }), isOwner: true, now: NOW });
    assert.match(html, /data-testid="settings-dispatcher-key"/);
    assert.doesNotMatch(html, />simple-dispatcher<|· simple-dispatcher</);
  });
});
