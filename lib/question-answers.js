// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4531 (LIN-4529 plan D1-D3): an agent's question is answered or dismissed through one route each, and the asking run is
 * resumed with the question, the option and the words together, or told the question was dismissed.
 *
 * The behaviour table (one test per row, tests/unit/lin-4531-question-answers.test.js), by the asking run's state:
 *   - resumable (the lineage tail is parked `[blocked]`, or ended inside the 7-day record window): answer -> the decision stands
 *     and one follow-up goes to the run (its anchor, below), its prompt the question, the option and the words, verbatim, in that order; dismiss ->
 *     the question ends `dismissed` (LIN-4550; `withdrawn` before), and one follow-up says so and quotes `if-unanswered`. A resumable run whose
 *     owner gate refuses the resume is refused whole before any write (422 from the gate; the question stays open).
 *   - stopped (`isRunStopped`): the decision stands (or the question is dismissed); no follow-up. The answer says it was not
 *     resumed. A stopped run stays stopped: the follow-up this route would make is server-originated, so the factory's
 *     stopped-run guard refuses it anyway (lib/dispatch-factory.js guardRunStopped), and it is never made.
 *   - gone (past the record window, or the question has no run at all): the decision stands (or the question is dismissed);
 *     no follow-up; the answer says no session is left and offers the usual "dispatch the next stage".
 *   - held (LIN-4769: the tail is mid-turn, `working`/`parked` and taken; or a queued row, such as a resume already waiting its
 *     turn; or otherwise `indeterminate`): made exactly as resumable (the decision stands, or the question is dismissed; the one
 *     follow-up; the owner gate before any write), except the follow-up is never forced: the runner holds it until the run next
 *     pauses (SD `shouldQueueIfBusy`, the runner kit's busy hold, LIN-4768) and delivers it then, once. The answer says `held`.
 *     It was refused 409 whole before, so nothing at all was saved while the run worked.
 *
 * Every question follow-up (held or resumable) carries `queueIfBusy: true`: the run can start a turn between this read and the
 * runner's claim, and the flag makes the runner wait instead of failing the follow-up `session-busy`. It is addressed to the run's
 * ANCHOR (`runId`, the asking pass, the lineage's step id: what SD and the kit match a session by), never to the lineage tail's row
 * id, which can be a queued row no runner session carries (finding-d7ff5d4e). `force` is still read from the tail's step (an
 * ended step is resumed forced); a held follow-up forces nothing. It lives `QUESTION_RESUME_LIFE_MS` in the queue (the 7-day
 * record window, not the queue's 24 h, finding-a42d40c9) and names its question (`resumesQuestion`), so a stop of the run cancels
 * it while it waits (lib/dispatch-store.js `_cancelQueuedForStoppedRuns`, finding-8a6332b6); the decision and the end stand.
 *
 * Liveness and `force` are read from the run's lineage tail (`runTailOf`, LIN-1486), so a run resumed before is
 * judged by the row it is in now. Order of writes, chosen so a retry after any partial failure completes what is missing and never doubles:
 *   1. the decision, under `fixedIdOf('decision', question, 'answer')` (a retry finds the record it made), `in` the question's
 *      task (LIN-4545), so the task's next stage reads it under what stands whether or not the run was resumed;
 *   2. the resume, if the run is resumable and no follow-up already carries this question's marker (lib/prompts/question-resume.js);
 *   3. the question's end (`answered` or `dismissed`), last: a question still open after a failed step is retried whole.
 * Within this process the answer and the dismiss for one question are serialised, so two answers, or an answer racing a
 * dismissal, give one of them the 409 (`ruling-settled`) and one resume at most.
 *
 * Injected, never imported from a route: the records pipeline (`writes`, lib/records/writes.js), the records store, the
 * dispatch store, the resume enqueue (lib/follow-up-dispatch.js enqueueFollowUp, bound by the route to its owner gate and
 * credential finalize), and the clock. Returns HTTP-shaped `{status, body}` results, as the follow-up composition does.
 */
import { fixedIdOf } from './records/refs.js';
import { followUpTarget } from './dispatch-targets.js';
import { resolveDisposition, runStepOf, REAP_INACTIVITY_MS } from './run-liveness.js';
import { questionAnsweredPrompt, questionDismissedPrompt, resumesQuestion, RESUME_ACTION } from './prompts/question-resume.js';
import { RULING_SETTLED_REFUSAL } from './ruling-settled.js';
import { createSerialLine } from './records/serial-line.js';
import { DISMISSED_END, DISMISSED_REASON, questionOutcomeOf } from './records/question-facts.js';
import { followUpForLoop } from './follow-up-dispatch.js';
import { HARBOUR_WRITER } from './records/writes.js';

/** The 409 a question already ended answers with (lib/ruling-settled.js: one shape for every route, keyed on `code`). */
const QUESTION_SETTLED = Object.freeze({ status: 409, code: RULING_SETTLED_REFUSAL[2].code, message: RULING_SETTLED_REFUSAL[1] });

/**
 * How one ended question reads to the card: its stored end, except a person's dismissal from before LIN-4550 (stored `withdrawn`,
 * reason "dismissed", by a person), which questionOutcomeOf reads as the dismissal it was.
 * @param {{state?: string, ended?: {reason?: string}|null, by?: string}|null} question - the question's current version
 */
const endedOf = (question) => {
  if (!question?.state || question.state === 'open') return null;
  if (questionOutcomeOf({ state: question.state, reason: question.ended?.reason ?? null, by: question.by ?? null }) === 'dismissed') return DISMISSED_END;
  return question.state;
};

/**
 * The refusal body for a question already settled, one shape everywhere it is returned. LIN-4551: it names how the question ended
 * (`ended`: `answered`, `dismissed` by a person, `withdrawn` by the agent that asked or a closed ticket, `handed-on`), so the card
 * says "Dismissed" for a person's dismissal and keeps an agent's own word (lib/question-record-card.js questionOutcomeText).
 * @param {string|null} ended
 */
const settledResult = (ended = null) => ({
  status: QUESTION_SETTLED.status,
  body: { error: QUESTION_SETTLED.message, code: QUESTION_SETTLED.code, ...(ended ? { ended } : {}) },
});

/**
 * LIN-4769: how long a question's follow-up may wait in the queue for its run to pause: the record window (`REAP_INACTIVITY_MS`),
 * past which the run is `gone` and no resume exists at all. Queued rows otherwise expire after 24 h, which would drop an answer
 * held behind a run working for longer than a day while its card said it was waiting (finding-a42d40c9).
 */
export const QUESTION_RESUME_LIFE_MS = REAP_INACTIVITY_MS;

/** One in-process line per question (lib/records/serial-line.js): answer and dismiss for one question never interleave here. */
const serialisedOn = createSerialLine();

/**
 * The run a question was asked under: its first version's pass (every version keeps it; only v1 is the asker). Read
 * as `pass` (stored so since LIN-4626; `run` before).
 */
export async function askingRunOf(recordsStore, urlKey, questionId) {
  const versions = await recordsStore.versionsOf(urlKey, [questionId]);
  const first = versions.find((snap) => snap.id === questionId && snap.v === 1);
  return (first?.pass ?? null) || null;
}

/** The reason on the version that moves an answer onto its question's task (LIN-4545): the route's retry and the backfill. */
export const ANSWER_ON_TASK_REASON = "an answer sits on its question's task (LIN-4529)";

/** The question a decision answers: its `answers` link (one id; a list's first). Null for a decision that answers none. */
export function answeredQuestionOf(decision) {
  const link = decision?.links?.answers;
  const id = Array.isArray(link) ? link[0] : link;
  return typeof id === 'string' && id ? id : null;
}

/**
 * LIN-4545: put a decision that answers a question onto that question's task, when it has no task yet. The one repair, shared
 * by the answer route's retry over a decision written before the fix and the one-off backfill
 * (scripts/answers-onto-tasks-lin4545.mjs). It writes a new version through the checked pipeline (`writes.revise`, by Harbour),
 * so v1 stays as it was written. Nothing is written for a decision that already has a task, answers no question, or answers a
 * question with no task: no task is guessed.
 * @returns {Promise<{repaired: boolean, skipped?: string, taskId?: string, problems?: object[]}>}
 */
export async function placeAnswerOnTask({ recordsStore, writes, urlKey, decision }) {
  if (!decision || decision.kind !== 'decision') return { repaired: false, skipped: 'not-a-decision' };
  if (decision.in) return { repaired: false, skipped: 'has-task' };
  const questionId = answeredQuestionOf(decision);
  if (!questionId) return { repaired: false, skipped: 'answers-nothing' };
  const question = await recordsStore.current(urlKey, questionId);
  if (!question?.in) return { repaired: false, skipped: 'question-has-no-task' };
  const out = await writes.revise({ urlKey, id: decision.id, input: { in: question.in, reason: ANSWER_ON_TASK_REASON }, by: HARBOUR_WRITER });
  if (out.problems) return { repaired: false, problems: out.problems };
  return { repaired: true, taskId: question.in };
}

/**
 * The run's state, read once per call. `stopped` is the store's predicate (never edited here). The liveness is read from the run's
 * lineage TAIL (`runTailOf`), not from the run's first row: a run resumed once has later rows, and the answer must see the state the
 * run is in now (LIN-4531 review finding 76818702). `disposition` is the press-time mapping from lib/run-liveness.js.
 *
 * LIN-4769: `held` is a run still working (`mid-turn`) or otherwise `indeterminate` (a queued tail); `followUpTo` is the run's
 * anchor (`runId`) for both `held` and `resumable` (finding-d7ff5d4e), and `force` the tail's step's ending (never for `held`).
 */
export async function runStateOf({ dispatchStore, urlKey, runId, now }) {
  if (!runId) return { kind: 'gone', reason: 'no-run', runId: null, row: null, target: null, followUpTo: null, force: false };
  if (await dispatchStore.isRunStopped(urlKey, runId)) {
    return { kind: 'stopped', reason: 'stopped', runId, row: null, target: null, followUpTo: null, force: false };
  }
  const row = await dispatchStore.runTailOf(urlKey, runId);
  if (!row) return { kind: 'gone', reason: 'no-session', runId, row: null, target: null, followUpTo: null, force: false };
  // LIN-4623: the tail's step as the store shows it (the step-state rule), read once: the disposition reads its stored
  // state, `force` the step as shown in its run.
  const view = typeof dispatchStore.stepViewOfId === 'function' ? await dispatchStore.stepViewOfId(urlKey, row._id) : null;
  const step = runStepOf(row, view ? { storedState: view.storedState, completedAt: view.completedAt } : null);
  const disposition = resolveDisposition(step, { now: now() });
  if (disposition === 'gone') return { kind: 'gone', reason: 'no-session', runId, row, target: null, followUpTo: null, force: false };
  const target = followUpTarget(row.target);
  if (!target) return { kind: 'gone', reason: 'not-followable', runId, row, target: null, followUpTo: null, force: false };
  if (disposition === 'mid-turn' || disposition === 'indeterminate') {
    // Held: the follow-up waits for the run to pause, so it is never forced, whatever the step view says of a queued tail.
    return { kind: 'held', reason: disposition, runId, row, target, followUpTo: runId, force: false };
  }
  // A tail whose step has ended is resumed as a forced follow-up: followUpForLoop's rule, which reads the step-state rule
  // (LIN-4623). The follow-up is addressed to the anchor, not the tail's row (finding-d7ff5d4e).
  const { followUpTo, force } = followUpForLoop({ loopId: runId, stepState: view?.stepState ?? null });
  return { kind: 'resumable', reason: null, runId, row, target, followUpTo, force };
}

/**
 * @param {Object} deps
 * @param {import('./records-store.js').RecordsStore} deps.recordsStore
 * @param {Object} deps.writes - the checked records pipeline (createRecordWrites, lib/records/writes.js)
 * @param {Object} deps.dispatchStore - needs `isRunStopped`, `runTailOf`, `followUpPromptsOf`
 * @param {(args: {urlKey: string, runId: string, followUpTo: string, prompt: string, target: string, force: boolean, dispatchedBy: string,
 *   queueIfBusy: true, queueLifeMs: number, resumesQuestion: string}) => Promise<{status: number, body: object}>} deps.enqueueResume -
 *   the route binds it to enqueueFollowUp, passing the three LIN-4769 fields through (the queue hold, its life, the question named).
 * @param {(args: {target: string, dispatchedBy: string}) => Promise<{status: number, body: object}|null>} deps.refuseResume - the
 *   owner refusal a resume would get, checked BEFORE any write (null when the resume may go). A refused resume writes nothing.
 * @param {() => Date} [deps.now]
 */
export function createQuestionAnswers({ recordsStore, writes, dispatchStore, enqueueResume, refuseResume = async () => null, now = () => new Date() }) {
  if (!recordsStore || !writes || !dispatchStore || typeof enqueueResume !== 'function' || typeof refuseResume !== 'function') {
    throw new Error('createQuestionAnswers requires recordsStore, writes, dispatchStore, enqueueResume and refuseResume');
  }

  /** The question, checked to be an open question on this workspace. Returns {question} or {status, body}. */
  async function openQuestion(urlKey, questionId) {
    const question = await recordsStore.current(urlKey, questionId);
    if (!question) return { status: 404, body: { error: 'That question is not in this workspace' } };
    if (question.kind !== 'question') return { status: 422, body: { error: 'That record is not a question', code: 'not-a-question' } };
    if (question.ended) return settledResult(endedOf(question));
    return { question };
  }

  /** The one resume of a question, made once the caller has found (`resumeMadeFor`, inside the serial line) that none carries the marker yet. */
  async function resumeOnce({ urlKey, questionId, state, prompt, dispatchedBy }) {
    const out = await enqueueResume({
      urlKey, runId: state.runId, followUpTo: state.followUpTo, prompt, target: state.target, force: state.force, dispatchedBy,
      // LIN-4769: the runner holds it while the run works, it waits up to the record window, and a stop of the run cancels it.
      queueIfBusy: true, queueLifeMs: QUESTION_RESUME_LIFE_MS, resumesQuestion: questionId,
    });
    if (out.status === 200) return { resumed: true, itemId: out.body?.itemId ?? null };
    // The run stopped between the read and the enqueue: the factory's guard refused the follow-up. Nothing was resumed.
    if (out.status === 409) return { resumed: false, reason: 'stopped' };
    return { error: { status: out.status, body: out.body } };
  }

  /**
   * Whether a resume with this action was already made for this question (its marker is on a row of the run's lineage). A retry
   * finds it. Per action: an answer's resume is not a dismissal's, and the reverse (review finding af9e77b1).
   */
  async function resumeMadeFor(urlKey, runId, questionId, action) {
    if (!runId) return false;
    return (await dispatchStore.followUpPromptsOf(urlKey, runId)).some((p) => resumesQuestion(p, questionId, action));
  }

  /**
   * The spine answer and dismiss share, from the run's state to the question's end: read the run's state, refuse a resume the owner
   * gate would refuse (before any write), make the action's own first write (the answer's decision), resume once (held or not) or
   * name why not, then end the question last. `action` is the resume marker's action. `writeFirst` returns a refusal result or
   * null; `promptOf` composes the resume prompt; `endInput` is the question's end; `lead` is the body's opening fields (the result's
   * `resumed`, `held` and note follow them).
   */
  async function carryOut({ urlKey, questionId, runId, action, by, dispatchedBy, writeFirst = async () => null, promptOf, endInput, lead }) {
    const state = await runStateOf({ dispatchStore, urlKey, runId, now });
    // A retry whose resume was already made completes the end, whatever the run is doing now (its own follow-up may be queued
    // or running): the resume is the one that was made, and it is not made twice.
    const resumeMade = await resumeMadeFor(urlKey, runId, questionId, action);
    const resumes = state.kind === 'resumable' || state.kind === 'held';

    // The owner gate, before any write: a resume the person may not make refuses the action whole, so nothing is left half-written.
    // A held resume is the same runner enqueue, so the gate is the same.
    if (resumes && !resumeMade) {
      const refused = await refuseResume({ target: state.target, dispatchedBy });
      if (refused) return refused;
    }

    const first = await writeFirst();
    if (first) return first;

    // The resume, or the reason there is none.
    let resumed = false;
    let reason = null;
    if (resumeMade) {
      resumed = true;
    } else if (resumes) {
      const out = await resumeOnce({ urlKey, questionId, state, prompt: promptOf(), dispatchedBy });
      if (out.error) return out.error;
      resumed = out.resumed;
      if (!out.resumed) reason = out.reason;
    } else {
      reason = state.reason;
    }

    // The question ends, last.
    const ended = await writes.end({ urlKey, id: questionId, input: endInput, by });
    if (ended.problems) return { status: 422, body: { error: ended.problems[0]?.message || 'The question could not be ended', problems: ended.problems } };
    // Ended by another request between the read and this end: name the end it was given.
    if (ended.changed === false) return settledResult(endedOf(await recordsStore.current(urlKey, questionId)));

    // LIN-4769: `held` says the follow-up waits for the run to pause (lib/question-record-card.js questionOutcomeText words it).
    const held = resumed && state.kind === 'held';
    return { status: 200, body: { ...lead, resumed, ...(held ? { held: true } : {}), ...(reason ? { notResumedBecause: reason, note: noteFor(reason) } : {}) } };
  }

  return {
    /**
     * Answer an open question. `option` is one of the question's options (when it offered any); `words` are the person's own
     * words. At least one is required; both are stored exactly as given.
     * @returns {Promise<{status: number, body: object}>}
     */
    answer({ urlKey, questionId, option = null, words = null, by, dispatchedBy }) {
      return serialisedOn(`${urlKey}|${questionId}`, async () => {
        const opened = await openQuestion(urlKey, questionId);
        if (opened.status) return opened;
        const { question } = opened;
        const hasOption = typeof option === 'string' && option.length > 0;
        const hasWords = typeof words === 'string' && words.trim().length > 0;
        if (!hasOption && !hasWords) {
          return { status: 400, body: { error: 'An answer needs the option chosen, your own words, or both' } };
        }
        const offered = Array.isArray(question.fields?.options) ? question.fields.options : [];
        if (hasOption && offered.length && !offered.includes(option)) {
          return { status: 422, body: { error: `'${option}' is not one of the options offered`, works: offered } };
        }

        const runId = await askingRunOf(recordsStore, urlKey, questionId);
        // The person dismissed this question and its run was resumed to take the fallback; the end then failed, so the question is
        // still open. An answer now would be a second word to a run already told the question was dismissed: refused, nothing written.
        if (await resumeMadeFor(urlKey, runId, questionId, RESUME_ACTION.DISMISSAL)) return settledResult(DISMISSED_END);

        const decisionId = fixedIdOf('decision', questionId, 'answer');
        // The decision, written once the run has been judged and the owner gate has passed. Its id is derived from the question, so a
        // retry finds it; a different answer than the one already written is refused, never silently mixed with the first.
        // LIN-4545: the decision sits `in` the question's task, whatever state the asking run is in. A person's write has no run
        // to give it a task (a stage's does), so without this the task's next stage never saw the answer in its brief. A
        // question with no task gives the decision none; nothing is guessed. The task is compared nowhere: a retry over a
        // decision written before this fix, with no `in`, is the same answer, repaired onto the task (placeAnswerOnTask).
        const writeDecision = async () => {
          const existing = await recordsStore.current(urlKey, decisionId);
          if (existing && ((existing.fields?.answer ?? null) !== (hasOption ? option : null) || (existing.fields?.words ?? null) !== (hasWords ? words : null))) {
            return { status: 409, body: { error: 'This question already has a different answer', code: 'decision-exists', decisionId } };
          }
          const refused = (problems) => ({ status: 422, body: { error: problems[0]?.message || 'The answer was refused', problems } });
          if (existing) {
            const placed = await placeAnswerOnTask({ recordsStore, writes, urlKey, decision: existing });
            return placed.problems ? refused(placed.problems) : null;
          }
          const input = {
            ...(question.in ? { in: question.in } : {}),
            links: { answers: questionId }, ...(hasOption ? { answer: option } : {}), ...(hasWords ? { words } : {}),
          };
          const written = await writes.add({ urlKey, kind: 'decision', input, by, fixedId: decisionId });
          return written.problems ? refused(written.problems) : null;
        };
        return carryOut({
          urlKey, questionId, runId, action: RESUME_ACTION.ANSWER, by, dispatchedBy,
          writeFirst: writeDecision,
          promptOf: () => questionAnsweredPrompt({ questionId, asks: question.fields?.asks ?? '', option: hasOption ? option : null, words: hasWords ? words : null }),
          endInput: { state: 'answered', reason: `answered by ${decisionId}` },
          lead: { answered: true, questionId, decisionId },
        });
      });
    },

    /**
     * Dismiss an open question: the question ends `dismissed` by the person (LIN-4550: only a person may write that end), reason
     * "dismissed" (an end needs a reason; the same word the old `withdrawn` rows carry). A resumable or held run is told so and
     * takes its fallback (a held one when it next pauses); a stopped or gone run has nothing to tell.
     * @returns {Promise<{status: number, body: object}>}
     */
    dismiss({ urlKey, questionId, by, dispatchedBy }) {
      return serialisedOn(`${urlKey}|${questionId}`, async () => {
        const opened = await openQuestion(urlKey, questionId);
        if (opened.status) return opened;
        const { question } = opened;

        const runId = await askingRunOf(recordsStore, urlKey, questionId);
        // The question is settled by an answer when its resume was made, or its decision stands (an answer that failed before its
        // resume or its end). A dismissal then would contradict the decision on record, so it is refused and writes nothing.
        const decided = await recordsStore.current(urlKey, fixedIdOf('decision', questionId, 'answer'));
        if (decided || await resumeMadeFor(urlKey, runId, questionId, RESUME_ACTION.ANSWER)) return settledResult('answered');
        return carryOut({
          urlKey, questionId, runId, action: RESUME_ACTION.DISMISSAL, by, dispatchedBy,
          promptOf: () => questionDismissedPrompt({ questionId, asks: question.fields?.asks ?? '', ifUnanswered: question.fields?.['if-unanswered'] ?? null }),
          // LIN-4550: a person's dismissal ends `dismissed` (the escalation KPIs read it, and old `withdrawn` + this reason
          // rows, as a dismissal: lib/records/question-facts.js questionOutcomeOf). The reason is spelled once there.
          endInput: { state: DISMISSED_END, reason: DISMISSED_REASON },
          lead: { dismissed: true, questionId },
        });
      });
    },
  };
}

/** What the page says when the run was not resumed. */
function noteFor(reason) {
  if (reason === 'stopped') return 'The run was stopped, so it was not resumed. The decision stands for the next stage to read.';
  if (reason === 'not-followable') return 'The run cannot take a follow-up here, so it was not resumed. Dispatch the next stage to carry the decision on.';
  return 'No session is left to resume. The decision stands; dispatch the next stage to carry it on.';
}
