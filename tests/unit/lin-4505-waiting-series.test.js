// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4505: the Waiting rows read the committed series and the records store, and the frozen reader is gone.
 *
 * What these pin, on the committed fixture (tests/fixtures/stability-measures/waiting-series.json, six entries of the real
 * series; tests/unit/workshop/lin-4505-waiting-series-evidence.test.js holds them to it and the real series to the
 * 8 November reference, LIN-4764):
 *  - a commit the series does not hold is `not measured` with a reason naming it, never 0;
 *  - from the first imported record on, the Harbour row reads the open hand-offs to the project as of the commit's time,
 *    counting findings and questions, through the proxy (a stub client here, so no socket opens);
 *  - the gap between the LIN-4495 cutover and the import has no reading in either source, and the row says so;
 *  - the runner's lists are not read after the Harbour cutover (the LIN-4505 ruling): every later runner commit is a reason;
 *  - LIN-4764: with the series file absent (the public tree) every endpoint of both rows is `not measured` with a reason
 *    naming the file, before and after the records start, and no records read is made.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SERIES_URL, harbourEndpointAt, loadWaitingSeries, recordsReadingAt, runnerEndpointAt, seriesAbsentReason, seriesReadingAt,
} from '../../scripts/stability-measures-waiting.mjs';
import { STATUS, waitingRows } from '../../scripts/stability-measures-core.mjs';

const FIXTURE_SERIES_URL = new URL('../fixtures/stability-measures/waiting-series.json', import.meta.url);
const series = loadWaitingSeries(FIXTURE_SERIES_URL);
const COVERED_FROM = series.records.coveredFrom;
// The 8 November reference window's endpoints, as the fixture names them (the workshop test holds them to the reference).
const REF = series.reference;

/** A stub proxy client: records each path asked, answers with `body`. It never opens a socket. */
function stubClient(body, { ok = true, reason = 'HTTP 500' } = {}) {
  const paths = [];
  return {
    paths,
    get: async (path) => {
      paths.push(path);
      return ok ? { ok: true, status: 200, body } : { ok: false, status: 500, reason };
    },
  };
}

describe('the fixture series reads as the tool reads the committed one', () => {
  test('the reference window\'s endpoints read their counts: Harbour 0 and 56, the runner 0 and 10', () => {
    assert.deepStrictEqual(seriesReadingAt(series.harbour, REF.base), { count: 0 });
    assert.deepStrictEqual(seriesReadingAt(series.harbour, REF.head), { count: 56 });
    assert.deepStrictEqual(runnerEndpointAt({ series, sha: REF.runnerBase }), { count: 0 });
    assert.deepStrictEqual(runnerEndpointAt({ series, sha: REF.runnerHead }), { count: 10 });
  });
});

describe('the series is data: keys, values and coverage', () => {
  test('every key is a 12-character hex prefix, and every value is a count or a reason', () => {
    for (const side of [series.harbour, series.runner]) {
      for (const [key, value] of Object.entries(side.commits)) {
        assert.match(key, /^[0-9a-f]{12}$/, key);
        assert.ok(typeof value === 'number' ? Number.isInteger(value) && value >= 0 : typeof value === 'string' && value.length > 20, `${key}: ${value}`);
      }
    }
  });

  test('the Harbour cutover commit reads its reason, not a count: the lists were removed there', () => {
    const reading = seriesReadingAt(series.harbour, '81b5901834a7' + 'f'.repeat(28));
    assert.ok('reason' in reading, JSON.stringify(reading));
    assert.match(reading.reason, /LIN-4495|no ## Waiting section/);
  });

  test('a commit the series does not hold is a reason naming it, never a zero', () => {
    const reading = seriesReadingAt(series.runner, 'deadbeef'.repeat(5));
    assert.deepStrictEqual(Object.keys(reading), ['reason']);
    assert.match(reading.reason, /deadbeefdead is not in the committed Waiting series for simple-dispatcher/);
  });
});

describe('the Harbour row after the cutover reads the records, from the first imported record on', () => {
  test('the records reading counts open findings and questions to the project as of the commit time, and ignores other kinds and other addressees', async () => {
    const client = stubClient({ records: [
      { id: 'finding-a', kind: 'finding', state: 'open', to: 'project' },
      { id: 'question-b', kind: 'question', state: 'open', to: 'project' },
      { id: 'task-c', kind: 'task', state: 'open', to: 'project' },
    ] });
    const reading = await recordsReadingAt(client, '2026-11-25T10:00:00+00:00');
    assert.deepStrictEqual(reading, { count: 2 });
    assert.deepStrictEqual(client.paths, ['/records?to=project&state=open&asOf=2026-11-25T10%3A00%3A00.000Z']);
  });

  test('a failed proxy read is a reason, never a zero', async () => {
    const reading = await recordsReadingAt(stubClient({}, { ok: false, reason: 'proxy unreachable: refused' }), '2026-11-25T10:00:00Z');
    assert.deepStrictEqual(reading, { reason: 'records read: proxy unreachable: refused' });
  });

  test('a commit at or after coveredFrom with a client reads the records', async () => {
    const client = stubClient({ records: [{ id: 'finding-a', kind: 'finding', state: 'open', to: 'project' }] });
    const reading = await harbourEndpointAt({ series, sha: 'f'.repeat(40), date: '2026-11-21T09:00:00+00:00', client });
    assert.deepStrictEqual(reading, { count: 1 });
  });

  test('without --api, a commit after coveredFrom is a reason that names the proxy', async () => {
    const reading = await harbourEndpointAt({ series, sha: 'f'.repeat(40), date: '2026-11-21T09:00:00+00:00', client: null });
    assert.match(reading.reason, /no --api given/);
  });
});

describe('the gap between the cutover and the import has no reading, and the row says so', () => {
  const GAP_SHA = 'e'.repeat(40);
  const GAP_DATE = '2026-11-19T22:00:00+00:00';

  test('a commit after the cutover and before the first imported record is not measured, with the dates in its reason', async () => {
    const reading = await harbourEndpointAt({ series, sha: GAP_SHA, date: GAP_DATE, client: stubClient({ records: [] }) });
    assert.ok('reason' in reading, JSON.stringify(reading));
    assert.match(reading.reason, /LIN-4495 cutover/);
    assert.ok(reading.reason.includes(COVERED_FROM), 'the reason names the coverage start');
  });

  test('the gap is an honest not measured in the Waiting rows: the Harbour row and the total both read not measured', async () => {
    const harbour = {
      base: { count: 56 },
      head: await harbourEndpointAt({ series, sha: GAP_SHA, date: GAP_DATE, client: null }),
    };
    const runner = { base: { count: 10 }, head: { reason: 'after the cutover' } };
    const [h, r, total] = waitingRows({ harbour, runner, landings: 4 });
    assert.equal(h.status, STATUS.NOT_MEASURED);
    assert.equal(r.status, STATUS.NOT_MEASURED);
    assert.equal(total.status, STATUS.NOT_MEASURED, 'a total never sums a half-read window');
  });
});

describe('the runner after the Harbour cutover: its lists are history, not read', () => {
  test('a runner commit after 19 Nov 19:39Z is not in the series, so it is a reason', () => {
    const reading = runnerEndpointAt({ series, sha: 'a'.repeat(40) });
    assert.ok('reason' in reading);
    assert.match(reading.reason, /up to 2026-11-19T19:39:50Z/);
  });

  test('a window endpoint after the cutover reads not measured for the runner, even at a runner commit from before it (the ruling)', () => {
    const lastBefore = '4dc83d1e582f' + '0'.repeat(28);
    assert.deepStrictEqual(runnerEndpointAt({ series, sha: lastBefore, date: '2026-11-14T11:09:44+00:00' }), { count: series.runner.commits['4dc83d1e582f'] });
    const reading = runnerEndpointAt({ series, sha: lastBefore, date: '2026-11-19T19:39:51+00:00' });
    assert.ok('reason' in reading);
    assert.match(reading.reason, /not read after the Harbour cutover/);
  });

  test('waiting.runner and waiting.total read not measured for a window whose head is after the cutover', () => {
    const harbour = { base: { count: 0 }, head: { count: 56 } };
    const runner = { base: { count: 0 }, head: { reason: 'after the cutover' } };
    const [, r, total] = waitingRows({ harbour, runner, landings: 3 });
    assert.equal(r.status, STATUS.NOT_MEASURED);
    assert.equal(total.status, STATUS.NOT_MEASURED);
  });
});

test('the series file is the one the tool reads: its location is beside the stability README', () => {
  assert.equal(SERIES_URL.pathname.endsWith('docs/reviews/stability-measures/waiting-series.json'), true);
});

// LIN-4764: the series is LinearViewer's history and stays out of the public tree. There the tool still runs, and both
// Waiting rows say why they have no reading. Seen red before the fix: loadWaitingSeries threw ENOENT on the absent file.
describe('with the series file absent, every endpoint is not measured with its reason (LIN-4764)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waiting-series-'));
  const missing = pathToFileURL(join(dir, 'waiting-series.json'));
  const absent = loadWaitingSeries(missing);
  const AFTER_RECORDS = '2026-11-25T10:00:00+00:00';
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('an absent series loads as its reason, naming the file and how to give one; it does not throw', () => {
    assert.deepStrictEqual(absent, { absent: seriesAbsentReason(missing) });
    assert.match(absent.absent, /^no committed Waiting series at .*waiting-series\.json: /);
    assert.match(absent.absent, /--waiting-series <file>/);
    assert.match(seriesAbsentReason(SERIES_URL), /^no committed Waiting series at docs\/reviews\/stability-measures\/waiting-series\.json: /, 'a path in this repository is shown repo-relative');
  });

  test('a pre-cutover commit reads the reason in both rows, and the total is not measured, never 0', async () => {
    const harbour = {
      base: await harbourEndpointAt({ series: absent, sha: REF.base, date: '2026-11-08T17:10:36Z', client: null }),
      head: await harbourEndpointAt({ series: absent, sha: REF.head, date: '2026-11-12T17:00:00Z', client: null }),
    };
    const runner = { base: runnerEndpointAt({ series: absent, sha: REF.runnerBase }), head: runnerEndpointAt({ series: absent, sha: REF.runnerHead, date: '2026-11-12T17:00:00Z' }) };
    for (const reading of [harbour.base, harbour.head, runner.base, runner.head]) assert.deepStrictEqual(reading, { reason: absent.absent });
    const rows = waitingRows({ harbour, runner, landings: 114 });
    assert.deepStrictEqual(rows.map((r) => r.status), [STATUS.NOT_MEASURED, STATUS.NOT_MEASURED, STATUS.NOT_MEASURED]);
    for (const r of rows) assert.ok(r.value === null && r.reason.length > 0, `${r.key}: ${JSON.stringify(r)}`);
    assert.ok(rows[0].reason.includes(absent.absent), rows[0].reason);
  });

  test('a commit after the records start reads the reason too, and makes no records read, even with a client', async () => {
    const client = stubClient({ records: [] });
    assert.deepStrictEqual(await harbourEndpointAt({ series: absent, sha: 'f'.repeat(40), date: AFTER_RECORDS, client }), { reason: absent.absent });
    assert.deepStrictEqual(client.paths, [], 'without the series the records start is unknown, so a read could give a false 0');
  });

  test('a series file that is there but is not the series still throws (unchanged by LIN-4764)', () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ harbour: { commits: {} } }));
    assert.throws(() => loadWaitingSeries(pathToFileURL(bad)), /runner has no commits/);
    writeFileSync(bad, 'not json');
    assert.throws(() => loadWaitingSeries(pathToFileURL(bad)), SyntaxError);
  });
});
