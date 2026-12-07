// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4717: the Run page shows each step's setup, and the model a step used is one reading.
 *
 *   - Model used is the fold of the step's request records (lib/cost-read.js `lineageFigureOf`), the same read its
 *     cost comes from. The step's `model`, the step line, the model chip, the paragraph context and the setup
 *     block's "ran on" all say it (finding-21e12f68, finding-7e28a9dd).
 *   - Launched with is the setup post's model and effort (lib/launch-setup.js), shown only in the setup block, and
 *     never copied into the step's model, not even as a fallback.
 *   - Machine is the taking key's name (the Loop's sparse `machine`, from the row's `takenByTokenLabel`).
 *   - A step with no setup post shows no block; runner-supplied text is escaped.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildRunViewOverRecords } from '../../lib/run-view.js';
import { renderRunPage } from '../../lib/render-run.js';
import { formatRunViewContext } from '../../lib/run-paragraph.js';
import { __internal as pipelineInternal } from '../../lib/pipeline-loops.js';
import { withSteps } from '../fixtures/legacy-loop-step.js';
import { seedPinnedCatalog } from './helpers/pinned-catalog.js';

seedPinnedCatalog();

const T0 = '2026-12-06T10:00:00.000Z';
const NOW = new Date('2026-12-06T12:00:00.000Z');

const setupLine = (fields) => `[setup] ${JSON.stringify({ schema: 1, launch: 'fresh', harness: 'claude-code', target: 'cli', terminal: 'tmux', model: null, effort: null, permissionProfile: 'trusted', ...fields })}`;
const kindedSetup = (fields = {}, at = '2026-12-06T10:00:05.000Z') => ({ kind: 'setup', message: setupLine(fields), timestamp: at });
const kindlessSetup = (fields = {}, at = '2026-12-06T10:00:05.000Z') => ({ message: setupLine(fields), timestamp: at });

function loop({ loopId = 'L1', lineageId = 'S1', iteration = 1, feedback = [], machine, terminalStatus = 'done' } = {}) {
  return {
    loopId, lineageId, iteration, kind: 'implementation', issueIdentifier: 'LIN-1', issueId: 'u1', issueTitle: 'A task',
    reportsTo: null, dispatchedAt: T0, terminalStatus, feedback,
    telemetry: { runtime: { ms: 1000 }, metrics: [], producedArtifacts: [] },
    ...(machine ? { machine } : {}),
  };
}

const run = (loops) => ({ runId: 'run-1', seedIssue: 'LIN-1', dispatchedAt: T0, loops: withSteps(loops) });

const record = (requestId, fields = {}) => ({
  stepId: 'S1', itemId: 'L1', requestId, at: '2026-12-06T10:01:00.000Z', updatedAt: '2026-12-06T10:01:00.000Z',
  harness: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high', inputTokens: 1000, outputTokens: 10, ...fields,
});

const viewOf = (loops, records = []) => buildRunViewOverRecords(run(loops), { now: NOW, records });
const pageOf = (loops, records = []) => {
  const r = run(loops);
  return renderRunPage({ run: r, runView: buildRunViewOverRecords(r, { now: NOW, records }), urlKey: 'ws-a' }, { now: NOW });
};
const testidText = (html, id) => new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`).exec(html)?.[1] ?? null;
const chips = (html) => (html.match(/data-testid="session-run-model"[^>]*>[^<]*</g) || []).map((c) => c.slice(0, -1));

describe('LIN-4717 model used vs launched with', () => {
  test('model used is the records\' model; launched with is the harness default; nothing else says otherwise', () => {
    const loops = [loop({ feedback: [kindlessSetup({ model: null })], machine: 'mac-mini' })];
    const records = [record('r1')];
    const view = viewOf(loops, records);
    const step = view.steps[0];
    assert.equal(step.model, 'claude-sonnet-4-6');
    assert.equal('tier' in step, false, 'no tier copy on the step: the chip takes it from the model');
    assert.equal(step.setup.model, null, 'the launch asked for the harness default');

    const html = pageOf(loops, records);
    assert.match(testidText(html, 'session-step-summary'), /Claude Sonnet 4\.6/);
    assert.deepEqual(chips(html).map((c) => c.replace(/.*>/, '')), ['◇ Claude Sonnet 4.6']);
    assert.match(chips(html)[0], /data-tier="standard"/, 'the tier rides on the chip as data');
    assert.equal(testidText(html, 'session-setup-ran-on'), 'Claude Sonnet 4.6 · effort high · 1,000 in · 10 out tokens · &lt;$0.01');
    assert.equal(testidText(html, 'session-setup-launched-with'), 'the harness&#039;s default');
    assert.match(formatRunViewContext(view), /- implementation · done · model claude-sonnet-4-6/);
  });

  test('a second launch asking for another model changes launched with only', () => {
    const loops = [loop({ feedback: [kindlessSetup({ model: null }), kindedSetup({ model: 'claude-opus-4-8', launch: 'resume', effort: 'max' }, '2026-12-06T10:30:00.000Z')] })];
    const records = [record('r1')];
    const view = viewOf(loops, records);
    assert.equal(view.steps[0].model, 'claude-sonnet-4-6', 'the model used does not follow the launch');
    assert.equal(view.steps[0].launches, 2);
    const html = pageOf(loops, records);
    assert.equal(testidText(html, 'session-setup-launched-with'), 'Claude Opus 4.8 · effort max');
    assert.equal(testidText(html, 'session-setup-launch'), 'resume (latest of 2 launches)');
    assert.match(testidText(html, 'session-setup-ran-on'), /^Claude Sonnet 4\.6/);
    // The raw id rides on each row's title, apart from the words (LIN-3976 outcome 6); finding-af760d31.
    assert.match(html, /data-testid="session-setup-launched-with" title="claude-opus-4-8"/);
    assert.match(html, /data-testid="session-setup-ran-on" title="claude-sonnet-4-6"/);
    assert.deepEqual(chips(html).map((c) => c.replace(/.*>/, '')), ['◇ Claude Sonnet 4.6'], 'the chip never names the launch\'s model');
    assert.doesNotMatch(testidText(html, 'session-step-summary'), /opus/);
  });

  test('a step with a setup and no records and no snapshot: model not reported, no chip, launched with shown', () => {
    const loops = [loop({ feedback: [kindedSetup({ model: 'claude-opus-4-8' })] })];
    const view = viewOf(loops, []);
    assert.equal(view.steps[0].model, null, 'never the launch\'s model as a fallback');
    const html = pageOf(loops, []);
    assert.equal(chips(html).length, 0);
    assert.equal(testidText(html, 'session-setup-ran-on'), 'not reported');
    assert.equal(testidText(html, 'session-setup-launched-with'), 'Claude Opus 4.8');
    assert.match(html, /data-testid="session-setup-launched-with" title="claude-opus-4-8"/);
    assert.doesNotMatch(html, /data-testid="session-setup-ran-on" title=/, 'no model used, so no raw id on the ran-on row');
    assert.equal(testidText(html, 'session-models'), 'not reported');
    const ctx = formatRunViewContext(view);
    assert.doesNotMatch(ctx, /model|opus/, 'the paragraph names no model it was not told was used');
  });

  test('a snapshot-only lineage (a legacy [usage] entry, no records) names its usage model through the same fold', () => {
    const usage = { kind: 'usage', message: `[usage] ${JSON.stringify({ harness: 'claude-code', model: 'claude-opus-4-8', inputTokens: 10, outputTokens: 20 })}`, timestamp: '2026-12-06T10:02:00.000Z' };
    const view = viewOf([loop({ feedback: [kindlessSetup(), usage] })], []);
    assert.equal(view.steps[0].model, 'claude-opus-4-8');
  });

  test('a [started] line naming a model sets nothing', () => {
    const view = viewOf([loop({ feedback: [{ kind: 'status', message: '[started] session abc · model claude-opus-4-8', timestamp: T0 }] })], []);
    assert.equal(view.steps[0].model, null);
  });

  test('a multi-loop step shows one chip, on the loop carrying the figure', () => {
    const loops = [
      loop({ loopId: 'L1', iteration: 1, feedback: [kindedSetup()] }),
      loop({ loopId: 'L2', iteration: 2, feedback: [kindedSetup({ launch: 'resume' }, '2026-12-06T10:40:00.000Z')] }),
    ];
    const records = [record('r1', { itemId: 'L2' })];
    const html = pageOf(loops, records);
    assert.equal(chips(html).length, 1);
    const l2 = html.slice(html.indexOf('data-loop-id="L2"'));
    assert.match(l2, /data-testid="session-run-model"/);
  });
});

describe('LIN-4717 the setup block', () => {
  test('kinded and kind-less setups both show a block; a step with none shows none', () => {
    assert.match(pageOf([loop({ feedback: [kindedSetup()] })]), /data-testid="session-step-setup"/);
    assert.match(pageOf([loop({ feedback: [kindlessSetup()] })]), /data-testid="session-step-setup"/);
    assert.doesNotMatch(pageOf([loop({ feedback: [{ kind: 'status', message: '[working] x', timestamp: T0 }] })]), /session-step-setup/);
  });

  test('it shows machine, harness, target and driver, permissions and outcome', () => {
    const html = pageOf([loop({ feedback: [kindedSetup({ harness: 'opencode', target: 'web', terminal: 'iterm' })], machine: 'mac-mini' })]);
    assert.equal(testidText(html, 'session-setup-machine'), 'mac-mini');
    assert.equal(testidText(html, 'session-setup-harness'), 'opencode');
    assert.equal(testidText(html, 'session-setup-target'), 'web · iterm');
    assert.equal(testidText(html, 'session-setup-permissions'), 'trusted');
    assert.equal(testidText(html, 'session-setup-launch'), 'fresh');
    assert.equal(testidText(html, 'session-setup-outcome'), 'done');
  });

  test('a null permission profile reads not reported, never trusted; a missing machine reads not reported', () => {
    const html = pageOf([loop({ feedback: [kindedSetup({ permissionProfile: null })] })]);
    assert.equal(testidText(html, 'session-setup-permissions'), 'not reported');
    assert.equal(testidText(html, 'session-setup-machine'), 'not reported');
  });

  test('an effort the harness could not apply says so', () => {
    const html = pageOf([loop({ feedback: [kindedSetup({ harness: 'opencode', model: 'openrouter/x', effort: null, effortRequested: 'high' })] })]);
    assert.equal(testidText(html, 'session-setup-launched-with'), 'x · effort high asked, not applied by the harness');
  });

  test('tokens are withheld exactly when the cost is', () => {
    const unpriced = pageOf([loop({ feedback: [kindedSetup()] })], [record('r1', { model: 'unpriceable-model-zz' })]);
    assert.equal(testidText(unpriced, 'session-setup-ran-on'), 'unpriceable-model-zz · effort high', 'no tokens, no price beside an unpriced step');
    const priced = pageOf([loop({ feedback: [kindedSetup()] })], [record('r1', { inputTokens: 1_000_000 })]);
    assert.match(testidText(priced, 'session-setup-ran-on'), /1,000,000 in · 10 out tokens · \$\d/);
  });

  test('a setup holding markup is printed escaped', () => {
    const html = pageOf([loop({ feedback: [kindedSetup({ harness: '<script>alert(1)</script>', terminal: '"><img src=x>' })], machine: '<b>m</b>' })]);
    assert.ok(!html.includes('<script>alert(1)'));
    assert.ok(!html.includes('<img src=x>'));
    assert.ok(!html.includes('<b>m</b>'));
    assert.equal(testidText(html, 'session-setup-harness'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  test('the transcript draws no bubble for either vintage of setup', () => {
    const html = pageOf([loop({ feedback: [{ kind: 'status', message: '[working] x', timestamp: T0 }, kindedSetup(), kindlessSetup()] })]);
    const embedded = /data-testid="session-run-transcript"[^>]*data-feedback="([^"]*)"/.exec(html);
    if (embedded) {
      const entries = JSON.parse(embedded[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
      for (const e of entries.filter((x) => /^\[setup\]/.test(x.message))) assert.equal(e.quiet, true);
    }
  });
});

describe('LIN-4717 machine is the taking key\'s name (the Loop\'s sparse field)', () => {
  const item = (overrides = {}) => ({
    id: 'it-1', issueIdentifier: 'LIN-1', issueId: 'u1', issueTitle: 'A task', kind: 'implementation', prompt: 'p',
    dispatchedAt: T0, resolvedAt: '2026-12-06T10:00:01.000Z', status: 'taken', feedback: [], ...overrides,
  });

  for (const lean of [false, true]) {
    test(`a row a key took carries machine; a row with no label has no machine key at all (lean: ${lean})`, () => {
      const [labelled] = pipelineInternal._buildLoops({ historyItems: [item({ takenByTokenLabel: 'mac-mini' })], now: NOW, lean });
      assert.equal(labelled.machine, 'mac-mini');
      const [bare] = pipelineInternal._buildLoops({ historyItems: [item({ id: 'it-2' })], now: NOW, lean });
      assert.equal('machine' in bare, false, 'other loops keep their key set');
    });
  }
});

describe('LIN-4717 one owner each (close-out findings 12e94c09 and ec74beb4)', () => {
  const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

  test('"not reported" is spelled once: lib/run-view.js exports NOT_REPORTED, the renderers import it', () => {
    assert.match(read('lib/run-view.js'), /export const NOT_REPORTED = 'not reported';/);
    for (const rel of ['lib/render-run-steps.js', 'lib/render-run.js']) {
      assert.doesNotMatch(read(rel), /const NOT_REPORTED\s*=/, `${rel} declares no NOT_REPORTED of its own`);
      assert.match(read(rel), /import \{[^}]*\bNOT_REPORTED\b[^}]*\} from '\.\/run-view\.js'/, `${rel} imports it from the view model`);
    }
    const code = read('lib/run-view.js').split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
    assert.equal((code.match(/'not reported'/g) || []).length, 1, 'no second literal in run-view.js code (a doc comment may name the type)');
  });

  test('the step\'s latest setup is lib/launch-setup.js latestSetupOf, and launches count every setup post', () => {
    assert.match(read('lib/run-view.js'), /setup: latestSetupOf\(entries\)/);
    const view = viewOf([
      loop({ loopId: 'L1', feedback: [kindlessSetup({ launch: 'fresh' }, '2026-12-06T10:00:05.000Z')] }),
      loop({ loopId: 'L2', iteration: 2, feedback: [kindedSetup({ launch: 'resume' }, '2026-12-06T10:30:00.000Z')] }),
    ], []);
    assert.equal(view.steps[0].setup.launch, 'resume');
    assert.equal(view.steps[0].launches, 2);
  });
});
