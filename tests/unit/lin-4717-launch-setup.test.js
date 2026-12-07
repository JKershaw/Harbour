// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4717: Harbour keeps each run's whole setup.
 *
 * A dispatcher posts one `[setup]` feedback entry per launch (simple-dispatcher `launch-setup.js`, LIN-4716). These
 * tests pin the Harbour side of that wire:
 *
 *   - the one reader (`lib/launch-setup.js`) reads the SD golden lines, both kinded and kind-less (stored before the
 *     kind existed), and is strict about everything a runner could put in it;
 *   - `setup` is a runner-postable relay kind, so the validator keeps it and the transcript and parked-wait walk treat
 *     it as bookkeeping (finding-466abdab, finding-abe317d4, finding-88c8f405);
 *   - a kind-less `[setup]` line stored before this landed is quiet too, with no backfill;
 *   - the `[setup] ` prefix is read in one file only.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SETUP_KIND, SETUP_FIELD_MAX, parseSetupMessage, readSetupEntry, isKindlessSetupEntry, setupsOf, latestSetupOf,
} from '../../lib/launch-setup.js';
import { validateFeedbackBody } from '../../lib/dispatch-feedback-validation.js';
import { isNonStateEntry, parseParkedWait } from '../../lib/session-telemetry.js';
import { transcriptEntries } from '../../lib/dispatch-transcript.js';
import { FEEDBACK_KINDS, FEEDBACK_ENTRY_KINDS, PARKED_WAIT_SKIPPED_KINDS } from '../../lib/dispatch-feedback-kinds.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// simple-dispatcher test/launch-setup.test.js wire goldens (at SD e165cac), verbatim.
const SD_GOLDEN_CLAUDE = '[setup] {"schema":1,"launch":"fresh","harness":"claude-code","target":"cli","terminal":"tmux","model":"opus","effort":"high","permissionProfile":"trusted"}';
const SD_GOLDEN_OPENCODE = '[setup] {"schema":1,"launch":"resume","harness":"opencode","target":"cli","terminal":"iterm","model":"openrouter/deepseek/deepseek-v4-pro","effort":null,"effortRequested":"high","permissionProfile":"trusted"}';
const SD_GOLDEN_NULLS = '[setup] {"schema":1,"launch":"refire","harness":"claude-code","target":null,"terminal":null,"model":null,"effort":null,"permissionProfile":null}';

describe('LIN-4717 the setup reader', () => {
  test('reads the simple-dispatcher wire goldens', () => {
    assert.deepEqual(parseSetupMessage(SD_GOLDEN_CLAUDE), {
      launch: 'fresh', harness: 'claude-code', target: 'cli', terminal: 'tmux', model: 'opus', effort: 'high', permissionProfile: 'trusted',
    });
    assert.deepEqual(parseSetupMessage(SD_GOLDEN_OPENCODE), {
      launch: 'resume', harness: 'opencode', target: 'cli', terminal: 'iterm', model: 'openrouter/deepseek/deepseek-v4-pro',
      effort: null, effortRequested: 'high', permissionProfile: 'trusted',
    });
    assert.deepEqual(parseSetupMessage(SD_GOLDEN_NULLS), {
      launch: 'refire', harness: 'claude-code', target: null, terminal: null, model: null, effort: null, permissionProfile: null,
    });
  });

  const table = [
    ['schema 2', '[setup] {"schema":2,"launch":"fresh"}', null],
    ['no schema', '[setup] {"launch":"fresh"}', null],
    ['an array', '[setup] [1,2,3]', null],
    ['JSON null', '[setup] null', null],
    ['a non-JSON tail', '[setup] not json', null],
    ['no prefix', '{"schema":1,"launch":"fresh"}', null],
    ['another marker', '[working] Session launched', null],
    ['a prefix with no space', '[setup]{"schema":1}', null],
    ['not a string', 42, null],
    ['undefined', undefined, null],
  ];
  for (const [name, message, expected] of table) {
    test(`reads ${name} as no setup`, () => assert.equal(parseSetupMessage(message), expected));
  }

  test('a non-string field is null, an unknown field is dropped, an over-long field is cut', () => {
    const long = 'x'.repeat(SETUP_FIELD_MAX + 50);
    const got = parseSetupMessage(`[setup] ${JSON.stringify({
      schema: 1, launch: 'fresh', harness: { evil: true }, target: 7, terminal: ['tmux'], model: long, effort: '',
      effortRequested: 3, permissionProfile: 'trusted', secret: 'drop me',
    })}`);
    assert.deepEqual(got, {
      launch: 'fresh', harness: null, target: null, terminal: null, model: 'x'.repeat(SETUP_FIELD_MAX), effort: null, permissionProfile: 'trusted',
    });
    assert.equal('secret' in got, false);
    assert.equal('effortRequested' in got, false, 'a non-string effortRequested is absent, never null');
  });

  test('never throws on hostile input', () => {
    for (const message of ['[setup] {', '[setup] ' + '{'.repeat(10000), '[setup] "str"', '[setup] true', '[setup] {"schema":1,"__proto__":{"x":1}}']) {
      assert.doesNotThrow(() => parseSetupMessage(message));
    }
    assert.doesNotThrow(() => readSetupEntry(null));
    assert.doesNotThrow(() => setupsOf('nope'));
  });

  test('an entry is read kinded or kind-less, and never under another kind', () => {
    assert.ok(readSetupEntry({ kind: 'setup', message: SD_GOLDEN_CLAUDE }));
    assert.ok(readSetupEntry({ message: SD_GOLDEN_CLAUDE }));
    assert.ok(readSetupEntry({ kind: null, message: SD_GOLDEN_CLAUDE }));
    assert.equal(readSetupEntry({ kind: 'assistant-text', message: SD_GOLDEN_CLAUDE }), null);
    assert.equal(readSetupEntry({ kind: 'status', message: SD_GOLDEN_CLAUDE }), null);
    assert.equal(readSetupEntry({ kind: 'setup', message: '[setup] garbage' }), null, 'a kinded setup that does not parse is no setup');
    assert.equal(isKindlessSetupEntry({ message: SD_GOLDEN_CLAUDE }), true);
    assert.equal(isKindlessSetupEntry({ kind: 'setup', message: SD_GOLDEN_CLAUDE }), false, 'kinded setups are quiet by their row');
    assert.equal(isKindlessSetupEntry({ kind: 'assistant-text', message: SD_GOLDEN_CLAUDE }), false);
  });

  test('latestSetupOf takes the last setup, and setupsOf counts every launch', () => {
    const entries = [
      { message: SD_GOLDEN_NULLS },
      { kind: 'status', message: '[working] x' },
      { kind: 'setup', message: SD_GOLDEN_CLAUDE },
      { kind: 'assistant-text', message: SD_GOLDEN_OPENCODE },
    ];
    assert.equal(setupsOf(entries).length, 2);
    assert.equal(latestSetupOf(entries).terminal, 'tmux');
    assert.equal(latestSetupOf([]), null);
    assert.equal(latestSetupOf(null), null);
  });
});

describe('LIN-4717 setup is a runner-postable relay kind', () => {
  test('the row: postable, relay, carries no stamp, may carry a wake, not refused, speaks for the run', () => {
    const row = FEEDBACK_KINDS.find((r) => r.kind === SETUP_KIND);
    assert.ok(row, 'a setup row exists');
    assert.deepEqual({ ...row }, {
      kind: 'setup', runnerPostable: true, relay: true, decisionStamp: false, mayCarryWake: true, refuse: false, speaksForRun: true,
    });
    assert.ok(FEEDBACK_ENTRY_KINDS.includes('setup'));
    assert.ok(PARKED_WAIT_SKIPPED_KINDS.has('setup'));
    const order = FEEDBACK_ENTRY_KINDS;
    assert.equal(order.indexOf('setup'), order.indexOf('refusal') + 1, 'placed after refusal');
    assert.equal(order.at(-1), 'agent-text', 'agent-text stays last');
  });

  test('finding-88c8f405: validateFeedbackBody keeps a setup post\'s kind, message and key', () => {
    const body = { message: SD_GOLDEN_CLAUDE, kind: 'setup', key: 'setup:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0:1765000000000', setup: { schema: 1 } };
    const { value, error } = validateFeedbackBody(body);
    assert.equal(error, undefined);
    assert.equal(value.kind, 'setup');
    assert.equal(value.message, SD_GOLDEN_CLAUDE);
    assert.equal(value.key, body.key);
    assert.equal('setup' in value, false, 'extra body fields are still dropped');
  });

  test('guard: a kind that is not runner-postable is still dropped kind-less', () => {
    const { value } = validateFeedbackBody({ message: SD_GOLDEN_CLAUDE, kind: 'decision-answer' });
    assert.equal(value.kind, undefined);
    const { value: unknown } = validateFeedbackBody({ message: SD_GOLDEN_CLAUDE, kind: 'setups' });
    assert.equal(unknown.kind, undefined);
  });
});

describe('LIN-4717 a setup is bookkeeping, not a statement', () => {
  for (const [vintage, entry] of [
    ['kinded', { kind: 'setup', message: SD_GOLDEN_CLAUDE, timestamp: '2026-12-06T10:01:00Z' }],
    ['kind-less (stored before LIN-4717)', { message: SD_GOLDEN_CLAUDE, timestamp: '2026-12-06T10:01:00Z' }],
  ]) {
    test(`finding-466abdab: a ${vintage} setup draws no bubble and is no statement`, () => {
      assert.equal(isNonStateEntry(entry), true);
      const entries = transcriptEntries([{ kind: 'status', message: '[working] x', timestamp: '2026-12-06T10:00:00Z' }, entry]);
      const drawn = entries.filter((e) => !e.quiet);
      assert.equal(drawn.length, 1, 'only the working line could draw');
      assert.equal(entries.at(-1).quiet, true);
    });

    test(`finding-abe317d4: a ${vintage} setup after a park keeps the park`, () => {
      const parked = parseParkedWait([{ kind: 'status', message: '[waiting] waiting on CI', timestamp: '2026-12-06T10:00:00Z' }, entry]);
      assert.ok(parked, 'the park still reads');
      assert.equal(parked.since, '2026-12-06T10:00:00Z');
    });
  }

  test('a kind-less line that only looks like a setup still speaks (no JSON object, another schema)', () => {
    assert.equal(isNonStateEntry({ message: '[setup] I am setting up the repo now' }), false);
    assert.equal(isNonStateEntry({ message: '[setup] {"schema":2}' }), false);
    assert.equal(isNonStateEntry({ kind: 'assistant-text', message: SD_GOLDEN_CLAUDE }), false, 'another kind is never a setup');
  });
});

describe('LIN-4717 census', () => {
  test('the [setup] prefix literal is read in lib/launch-setup.js only', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) walk(full);
        else if (/\.(m?js)$/.test(name)) {
          const rel = path.relative(ROOT, full);
          if (rel === path.join('lib', 'launch-setup.js')) continue;
          if (fs.readFileSync(full, 'utf8').includes("'[setup] '")) offenders.push(rel);
        }
      }
    };
    for (const dir of ['lib', 'routes', 'public']) walk(path.join(ROOT, dir));
    assert.deepEqual(offenders, []);
  });
});
