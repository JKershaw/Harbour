// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4714: the machine report on the heartbeat. What the parser accepts (and drops whole), the store
 * that keeps the latest one per sending key, and the one reader that says "seen lately" and "ready".
 * tests/fixtures/machine-report.json is the example Harbour posts and reads back; Simple Dispatcher
 * pins it (LIN-4713).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import {
  parseHeartbeat, isMachineReport, REPORT_LIMITS, HARNESS_STATES, OPTIONAL_FIELDS
} from '../../lib/consumer-heartbeat.js';
import { MachineReportStore, MACHINE_REPORT_TTL_MS } from '../../lib/machine-report-store.js';
import { machineViewOf, isReadyFor } from '../../lib/machine-reports.js';
import { NOBODY_LISTENING_MS } from '../../lib/consumer-poll-warning.js';
import { LIFETIME_PROFILES } from '../../lib/proxy-scopes.js';
import { createHourlyCleanupRun } from '../../lib/hourly-cleanup.js';

import { FIXTURE, fixtureReport as fixture, largestReport } from '../helpers/machine-report.js';

const minimal = () => ({
  schema: 1, consumerKind: 'simple-dispatcher', instanceId: 'abc-123',
  sentAt: '2026-12-07T12:00:00.000Z', intervalMs: 60000
});

describe('the report Harbour accepts (parser)', () => {
  test('report is the last optional field', () => {
    assert.equal(OPTIONAL_FIELDS.at(-1), 'report');
  });

  test('the fixture report is accepted and kept as sent', () => {
    assert.ok(isMachineReport(fixture()));
    assert.deepEqual(parseHeartbeat({ ...minimal(), report: fixture() }).report, FIXTURE);
  });

  test('the smallest report is one harness with an id and a state', () => {
    for (const state of HARNESS_STATES) {
      assert.ok(isMachineReport({ harnesses: [{ id: 'codex', state }] }), state);
    }
  });

  // Each breaks the guard in one place; the whole report goes and the beat survives.
  const hostile = {
    'not an object': 'claude-code ready',
    'an array': [{ id: 'codex', state: 'ready' }],
    'no harnesses': { profile: 'trusted' },
    'empty harnesses': { harnesses: [] },
    'unknown top-level key (a hostname)': { ...fixture(), hostname: 'johns-laptop' },
    'unknown harness key (a fix text)': { harnesses: [{ id: 'codex', state: 'needs-login', fix: 'run codex login' }] },
    'unknown state': { harnesses: [{ id: 'codex', state: 'broken' }] },
    'a path as an id': { harnesses: [{ id: '/Users/<name>/.codex', state: 'ready' }] },
    'an email as a model': { harnesses: [{ id: 'codex', state: 'ready', models: ['john@example.com'] }] },
    'a path as a model': { harnesses: [{ id: 'codex', state: 'ready', models: ['/opt/models/llama'] }] },
    'a newline in the version': { harnesses: [{ id: 'codex', state: 'ready', version: '1.0\nuser=john' }] },
    'a 41-character version': { harnesses: [{ id: 'codex', state: 'ready', version: 'v'.repeat(REPORT_LIMITS.maxVersionLength + 1) }] },
    'a free-text login expiry': { harnesses: [{ id: 'codex', state: 'ready', loginExpiresAt: 'tomorrow, ask john' }] },
    'a nested object as a model': { harnesses: [{ id: 'codex', state: 'ready', models: [{ id: 'gpt' }] }] },
    'a nested object as the profile': { ...fixture(), profile: { name: 'trusted' } },
    'a 9th harness': { harnesses: Array.from({ length: REPORT_LIMITS.maxHarnesses + 1 }, (_, i) => ({ id: `h${i}`, state: 'ready' })) },
    'a 65th model': { harnesses: [{ id: 'codex', state: 'ready', models: Array.from({ length: REPORT_LIMITS.maxModels + 1 }, (_, i) => `m${i}`) }] },
    'the same harness twice': { harnesses: [{ id: 'codex', state: 'ready' }, { id: 'codex', state: 'needs-login' }] },
    'an unknown opens': { ...fixture(), opens: 'fullscreen' },
    'a 33-character terminal': { ...fixture(), terminal: 't'.repeat(REPORT_LIMITS.maxTerminalLength + 1) },
    'more than 8 KB': {
      harnesses: Array.from({ length: 8 }, (_, i) => ({
        id: `h${i}`, state: 'ready', models: Array.from({ length: 64 }, (_, j) => `model-${j}`.padEnd(30, 'x'))
      }))
    }
  };
  for (const [name, report] of Object.entries(hostile)) {
    test(`${name}: the report is dropped whole and the rest of the beat is kept`, () => {
      assert.equal(isMachineReport(report), false);
      assert.deepEqual(parseHeartbeat({ ...minimal(), activeSessionCount: 1, report }), { ...minimal(), activeSessionCount: 1 });
    });
  }

  test('a __proto__ key from JSON is an unknown key, not a way in', () => {
    const report = JSON.parse('{"harnesses":[{"id":"codex","state":"ready","__proto__":{"polluted":1}}]}');
    assert.equal(isMachineReport(report), false);
    assert.equal({}.polluted, undefined);
  });

  test('the 8 KB bound is the serialised report, inclusive: the largest report passes, one more model fails', () => {
    const big = largestReport();
    const bytes = Buffer.byteLength(JSON.stringify(big));
    assert.ok(bytes <= REPORT_LIMITS.maxBytes && bytes > REPORT_LIMITS.maxBytes - 90, `largest report is ${bytes} bytes`);
    assert.ok(isMachineReport(big));
    const over = structuredClone(big);
    over.harnesses.find(h => h.models.length < REPORT_LIMITS.maxModels).models.push('y'.repeat(80));
    assert.equal(isMachineReport(over), false);
  });
});

describe('machineViewOf and isReadyFor (the one reader)', () => {
  const t0 = new Date('2026-12-07T12:00:00.000Z');
  const doc = (report = fixture()) => ({ tokenId: 'key-1', consumerKind: 'simple-dispatcher', receivedAt: t0, report });

  test('seen lately up to and including NOBODY_LISTENING_MS, not after (the poll warning\'s boundary)', () => {
    assert.equal(NOBODY_LISTENING_MS, 20 * 60 * 1000);
    assert.equal(machineViewOf(doc(), new Date(t0.getTime() + NOBODY_LISTENING_MS)).seenLately, true);
    assert.equal(machineViewOf(doc(), new Date(t0.getTime() + NOBODY_LISTENING_MS + 1)).seenLately, false);
    const quiet = machineViewOf(doc(), new Date(t0.getTime() + 21 * 60 * 1000));
    assert.equal(quiet.seenLately, false);
    assert.deepEqual(quiet.report, FIXTURE, 'a quiet machine still reads its last report');
    assert.equal(quiet.ageMs, 21 * 60 * 1000);
    assert.equal(quiet.receivedAt, t0.toISOString());
  });

  test('ready for a harness only when seen lately and that harness says ready', () => {
    const fresh = machineViewOf(doc(), new Date(t0.getTime() + 60000));
    assert.equal(isReadyFor(fresh, 'claude-code'), true);
    assert.equal(isReadyFor(fresh, 'codex'), false, 'needs-login is not ready');
    assert.equal(isReadyFor(fresh, 'opencode'), false, 'not-installed is not ready');
    assert.equal(isReadyFor(fresh, 'antigravity'), false, 'unknown is not ready');
    assert.equal(isReadyFor(fresh, 'missing'), false);
    const quiet = machineViewOf(doc(), new Date(t0.getTime() + NOBODY_LISTENING_MS + 1));
    assert.equal(isReadyFor(quiet, 'claude-code'), false, 'not seen lately is not ready');
    assert.equal(isReadyFor(machineViewOf(doc(null), t0), 'claude-code'), false, 'no report is not ready');
    assert.equal(isReadyFor(null, 'claude-code'), false);
  });
});

describe('MachineReportStore', () => {
  let dir, client, collection, store;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'machine-reports-'));
    client = new MangoClient(dir);
    await client.connect();
    collection = client.db('linear-viewer').collection('machine-reports');
  });
  after(async () => {
    if (client?.close) await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await collection.deleteMany({});
    store = new MachineReportStore({ collection });
  });
  const t0 = new Date('2026-12-07T12:00:00.000Z');
  const parsed = (extra = {}) => ({ ...minimal(), ...extra });

  test('keeps for the longest a key lives (the standing profile), so a quiet machine does not vanish', async () => {
    assert.equal(MACHINE_REPORT_TTL_MS, LIFETIME_PROFILES.standing.workingTtlSeconds * 1000);
    assert.ok(MACHINE_REPORT_TTL_MS > NOBODY_LISTENING_MS);
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed({ report: fixture() }), now: t0 });
    const doc = await collection.findOne({ _id: 'ws::key-1' });
    assert.equal(doc.expiresAt.getTime(), t0.getTime() + MACHINE_REPORT_TTL_MS);
    assert.deepEqual(Object.keys(doc).sort(), ['_id', 'consumerKind', 'expiresAt', 'receivedAt', 'report', 'tokenId', 'urlKey']);
  });

  test('one doc per key: a restart (new instanceId) replaces it, a second key sharing the label adds one', async () => {
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed({ instanceId: 'run-a', report: fixture() }), now: t0 });
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed({ instanceId: 'run-b', report: fixture() }), now: new Date(t0.getTime() + 1000) });
    await store.record({ urlKey: 'ws', tokenId: 'key-2', parsed: parsed({ instanceId: 'run-a' }), now: t0 });
    assert.equal(await collection.countDocuments({}), 2);
    const views = await store.listForWorkspace('ws', new Date(t0.getTime() + 2000));
    assert.deepEqual(views.map(v => v.tokenId), ['key-1', 'key-2'], 'newest beat first');
  });

  test('a beat without a report clears the previous one rather than keeping it under a fresh time', async () => {
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed({ report: fixture() }), now: t0 });
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed(), now: new Date(t0.getTime() + 60000) });
    const [view] = await store.listForWorkspace('ws', new Date(t0.getTime() + 60000));
    assert.equal(view.report, null);
  });

  test('no tokenId writes nothing', async () => {
    assert.equal(await store.record({ urlKey: 'ws', tokenId: null, parsed: parsed({ report: fixture() }), now: t0 }), false);
    assert.equal(await collection.countDocuments({}), 0);
  });

  test('a read is scoped to its workspace', async () => {
    await store.record({ urlKey: 'ws-a', tokenId: 'key-1', parsed: parsed({ report: fixture() }), now: t0 });
    assert.deepEqual(await store.listForWorkspace('ws-b', t0), []);
    assert.equal((await store.listForWorkspace('ws-a', t0)).length, 1);
  });

  test('21 minutes on, the machine is still listed, as not seen lately', async () => {
    await store.record({ urlKey: 'ws', tokenId: 'key-1', parsed: parsed({ report: fixture() }), now: t0 });
    const [view] = await store.listForWorkspace('ws', new Date(t0.getTime() + 21 * 60 * 1000));
    assert.equal(view.seenLately, false);
    assert.deepEqual(view.report, FIXTURE);
  });

  test('past expiresAt it is not read before the sweep, and the hourly sweep deletes it', async () => {
    const old = new Date(Date.now() - MACHINE_REPORT_TTL_MS - 60000);
    await store.record({ urlKey: 'ws', tokenId: 'key-old', parsed: parsed(), now: old });
    await store.record({ urlKey: 'ws', tokenId: 'key-new', parsed: parsed() });
    assert.deepEqual((await store.listForWorkspace('ws')).map(v => v.tokenId), ['key-new']);
    assert.equal(await collection.countDocuments({}), 2);
    const logs = [];
    const noop = { cleanup: async () => 0 };
    await createHourlyCleanupRun({
      dispatchQueueStore: noop, freeTierStore: noop, proxyTokenStore: noop, observationSessionsStore: noop,
      harbourFeedbackTokenStore: noop, observerStateStore: noop, observerShadowLogStore: noop, sessionStore: noop,
      consumerHeartbeatStore: noop, machineReportStore: store,
      logger: { log: (...a) => logs.push(a.join(' ')), error() {} }
    })();
    assert.equal(await collection.countDocuments({}), 1);
    assert.ok(logs.includes('Machine report cleanup: removed 1 expired machine reports'));
  });

  test('cleanup never throws', async () => {
    const real = console.error; console.error = () => {};
    try {
      const bad = new MachineReportStore({ collection: { deleteMany: async () => { throw new Error('down'); } } });
      assert.equal(await bad.cleanup(), 0);
    } finally { console.error = real; }
  });
});

test('model ids keep their real shapes: OpenRouter slugs, tags and a Vertex @version', () => {
  for (const m of ['opus', 'gpt-5.5', 'openai/gpt-5.5-codex', 'qwen3:32b', 'claude-sonnet-4@20250514', 'anthropic/claude-opus-4.5+beta']) {
    assert.ok(isMachineReport({ harnesses: [{ id: 'codex', state: 'ready', models: [m] }] }), m);
  }
});

// LIN-4714: the doors take the store as optional (test apps build them without it), so production wiring is
// what keeps reports from being silently dropped. Both route factories in server.js get it, and the proxy
// routes forward it to the runner door.
test('server.js hands the machine report store to both heartbeat doors, and routes/proxy.js forwards it', () => {
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const server = read('server.js');
  assert.match(server, /new MachineReportStore\(\{ collection: db\.collection\('machine-reports'\) \}\)/);
  for (const factory of ['createDispatchRoutes', 'createProxyRoutes']) {
    const call = server.slice(server.indexOf(`app.use(${factory}({`), server.indexOf('}))', server.indexOf(`app.use(${factory}({`)));
    assert.match(call, /\bmachineReportStore\b/, `${factory} gets machineReportStore`);
  }
  const proxy = read('routes/proxy.js');
  const runner = proxy.slice(proxy.indexOf('createProxyRunnerRoutes({'), proxy.indexOf('}))', proxy.indexOf('createProxyRunnerRoutes({')));
  assert.match(runner, /\bmachineReportStore\b/);
  for (const p of ['routes/dispatch.js', 'routes/proxy-runner.js']) {
    assert.match(read(p), /createHeartbeatIngest\(\{\s*store: consumerHeartbeatStore,\s*machineReportStore,/, p);
  }
});
