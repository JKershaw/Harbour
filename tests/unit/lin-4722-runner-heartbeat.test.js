// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4722: the runner kit's `wait` sends Harbour's consumer heartbeat and machine report, so the Claude Code runner
 * is one more machine with health (lib/machine-reports.js). Witnesses, by the plan's promises:
 *   1. Harbour's own parser keeps what the kit sends, report whole, and the view reads ready for claude-code.
 *   2. Through the real runner door, a real `wait` makes the key a machine (seen lately, ready); a beat leaves the
 *      key's lastUsedAt alone (LIN-3647).
 *   3. Honest state: no beat before a poll answered, none after the wait returns; a failed poll ends the wait with no beat.
 *   4. A beat cannot hurt the wait: rejected, 500, 401 or never-settling, the wait ends on its own reason, promptly.
 *   5. instanceId: equal across waits of one login, different for another login, inside Harbour's pattern.
 * The contract row (the 6th) is tests/unit/runner-kit-contract.test.js's `heartbeat` witness.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import {
  runCommand, heartbeatBody, beatInstanceId, hostReading, WAIT_BEAT_MS, RUNNER_CONSUMER_KIND, SUBAGENT_MODEL_ALIASES
} from '../../lib/runner-kit/runner.mjs';
import { credentialStore } from '../../lib/runner-kit/broker.mjs';
import { parseHeartbeat } from '../../lib/consumer-heartbeat.js';
import { machineViewOf, isReadyFor } from '../../lib/machine-reports.js';
import { MachineReportStore } from '../../lib/machine-report-store.js';
import { ConsumerHeartbeatStore } from '../../lib/consumer-heartbeat-store.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { RUNNER_HEARTBEAT_PATH } from '../../lib/consumer-heartbeat-ingest.js';
import { ACME, buildApp } from './lib/proxy-fake-deps.js';

const OWNER = 'acct-owner-1111';
const TOKEN = 'runner-working-token-a';
const tmpRoot = () => (fs.existsSync('/tmp') ? '/tmp' : os.tmpdir());

/** A kit home logged in to `baseUrl` for workspace `urlKey` with `token`. */
function kitHome({ baseUrl = 'http://127.0.0.1:1', urlKey = ACME, token = TOKEN, ledger = { items: {} } } = {}) {
  const home = fs.mkdtempSync(path.join(tmpRoot(), 'lin4722-'));
  const dir = path.join(home, urlKey);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  credentialStore({ file: path.join(dir, 'runner.token') }).set(token);
  fs.writeFileSync(path.join(dir, 'runner.json'), JSON.stringify({
    baseUrl, urlKey, ownerAccountId: OWNER, expiresAt: new Date(Date.now() + 20 * 3600_000).toISOString()
  }));
  fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify(ledger));
  return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

/**
 * A recording fake Harbour. `poll` answers each poll in turn (the last repeats): a status, or 'throw'.
 * `beat` answers each heartbeat: a status, 'reject', or 'hang' (never settles, ignoring the abort).
 */
function fakeHarbour({ poll = [200], beat = 204 } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const route = new URL(String(url)).pathname;
    calls.push({ route, body: init.body ? JSON.parse(init.body) : null, at: Date.now() });
    if (route === '/api/proxy/runner/poll') {
      const r = poll[Math.min(polls++, poll.length - 1)];
      if (r === 'throw') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(r === 200 ? { items: [] } : { error: 'x' }), { status: r });
    }
    if (route === RUNNER_HEARTBEAT_PATH) {
      if (beat === 'reject') throw new TypeError('fetch failed');
      if (beat === 'hang') return new Promise(() => {});
      return new Response(null, { status: beat });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  return { calls, fetchImpl, beats: () => calls.filter((c) => c.route === RUNNER_HEARTBEAT_PATH) };
}

const wait = (home, fetchImpl, extra = {}) => runCommand(['wait', '--url-key', ACME], {
  home, fetchImpl, now: () => Date.now(), transcriptRoot: path.join(home, 'transcripts'),
  waitPollMs: 10, waitHeartbeatMs: 10, waitCapMs: 60, ...extra
});

describe('1. Harbour\'s parser keeps what the kit sends', () => {
  test('a wait\'s beat parses, its report is kept whole, and the machine reads ready for claude-code', async () => {
    const k = kitHome({ ledger: { items: { a: { itemId: 'a', state: 'running' }, b: { itemId: 'b', state: 'done' } } } });
    const h = fakeHarbour();
    try {
      assert.equal((await wait(k.home, h.fetchImpl)).reason, 'cap');
    } finally { k.cleanup(); }
    const [first] = h.beats();
    assert.ok(first, 'a beat was sent');
    const parsed = parseHeartbeat(first.body);
    assert.ok(parsed, 'Harbour\'s parser accepts the body');
    // Every field the kit sent survived the allowlist: nothing was dropped as unknown or invalid.
    assert.deepEqual(Object.keys(parsed), Object.keys(first.body));
    assert.deepEqual(parsed.report, first.body.report);
    assert.deepEqual(parsed.report, { harnesses: [{ id: 'claude-code', state: 'ready', models: ['opus', 'sonnet', 'haiku'] }] });
    assert.equal(parsed.consumerKind, RUNNER_CONSUMER_KIND);
    assert.equal(parsed.intervalMs, WAIT_BEAT_MS);
    assert.equal(parsed.pollIntervalMs, 10);
    assert.equal(parsed.activeSessionCount, 1, 'running ledger rows only');
    assert.equal(parsed.runnerContractVersion, 3);
    for (const absent of ['version', 'heldSessionCount', 'authStoppedWorkspaces']) assert.ok(!(absent in parsed), absent);
    const view = machineViewOf({ tokenId: 'k', consumerKind: parsed.consumerKind, receivedAt: new Date(), report: parsed.report });
    assert.equal(isReadyFor(view, 'claude-code'), true);
  });

  test('on win32 no load average is sent (no source, not a measured zero), and the beat still parses', () => {
    const body = heartbeatBody({ instanceId: 'runner-x', now: Date.now(), lastPollOkAt: Date.now() },
      { ...hostReading(), platform: 'win32', loadavg: [0, 0, 0] });
    assert.ok(!('loadAvg1' in body) && !('loadAvg5' in body) && !('loadAvg15' in body));
    assert.deepEqual(Object.keys(parseHeartbeat(body)), Object.keys(body));
  });
});

describe('2. through the real runner door, a wait makes the key a machine', () => {
  let dir, client, db;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin4722-db-'));
    client = new MangoClient(dir);
    await client.connect();
    db = client.db('linear-viewer');
  });
  after(async () => {
    if (client?.close) await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let machines, beatsStore, tokens;
  beforeEach(async () => {
    for (const c of ['machine-reports', 'consumer-heartbeats', 'proxy-tokens-4722']) await db.collection(c).deleteMany({});
    machines = new MachineReportStore({ collection: db.collection('machine-reports') });
    beatsStore = new ConsumerHeartbeatStore({ collection: db.collection('consumer-heartbeats') });
    tokens = new ProxyTokenStore({ collection: db.collection('proxy-tokens-4722') });
  });
  // The real token store behind the door; only the grants are stubbed, as a /runner copy's working key carries
  // `take` (public createToken cannot mint grants).
  const app = () => buildApp({
    consumerHeartbeatStore: beatsStore,
    machineReportStore: machines,
    proxyTokenStore: {
      validateToken: async (t, o) => { const r = await tokens.validateToken(t, o); return r && { ...r, grants: ['take', 'dispatch'] }; },
      listTokens: async () => [], describeRejectionCause: async () => null
    }
  });
  async function serve(a) {
    const server = a.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
  }

  test('a real wait against Harbour: listForWorkspace has one view for the key, seen lately and ready', async () => {
    const { token, tokenId } = await tokens.createToken(ACME, { label: null });
    const s = await serve(app());
    const k = kitHome({ baseUrl: s.base, token });
    try {
      const out = await runCommand(['wait', '--url-key', ACME], {
        home: k.home, now: () => Date.now(), transcriptRoot: path.join(k.home, 't'), waitPollMs: 10, waitHeartbeatMs: 10, waitCapMs: 80
      });
      assert.equal(out.reason, 'cap', JSON.stringify(out));
    } finally { k.cleanup(); await s.close(); }
    const views = await machines.listForWorkspace(ACME);
    assert.equal(views.length, 1);
    const [view] = views;
    assert.equal(view.tokenId, tokenId, 'keyed on the sending key');
    assert.equal(view.consumerKind, 'claude-code-runner');
    assert.equal(view.seenLately, true);
    assert.equal(isReadyFor(view, 'claude-code'), true);
    assert.deepEqual(view.report.harnesses[0].models, [...SUBAGENT_MODEL_ALIASES]);
  });

  test('the kit\'s beat leaves the key\'s lastUsedAt unchanged (LIN-3647)', async () => {
    const lastUsed = async (t) => (await tokens.collection.findOne({ tokenHash: tokens._hashToken(t) })).lastUsedAt;
    const { token } = await tokens.createToken(ACME, { label: null });
    const control = (await tokens.createToken('ctl', { label: 'control' })).token;
    const body = heartbeatBody({ instanceId: beatInstanceId(token), now: Date.now(), lastPollOkAt: Date.now(), pollIntervalMs: 30000, activeSessionCount: 0 });
    const s = await serve(app());
    try {
      const res = await fetch(`${s.base}${RUNNER_HEARTBEAT_PATH}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      assert.equal(res.status, 204);
    } finally { await s.close(); }
    // A control token's touch lands, so the beat's (if any) would have too.
    await tokens.validateToken(control);
    for (let i = 0; i < 200 && !(await lastUsed(control)); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(await lastUsed(control), 'control write landed');
    assert.equal(await lastUsed(token), null, 'the beat did not touch');
    assert.equal((await machines.listForWorkspace(ACME)).length, 1);
  });
});

describe('3. honest state', () => {
  test('no beat goes before the first poll has answered, and none after the wait returns', async () => {
    const k = kitHome();
    const h = fakeHarbour();
    try {
      await wait(k.home, h.fetchImpl, { waitBeatMs: 5, waitCapMs: 80 });
      const settledAt = h.calls.length;
      const firstPoll = h.calls.findIndex((c) => c.route === '/api/proxy/runner/poll');
      const firstBeat = h.calls.findIndex((c) => c.route === RUNNER_HEARTBEAT_PATH);
      assert.ok(firstPoll >= 0 && firstBeat > firstPoll, `poll ${firstPoll}, beat ${firstBeat}`);
      assert.ok(h.beats().length >= 2, 'beats repeat on the beat interval');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(h.calls.length, settledAt, 'nothing is sent after wait returns');
    } finally { k.cleanup(); }
  });

  for (const [name, poll, reason] of [['a poll answering 503', [503], 'error'], ['a poll that throws', ['throw'], 'network'], ['a 401 poll', [401], 'credential']]) {
    test(`${name}: the wait ends ${reason} and sends no beat`, async () => {
      const k = kitHome();
      const h = fakeHarbour({ poll });
      try {
        assert.equal((await wait(k.home, h.fetchImpl)).reason, reason);
      } finally { k.cleanup(); }
      assert.equal(h.beats().length, 0);
    });
  }
});

describe('4. a beat cannot hurt the wait', () => {
  for (const beat of ['reject', 500, 401, 'hang']) {
    test(`a heartbeat that ${typeof beat === 'number' ? `answers ${beat}` : (beat === 'hang' ? 'never settles' : 'rejects')}: wait ends on its own reason`, { timeout: 5000 }, async () => {
      const k = kitHome();
      const h = fakeHarbour({ beat });
      try {
        const t0 = Date.now();
        const out = await wait(k.home, h.fetchImpl, { waitBeatMs: 5, beatTimeoutMs: 30, beatDrainMs: 20 });
        assert.equal(out.reason, 'cap', JSON.stringify(out));
        assert.ok(h.beats().length >= 1, 'a beat was attempted');
        assert.ok(Date.now() - t0 < 1000, 'the wait was not held by the beat');
      } finally { k.cleanup(); }
    });
  }

  test('a hung beat frees its slot on timeout, so later beats still go', { timeout: 5000 }, async () => {
    const k = kitHome();
    const h = fakeHarbour({ beat: 'hang' });
    try {
      await wait(k.home, h.fetchImpl, { waitBeatMs: 5, beatTimeoutMs: 15, beatDrainMs: 5, waitCapMs: 150 });
    } finally { k.cleanup(); }
    assert.ok(h.beats().length >= 2, `beats: ${h.beats().length}`);
  });

  test('a wait that finds work on its first poll still beats once, and still reports the work', async () => {
    const k = kitHome();
    const item = { id: '55555555-5555-4555-8555-555555555555', prompt: 'p', kind: 'custom', dispatchedBy: OWNER, followUpTo: null, abort: false };
    const calls = [];
    const fetchImpl = async (url) => {
      const route = new URL(String(url)).pathname;
      calls.push(route);
      if (route === '/api/proxy/runner/poll') return new Response(JSON.stringify({ items: [item] }), { status: 200 });
      return new Response(null, { status: 204 });
    };
    try {
      const out = await wait(k.home, fetchImpl);
      assert.equal(out.reason, 'work', JSON.stringify(out));
    } finally { k.cleanup(); }
    assert.equal(calls.filter((r) => r === RUNNER_HEARTBEAT_PATH).length, 1);
  });
});

describe('5. instanceId', () => {
  test('equal across two waits of one login, different for another login\'s key, inside Harbour\'s pattern', async () => {
    const ids = [];
    for (const token of [TOKEN, TOKEN, 'runner-working-token-b']) {
      const k = kitHome({ token });
      const h = fakeHarbour();
      try { await wait(k.home, h.fetchImpl); } finally { k.cleanup(); }
      ids.push(h.beats()[0].body.instanceId);
    }
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[0], ids[2]);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9._-]{1,64}$/);
    assert.equal(ids[0], beatInstanceId(TOKEN));
    assert.ok(!ids[0].includes(TOKEN), 'the key is never in the id');
  });
});
