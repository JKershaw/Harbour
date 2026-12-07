// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4769 (LIN-4765 piece 2): a question is answered or dismissed while its run is still working, the answer is saved at once,
 * and the run gets it when it next pauses, never mid-turn. Through HTTP, over the real records store, the real dispatch store and
 * the real factory (routes/question-answers.js -> lib/question-answers.js -> lib/follow-up-dispatch.js enqueueFollowUp ->
 * createDispatchItem), so every row checked here is the row production writes; the runner's side is the runner kit's own poll
 * decision (lib/runner-kit/runner.mjs, the LIN-4768 busy hold), fed the target step Harbour serves
 * (`GET /api/proxy/dispatch/:id` `stepState`, read here through the same `stepViewOfId`).
 *
 * Witnesses (each failed before the change: the route refused a working run 409 whole and wrote nothing; a resume
 * carried no `queueIfBusy`, no 7-day life and no `resumesQuestion`; the stop sweep cancelled only wakes):
 *   - the ticket's test: an answer given mid-turn is held (one queued follow-up, addressed to the run, `queueIfBusy`, never
 *     forced), the kit leaves it while the run works and takes that same single row once the run pauses `[blocked]`;
 *   - its queue life is the 7-day record window; a follow-up enqueued without one keeps the store's 24 h;
 *   - a stop after the answer was held cancels the held row (an abort row's `[aborted]`, and the halt sweep's direct `[aborted]`
 *     on the run's own row): archived `cancelled`, nothing left in the poll for the run, the decision and `answered` stand;
 *     a queued question resume for another run is left; a `[skipped]` abort cancels nothing;
 *   - done-when 4: with no runner pickup at all, the next stage's brief on the task lists the decision under what stands;
 *   - the credential of a resume to a twice-resumed run is read from the anchor's recorded declaration.
 */
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { fixedIdOf } from '../../lib/records/refs.js';
import { resumesQuestion, RESUME_ACTION } from '../../lib/prompts/question-resume.js';
import { composeRunBrief } from '../../lib/records/run-brief.js';
import { enqueueFollowUp } from '../../lib/follow-up-dispatch.js';
import { QUESTION_RESUME_LIFE_MS } from '../../lib/question-answers.js';
import { REAP_INACTIVITY_MS } from '../../lib/run-liveness.js';
import { preConfirmDecision } from '../../lib/runner-kit/runner.mjs';
import { createQuestionAnswerRoutes } from '../../routes/question-answers.js';

const URL_KEY = 'lin-4769-held';
const WS_ID = 'ws-lin-4769';
const OWNER = 'acct-owner';
const TOKEN = 'runner-token';
const DAY = 86400000;
const ABORTED = '[aborted] Cancelled running session (stopped by operator).';
const harness = createMangoTmpdir('lin-4769-held-');
let db;
let records;
let dispatch;
let writes;
let server;
let base;

before(() => harness.connect());
after(() => harness.close());

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = null;
});

beforeEach(async () => {
  db = harness.freshDb();
  await db.collection(RECORDS_COLLECTION).createIndex({ urlKey: 1, id: 1, v: 1 }, { unique: true });
  records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  dispatch = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: db.collection('dispatch-history') });
  writes = createRecordWrites({ recordsStore: records, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation'], listPeople: async () => [] });
  const app = express();
  app.use(express.json());
  app.use(createQuestionAnswerRoutes({
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: URL_KEY, id: WS_ID }; req.session = { accountId: OWNER, workspaces: [] }; next(); },
    recordsStore: records,
    dispatchQueueStore: dispatch,
    workspacePreferencesStore: null,
    proxyTokenStore: { async createToken() { return { token: 'minted' }; } },
    workspaceOwnerCheck: async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' }),
  }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

async function post(path, body = {}) {
  const res = await fetch(`${base}/workspace/${URL_KEY}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** A stage run the real way: enqueued, then taken by the runner. With no marker posted its step reads `working`. */
async function workingRun() {
  const row = await dispatch.addItem(URL_KEY, { prompt: 'work', kind: 'implementation', issueIdentifier: 'LIN-9', target: 'cli', dispatchedBy: OWNER });
  await dispatch.takeItem(row._id, URL_KEY, TOKEN);
  return row._id;
}

const postOn = (id, message) => dispatch.addFeedback(id, URL_KEY, { message }, TOKEN);

/** The task for LIN-9 and a question asked in it by `run`. */
async function taskQuestion(run, { asks = 'Which way?' } = {}) {
  const task = (await records.ensureTask(URL_KEY, { identifier: 'LIN-9', asked: 'LIN-9 asked', closed: false, closedReason: null }, { by: 'harbour' })).id;
  const snap = await writes.add({ urlKey: URL_KEY, kind: 'question', by: 'implementation', pass: run, input: { in: task, asks, options: ['left', 'right'], recommended: 'left', 'if-unanswered': 'pick left', to: 'project' } });
  assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
  return { task, q: snap.record.id };
}

/** Every row addressed to `run`, wherever it sits now. */
async function rowsTo(run) {
  const queued = (await dispatch.collection.find({ urlKey: URL_KEY, followUpTo: run }).toArray());
  const archived = (await dispatch.historyCollection.find({ urlKey: URL_KEY, followUpTo: run }).toArray());
  return { queued, archived };
}

/** The runner kit's poll-time decision on `item`, as the kit makes it: the ledger knows the run's subagent; the target step is Harbour's. */
async function kitDecision(item, run) {
  const ledger = { items: { [run]: { itemId: run, stepId: run, agentId: 'agent-1', state: 'running', takenAt: new Date().toISOString() } } };
  const targetStep = (await dispatch.stepViewOfId(URL_KEY, item.followUpTo))?.stepState ?? 'unreadable';
  return preConfirmDecision(item, { ledger, targetStep, ownerAccountId: OWNER, tokenExpiresAt: new Date(Date.now() + DAY).toISOString(), halt: null });
}

describe('the ticket\'s test: an answer given mid-turn is held, then delivered once the run pauses', () => {
  test('saved at once, one held follow-up the kit leaves while the run works and takes once it parks [blocked]', async () => {
    const run = await workingRun();
    assert.equal((await dispatch.stepViewOfId(URL_KEY, run)).stepState, 'working', 'the run is mid-turn');
    const { task, q } = await taskQuestion(run);

    const out = await post(`/questions/${q}/answer`, { option: 'right', words: 'Go right.' });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.resumed, true);
    assert.equal(out.body.held, true, 'the answer says it is held for the run');
    // Saved at once: the decision stands in the task and the question is answered.
    const decision = await records.current(URL_KEY, fixedIdOf('decision', q, 'answer'));
    assert.equal(decision.in, task);
    assert.equal(decision.fields.answer, 'right');
    assert.equal((await records.current(URL_KEY, q)).state, 'answered');

    // Exactly one queued follow-up, addressed to the run, carrying the marker, waiting its turn, never forced.
    const { queued } = await rowsTo(run);
    assert.equal(queued.length, 1);
    const held = queued[0];
    assert.ok(resumesQuestion(held.prompt, q, RESUME_ACTION.ANSWER));
    assert.equal(held.queueIfBusy, true);
    assert.equal(held.force, false);
    assert.equal(held.resumesQuestion, q);
    assert.equal(held.stepId, run, 'it continues the run\'s own step');

    // The runner, while the run works: it leaves the row unclaimed.
    const [polledBusy] = (await dispatch.pollAvailable(URL_KEY)).filter((i) => i.followUpTo === run);
    assert.equal(polledBusy.id ?? polledBusy._id, held._id);
    assert.equal(polledBusy.queueIfBusy, true, 'the poll hands the runner the hold flag');
    assert.deepEqual(await kitDecision(polledBusy, run), { decision: 'leave', reason: 'queued-busy' });

    // The run pauses: it parks [blocked]. The same single row is now taken.
    await postOn(run, '[blocked] waiting on something else');
    assert.equal((await dispatch.stepViewOfId(URL_KEY, run)).stepState, 'waiting');
    const polled = (await dispatch.pollAvailable(URL_KEY)).filter((i) => i.followUpTo === run);
    assert.equal(polled.length, 1, 'still one row, no second resume');
    assert.equal(polled[0].id ?? polled[0]._id, held._id);
    assert.equal((await kitDecision(polled[0], run)).decision, 'take');

    // A second press finds the question settled and makes no second row.
    const again = await post(`/questions/${q}/answer`, { option: 'right', words: 'Go right.' });
    assert.equal(again.status, 409);
    assert.equal((await rowsTo(run)).queued.length, 1);
  });

  test('a dismissal while the run works is held the same way', async () => {
    const run = await workingRun();
    const { q } = await taskQuestion(run);
    const out = await post(`/questions/${q}/dismiss`);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.held, true);
    assert.equal((await records.current(URL_KEY, q)).state, 'dismissed');
    const { queued } = await rowsTo(run);
    assert.equal(queued.length, 1);
    assert.ok(resumesQuestion(queued[0].prompt, q, RESUME_ACTION.DISMISSAL));
    assert.equal(queued[0].queueIfBusy, true);
    assert.equal(queued[0].force, false);
  });
});

describe('the held life (finding-a42d40c9)', () => {
  test('a question\'s follow-up waits up to the 7-day record window; a follow-up enqueued without a life keeps 24 h', async () => {
    assert.equal(QUESTION_RESUME_LIFE_MS, REAP_INACTIVITY_MS);
    const run = await workingRun();
    const { q } = await taskQuestion(run);
    const before = Date.now();
    await post(`/questions/${q}/answer`, { option: 'left' });
    const [held] = (await rowsTo(run)).queued;
    const life = new Date(held.expiresAt).getTime() - before;
    assert.ok(Math.abs(life - 7 * DAY) < 60_000, `held life ${life} ms is not about 7 days`);

    // Another follow-up through the same composition, with no life asked for: the store's 24 h, and no question named.
    const other = await enqueueFollowUp({
      dispatchQueueStore: dispatch, workspacePreferencesStore: null, proxyTokenStore: { async createToken() { return { token: 'minted' }; } },
      urlKey: URL_KEY, prompt: 'a note', baseUrl: 'http://127.0.0.1', dispatchedBy: OWNER,
      ownerCheck: async () => ({ status: 'owner' }), workspaceId: WS_ID, followUpTo: run, target: 'cli', force: false, runId: run,
    });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    const row = await dispatch.collection.findOne({ _id: other.body.itemId });
    const otherLife = new Date(row.expiresAt).getTime() - before;
    assert.ok(Math.abs(otherLife - DAY) < 60_000, `default life ${otherLife} ms is not about 24 h`);
    assert.equal('resumesQuestion' in row, false, 'its key set is unchanged');
    assert.equal(row.queueIfBusy, false);
  });
});

describe('a stop after the answer was held cancels the held row (finding-8a6332b6)', () => {
  /** Answer `q` mid-turn and return the held row. */
  async function holdAnswer(run) {
    const { q } = await taskQuestion(run);
    const out = await post(`/questions/${q}/answer`, { option: 'left', words: 'take the left' });
    assert.equal(out.body.held, true, JSON.stringify(out.body));
    const [held] = (await rowsTo(run)).queued;
    return { q, held };
  }

  async function assertCancelled(run, q, held) {
    const { queued, archived } = await rowsTo(run);
    assert.equal(queued.length, 0, 'nothing is left queued for the stopped run');
    const gone = archived.find((r) => r._id === held._id);
    assert.equal(gone?.status, 'cancelled');
    assert.equal(gone.resumesQuestion, q, 'the archive keeps the field');
    assert.equal((await dispatch.pollAvailable(URL_KEY)).filter((i) => i.followUpTo === run).length, 0, 'the poll has nothing for that run');
    assert.ok(await records.current(URL_KEY, fixedIdOf('decision', q, 'answer')), 'the decision stands');
    assert.equal((await records.current(URL_KEY, q)).state, 'answered', 'the question stays answered');
  }

  test('an abort row\'s [aborted] cancels it', async () => {
    const run = await workingRun();
    const { q, held } = await holdAnswer(run);
    const abort = await dispatch.addItem(URL_KEY, { abort: true, abortTo: run, target: 'cli' });
    assert.equal((await rowsTo(run)).queued.length, 1, 'enqueueing the abort alone cancels nothing');
    await dispatch.takeItem(abort._id, URL_KEY, TOKEN);
    await postOn(abort._id, ABORTED);
    await assertCancelled(run, q, held);
  });

  test('the halt sweep\'s direct [aborted] on the run\'s own row cancels it', async () => {
    const run = await workingRun();
    const { q, held } = await holdAnswer(run);
    await postOn(run, ABORTED);
    await assertCancelled(run, q, held);
  });

  test('a queued question resume for another run is left alone', async () => {
    const run = await workingRun();
    const other = await workingRun();
    await holdAnswer(run);
    const { q: otherQ } = await taskQuestion(other, { asks: 'Other?' });
    await post(`/questions/${otherQ}/answer`, { option: 'left' });
    await postOn(run, ABORTED);
    const left = (await rowsTo(other)).queued;
    assert.equal(left.length, 1, 'the other run keeps its held answer');
    assert.equal(left[0].resumesQuestion, otherQ);
  });

  test('a [skipped] abort (a human-continued session) cancels nothing', async () => {
    const run = await workingRun();
    const { held } = await holdAnswer(run);
    const abort = await dispatch.addItem(URL_KEY, { abort: true, abortTo: run, target: 'cli' });
    await dispatch.takeItem(abort._id, URL_KEY, TOKEN);
    await postOn(abort._id, '[skipped] the session was continued by a person');
    const { queued } = await rowsTo(run);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]._id, held._id);
  });
});

describe('done-when 4: if the run ends without taking it, the next step reads the answer', () => {
  test('with no runner pickup at all, the next stage\'s brief on the task lists the held answer under what stands', async () => {
    const run = await workingRun();
    const { task, q } = await taskQuestion(run);
    const out = await post(`/questions/${q}/answer`, { option: 'left', words: 'Keep the old flag too.' });
    assert.equal(out.body.held, true, JSON.stringify(out.body));
    // The run ends without pausing; nobody takes the held row. The next stage opens on the task.
    await postOn(run, '[done] finished without stopping to take it');
    await records.openRun(URL_KEY, { id: 'run-next', stage: 'review', taskId: task, lineage: 'run-next' });
    const brief = await composeRunBrief({ store: records, urlKey: URL_KEY, runId: 'run-next' });
    assert.ok(brief.text, JSON.stringify(brief));
    const stands = brief.text.split('## 4 What stands')[1].split('## 5 ')[0];
    assert.match(stands, new RegExp(out.body.decisionId));
    assert.match(stands, /Keep the old flag too\./);
  });
});

describe('the anchor target and the resume credential', () => {
  test('an answer to a twice-resumed run is addressed to the anchor, and its credential is read from the anchor\'s declaration', async () => {
    const run = await workingRun();
    // Two earlier resumes, the second still running: the run's tail is a follow-up row, not the anchor.
    for (const [i, marker] of [[1, '[done] took it'], [2, null]]) {
      const fu = await dispatch.addItem(URL_KEY, { prompt: `turn ${i}`, followUpTo: run, stepId: run, runId: run, target: 'cli' });
      await dispatch.takeItem(fu._id, URL_KEY, TOKEN);
      if (marker) await postOn(fu._id, marker);
    }
    const looked = [];
    const real = dispatch.getGrantDeclaration.bind(dispatch);
    dispatch.getGrantDeclaration = async (urlKey, id) => { looked.push(id); return real(urlKey, id); };
    const { q } = await taskQuestion(run);
    const out = await post(`/questions/${q}/answer`, { option: 'left' });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const resume = (await rowsTo(run)).queued.find((r) => r.resumesQuestion === q);
    assert.ok(resume, 'the resume follows up on the anchor');
    assert.deepEqual(looked, [run], 'the credential is minted from the anchor\'s record');
  });
});
