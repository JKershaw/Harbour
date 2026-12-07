// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4773 — the Passage Planner and its downstream half, the Passage Runner,
 * are retired (John's ruling, decision-a692f131): the Planner's page, flag,
 * place and prompt, and the Runner's prompt route, instructions entry and doc.
 * Retired URLs are unmounted and fall through to Express's default 404
 * (LIN-3912 precedent, tests/unit/next-run-retired.test.js).
 *
 * The last describe is the repeatable sweep: it scans every tracked file
 * outside a named list of history paths and fails, by file and line, wherever
 * either feature is still named. A later reader repeats the search by running
 * this file.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/passage-retired.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import {
  FEATURES, FEATURE_KEYS, FEATURE_DEFAULTS, FEATURE_LABELS, FEATURE_DESCRIPTIONS, EXPERIMENTAL_VIEWS, getFeatureFlags,
} from '../../lib/feature-defaults.js';
import { PLACES, railFor } from '../../lib/places.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';
import { createProxyRoutes } from '../../routes/proxy.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Built from pieces so this file's own source does not spell the names it hunts.
const P = 'passage';
const PLANNER = `${P}-planner`;
const RUNNER = `${P}-runner`;
const FLAG = `${P}Planner`;

describe('LIN-4773 — the Passage Planner flag and place are gone', () => {
  test('the flag is not in FEATURES, FEATURE_KEYS, FEATURE_DEFAULTS, FEATURE_LABELS or FEATURE_DESCRIPTIONS', () => {
    assert.ok(!Object.values(FEATURES).includes(FLAG));
    assert.ok(!FEATURE_KEYS.includes(FLAG));
    assert.ok(!(FLAG in FEATURE_DEFAULTS));
    assert.ok(!(FLAG in FEATURE_LABELS));
    assert.ok(!(FLAG in FEATURE_DESCRIPTIONS));
  });

  test('no experimental view and no place is the planner', () => {
    assert.ok(!EXPERIMENTAL_VIEWS.some(v => v.flag === FLAG || v.path === PLANNER));
    assert.ok(!PLACES.some(p => p.key === PLANNER || p.path === PLANNER));
  });

  test('a stale stored flag is dropped, not honoured, and puts nothing in the rail', () => {
    const flags = getFeatureFlags({ features: { [FLAG]: true } });
    assert.ok(!(FLAG in flags));
    const rail = JSON.stringify(railFor({ ...flags, [FLAG]: true }));
    assert.ok(!rail.includes(PLANNER), rail);
  });
});

describe('LIN-4773 — the proxy instructions no longer offer either', () => {
  const text = buildInstructions({ baseUrl: 'http://127.0.0.1:1', scope: 'readWrite', grants: ['dispatch', 'take'] });

  test('no runner prompt entry', () => {
    assert.ok(!text.includes(`/api/proxy/${RUNNER}/prompt`));
  });

  test('no Passage Planner or Passage Runner wording', () => {
    assert.doesNotMatch(text, new RegExp(`${P}\\s+(planner|runner)`, 'i'));
  });
});

describe('LIN-4773 — GET /api/proxy/<runner>/prompt is unmounted', () => {
  function buildApp() {
    const app = express();
    app.use(createProxyRoutes({
      proxyTokenStore: {
        validateToken: async () => ({ tokenId: 't1', urlKey: 'acme', label: 'test', scope: 'readWrite', createdBy: 'u1' }),
      },
      proxyEventStore: { recordEvent: async () => {} },
      resolveWorkspaceAccess: async () => ({ token: 'test-token', reason: 'ok' }),
      getWorkspaceAccessToken: async () => 'test-token',
      getWorkspaceOpenRouterKey: async () => null,
      agentStatusStore: {},
      dispatchQueueStore: {},
      workspaceFromUrl: (req, res, next) => next(),
      workspacePreferencesStore: {},
      freeTierStore: { tryUse: async () => ({ allowed: true }) },
    }));
    return app;
  }

  test('an authenticated read 404s', async () => {
    const server = buildApp().listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/proxy/${RUNNER}/prompt`, { headers: { Authorization: 'Bearer anything' } });
      assert.equal(res.status, 404);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('LIN-4773 — no route is mounted under either name', () => {
  const ROUTE_CALL = new RegExp(`\\b(?:router|app)\\.(?:get|post|put|patch|delete|use)\\(\\s*['"\`][^'"\`]*${P}-(?:planner|runner)`);
  const sources = [
    join(ROOT, 'server.js'),
    ...readdirSync(join(ROOT, 'routes')).filter(f => f.endsWith('.js')).map(f => join(ROOT, 'routes', f)),
  ];
  for (const file of sources) {
    test(`${file.slice(ROOT.length + 1)} registers no planner or runner path`, () => {
      assert.doesNotMatch(readFileSync(file, 'utf8'), ROUTE_CALL);
    });
  }
});

describe('LIN-4773 — the files are deleted', () => {
  for (const rel of [
    `routes/${PLANNER}.js`,
    `lib/render-${PLANNER}.js`,
    `public/${PLANNER}.js`,
    `public/${PLANNER}.css`,
    `docs/${PLANNER}-prompt.md`,
    `docs/${RUNNER}-prompt.md`,
    `lib/prompts/${PLANNER}-kickoff.js`,
    `lib/prompts/${RUNNER}-kickoff.js`,
    `tests/unit/${PLANNER}-kickoff.test.js`,
    `tests/unit/${RUNNER}-kickoff.test.js`,
    `tests/unit/${RUNNER}-prompt-route.test.js`,
    `tests/unit/${RUNNER}-contract-drift.test.js`,
    `tests/unit/render-${PLANNER}.test.js`,
    `tests/e2e/${PLANNER}-proxy-copy.spec.js`,
  ]) {
    test(`${rel} does not exist`, () => {
      assert.equal(existsSync(join(ROOT, rel)), false);
    });
  }
});

/**
 * History stays as written: dated records of what happened, not the feature's
 * docs (named in the plan, and in question-54001f9c, which John answered).
 * A path here is a prefix (ends in '/'), a glob-free filename prefix, or a file.
 */
const HISTORY = [
  'docs/papers/', 'docs/archive/', 'docs/reviews/', 'docs/plans/', 'experiments/', 'plans/',
  'scripts/survey-', 'scripts/steady-base-', 'scripts/eval/fixtures/', 'tests/fixtures/walk-8/',
  'docs/flight-companion-session-2026-08-02.md', 'docs/steady-base.md', 'docs/ladder.md', 'docs/v1.md',
  'scripts/prompt-template-change-log.md', 'lib/library-metadata.js', 'tests/unit/workshop/library-doc-summaries.json',
  // The session essay stays on the Library shelf (LIN-4609), so the essay itself and any line naming its file is kept.
  `docs/${PLANNER}-session-2026-08-03.md`,
  // The retirement witnesses name what they check is gone.
  'tests/unit/passage-retired.test.js', 'tests/e2e/passage-retired.spec.js',
];
const ESSAY_FILE = `${PLANNER}-session-2026-08-03`;
const NAMES = new RegExp(`${P}[-_ ]?(?:planner|runner)`, 'i');

function sweep() {
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-nIiE', `${P}[-_ ]?(planner|runner)`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (err.status === 1) return []; // git grep: no match
    throw err;
  }
  return out.split('\n').filter(Boolean).filter(line => {
    const file = line.slice(0, line.indexOf(':'));
    if (HISTORY.some(h => file === h || file.startsWith(h))) return false;
    // A line that names only the kept essay's file is a link to it, not to the feature.
    if (line.includes(ESSAY_FILE) && !NAMES.test(line.split(ESSAY_FILE).join(''))) return false;
    return true;
  });
}

describe('LIN-4773 — the sweep (by file and line)', () => {
  test('no tracked file outside the history list names the Passage Planner or Passage Runner', () => {
    const hits = sweep();
    assert.deepEqual(hits, [], `still named in ${hits.length} place(s):\n${hits.map(h => h.slice(0, 200)).join('\n')}`);
  });
});
