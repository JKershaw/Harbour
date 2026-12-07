// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4717: when a run settles on an open Run page, the page reads itself once more and takes each step summary from
 * the server's render (public/session.js refreshStepSummaries). The step's setup block is the same view's (what it ran
 * on, its outcome), so its values are taken from that render too, as text, matched by test id: a settled step's block
 * never disagrees with its summary.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildRunViewOverRecords } from '../../lib/run-view.js';
import { renderRunPage } from '../../lib/render-run.js';
import { renderStatusPill } from '../../lib/components/status-pill.js';
import { renderSurface } from '../../lib/components/surface.js';
import { withSteps } from '../fixtures/legacy-loop-step.js';
import { importWorld } from './helpers/import-world.js';
import { createFakeDom } from './helpers/fake-dom.js';
import { seedPinnedCatalog } from './helpers/pinned-catalog.js';

seedPinnedCatalog();

const T0 = '2026-12-06T10:00:00.000Z';
const NOW = new Date('2026-12-06T12:00:00.000Z');
const SETUP = { kind: 'setup', message: '[setup] {"schema":1,"launch":"fresh","harness":"claude-code","target":"cli","terminal":"tmux","model":null,"effort":null,"permissionProfile":"trusted"}', timestamp: '2026-12-06T10:00:05.000Z' };

function pageWith({ done, records }) {
  const loop = {
    loopId: 'L1', lineageId: 'S1', iteration: 1, kind: 'implementation', issueIdentifier: 'LIN-1', issueId: 'u1', issueTitle: 'A task',
    reportsTo: null, dispatchedAt: T0, terminalStatus: done ? 'done' : null,
    feedback: [SETUP, ...(done ? [{ kind: 'status', message: '[done] finished', timestamp: '2026-12-06T10:30:00.000Z' }] : [])],
    telemetry: { runtime: { ms: 1000 }, metrics: [], producedArtifacts: [] },
  };
  const run = { runId: 'run-1', seedIssue: 'LIN-1', dispatchedAt: T0, loops: withSteps([loop]) };
  return renderRunPage({ run, runView: buildRunViewOverRecords(run, { now: NOW, records }), urlKey: 'ws' }, { now: NOW });
}

const bodyOf = (html) => html.match(/<body[^>]*>([\s\S]*)<\/body>/i)[1];
const record = { stepId: 'S1', itemId: 'L1', requestId: 'r1', at: '2026-12-06T10:01:00.000Z', updatedAt: '2026-12-06T10:01:00.000Z', harness: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high', inputTokens: 1000, outputTokens: 10 };

test('a settled run\'s setup block takes ran on and outcome from the server\'s fresh render', async () => {
  const fresh = pageWith({ done: true, records: [record] });
  class FakeParser {
    parseFromString(html) {
      const { document } = createFakeDom();
      document.body.innerHTML = bodyOf(html);
      return document;
    }
  }
  const world = importWorld({
    window: {
      renderStatusPill, renderSurface, formatLocalTime: () => '', QuestionCards: {},
      fetch: async () => ({ ok: true, text: async () => fresh }),
      DOMParser: FakeParser,
      location: { href: 'http://127.0.0.1/workspace/ws/run/run-1' },
    },
  });
  try {
    world.document.body.innerHTML = bodyOf(pageWith({ done: false, records: [] }));
    const value = (id) => world.document.querySelector(`[data-testid="session-setup-${id}"]`).textContent;
    assert.equal(value('ran-on'), 'not reported', 'guard: nothing ran yet when the page loaded');
    assert.notEqual(value('outcome'), 'done', 'guard: the step was not done at load');

    const page = await world.importPage('session.js');
    page.captureLiveRuns();
    page.refreshStepSummaries();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

    assert.match(value('ran-on'), /^Claude Sonnet 4\.6 · effort high · 1,000 in · 10 out tokens/);
    assert.equal(value('outcome'), 'done');
    assert.equal(value('harness'), 'claude-code', 'values that did not change stay');
    assert.match(world.document.querySelector('[data-testid="session-step-summary"]').textContent, /Claude Sonnet 4\.6/);
  } finally {
    world.restore();
  }
});
