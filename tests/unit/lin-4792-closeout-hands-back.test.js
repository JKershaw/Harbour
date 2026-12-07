// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4792: the autopilot's instructions match how close-out works today.
 *
 * LIN-4717 stalled ~2h: close-out pushed a catch-up merge after review approved,
 * which staled the approval, so it handed back to review (a `[pending]` leaf
 * hand-back, which `lib/dispatch-wake.js` bubbles to the parent on any edge).
 * The autopilot was watching close-out in the background, counted as busy, and
 * the hand-back wake never reached it. The cause was the wording:
 *   - "only new design or new behaviour goes back to review" (stale since LIN-4521:
 *     any commit close-out pushes after an approval goes back to review);
 *   - "watch and verify it" / "keep watching the artifact" (a watch keeps the
 *     autopilot busy, so the push cannot land);
 *   - wake lists naming done / failed / blocked but not a worker handing back.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4792-closeout-hands-back.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildAutopilotKickoff, AUTOPILOT_MODES, AUTOPILOT_VARIANTS } from '../../lib/prompts/autopilot-kickoff.js';
import { buildAutopilotManual } from '../../lib/prompts/autopilot-manual.js';

const BASE_URL = 'https://example.com';
const __dirname = dirname(fileURLToPath(import.meta.url));
const flat = (s) => s.replace(/\s+/g, ' ');
const DOC_TWIN = flat(readFileSync(join(__dirname, '../../docs/autopilot-kickoff.md'), 'utf8'));

// Every render a run can get: mode x variant x standalone. The close-out
// paragraph only appears without stopAt 'pr', so the default finish line is used.
const RENDERS = [];
for (const mode of AUTOPILOT_MODES) {
  for (const variant of AUTOPILOT_VARIANTS) {
    for (const standalone of [false, true]) {
      RENDERS.push({
        label: `${mode}/${variant}/${standalone ? 'standalone' : 'queued'}`,
        text: flat(buildAutopilotKickoff({ baseUrl: BASE_URL, mode, variant, standalone })),
        variant
      });
    }
  }
}

const STALE_RULE = /only new design or new behaviour goes back to `?review/;

describe('LIN-4792: close-out\'s own pushes go back to review, and a hand-back means review is next', () => {
  for (const { label, text } of RENDERS) {
    test(`${label}: the kickoff drops the stale carve-out and states the push rule`, () => {
      assert.ok(!STALE_RULE.test(text), 'the "only new design or new behaviour" rule is gone');
      assert.ok(text.includes('any commit it pushes after the approval, a merge from main too, hands back to `review`'),
        'a commit close-out pushes after the approval goes back to review');
      assert.ok(text.includes('hands back to `review`: dispatch review next'),
        'the hand-back is the cue to dispatch review next');
    });
  }

  test('the manual says the same, and calls the hand-back the cue to dispatch review', () => {
    const manual = flat(buildAutopilotManual());
    assert.ok(!/stay fixes — new design or new behaviour goes back to `review`/.test(manual),
      'the manual\'s carve-out is gone');
    assert.ok(manual.includes('any commit it pushes after the approval, a merge from main too, hands back to `review`: your cue to dispatch review'));
  });
});

describe('LIN-4792: no background watch on a worker', () => {
  for (const { label, text } of RENDERS) {
    test(`${label}: no "watch and verify" / "keep watching", the follow-up survives`, () => {
      assert.ok(!text.includes('watch and verify'), 'close-out is not watched');
      assert.ok(!text.includes('keep watching'), 'a not-yet done is not watched either');
      assert.ok(!text.includes('then watch `GET'), 'the instruments list reads a dispatch, it does not watch it');
      assert.ok(text.includes("That's a *not-yet*, not a done: send the small confirmatory follow-up"),
        'the follow-up is the one route for a not-yet done');
      assert.ok(text.includes('Stand by as for any step; once it reports, confirm the PR actually merged'),
        'close-out is stood by on, then verified');
      assert.ok(/don'?t poll or watch it, (?:in the foreground or the background|even in the background)/.test(text),
        'step 3 rules out a background watch, the LIN-4717 cause');
    });
  }

  test('the manual keeps no long-poll for stepped beats, only the liveness probe (the kickoff\'s stepper rule, LIN-843)', () => {
    const manual = flat(buildAutopilotManual());
    assert.ok(!manual.includes('a long-poll is what delivers it'), 'the stale beat keep-warm long-poll is gone');
    assert.ok(!manual.includes('keep a poll only for your own warm beats'), 'the summary rule drops it too');
    assert.ok(manual.includes('One narrow use of the watch remains: the **explicit liveness probe**'));
    assert.ok(manual.includes('keep a poll only for the occasional liveness probe'));
  });

  test('the doc twin carries the same step 3 / step 4 wording', () => {
    assert.ok(!DOC_TWIN.includes('keep watching'));
    assert.ok(DOC_TWIN.includes("That's a *not-yet*, not a done: send the small confirmatory follow-up"));
    assert.ok(DOC_TWIN.includes("don't poll or watch it, even in the background"));
  });
});

describe('LIN-4792: every wake list names a worker handing back', () => {
  const HANDBACK_STEP = '(`done` / `failed` / `blocked`, or `PENDING`: a worker handing back) you are **woken automatically**';

  for (const { label, text, variant } of RENDERS) {
    test(`${label}: step 3 and (stepper) the beat wake list name the hand-back`, () => {
      assert.ok(text.includes(HANDBACK_STEP), 'step 3 names a worker handing back');
      assert.ok(!text.includes('reaches a terminal outcome (`done` / `failed` / `blocked`) you are'),
        'the done/failed/blocked-only list is gone');
      if (variant === 'stepper') {
        assert.ok(/`PENDING`(?: \(the beat's holdable hand-back\)| hand-back\))/.test(text),
          'the beat stop boundary names PENDING as a hand-back');
      }
    });
  }

  test('the doc twin\'s step 3 and beat-stepper lists match the runtime kickoff', () => {
    assert.ok(DOC_TWIN.includes(HANDBACK_STEP), 'doc twin step 3');
    assert.ok(DOC_TWIN.includes("**and** `PENDING` (the beat's holdable hand-back)"), 'doc twin beat stepper');
  });

  test('the manual\'s subscribed-orchestrator passage names the hand-back', () => {
    const manual = flat(buildAutopilotManual());
    assert.ok(manual.includes('runs independently to a terminal outcome or a hand-back (`[pending]`)'));
  });
});
