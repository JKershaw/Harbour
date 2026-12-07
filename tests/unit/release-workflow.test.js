// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The release workflow, enforced (LIN-4611).
 *
 * `.github/workflows/release.yml` publishes @jkershaw/harbour to npm from the public repo, JKershaw/Harbour, when
 * the export pushes a version tag. The publish cannot be exercised before the tag (npm's OIDC token exists only in
 * that run), and a failed first publish costs a version, so every property npm's trusted publishing checks, and every
 * guard the job keeps, is held here, read from the file as text:
 *
 *   - it runs only on a pushed `v*` tag, and only in JKershaw/Harbour (the workshop holds the file too);
 *   - permissions are `contents: read` and `id-token: write`, nothing else;
 *   - no token, secret, `registry-url` or `environment:` anywhere (npm's link names no environment);
 *   - the tag must be `v` + package.json version, and npm must be 11.5.1 or later: both run here, as bash, with the
 *     real step text;
 *   - `npm run test:pack` runs before `npm publish`, which takes no `--tag`;
 *   - package.json `repository.url` is the public repo, or npm refuses the provenance publish (E422).
 *
 * Each rule is also run on a copy with one property broken, so a loosened rule cannot pass vacuously. Its runs-on is
 * not checked here: tests/unit/ci-workflow.test.js holds the one machine switch for every workflow, this one included.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/release-workflow.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../../', import.meta.url);
const RELEASE = readFileSync(new URL('.github/workflows/release.yml', root), 'utf8');
const PKG = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const PUBLIC_REPO = 'JKershaw/Harbour';
const REPOSITORY_URL = 'git+https://github.com/JKershaw/Harbour.git';

/** The text without comment lines, so a rule never passes on what a comment says. */
const code = text => text.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');

/** The top-level block `key:` as text (its indented lines), or null. */
function topBlock(text, key) {
  const m = new RegExp(`^${key}:[^\\n]*\\n((?:(?: [^\\n]*)?\\n)*)`, 'm').exec(code(text));
  return m ? m[1].trimEnd() : null;
}

/** The publish job's steps: `[{ name, run }]`, `run` with a block scalar's indentation removed. */
function steps(text) {
  const out = [];
  let step = null;
  let block = null;
  for (const line of code(text).split('\n')) {
    if (block !== null) {
      if (line.trim() === '' || line.startsWith(' '.repeat(10))) { step.run += line.slice(10) + '\n'; continue; }
      block = null;
    }
    const item = /^ {6}- (.*)$/.exec(line);
    if (item) { step = { name: null, run: null }; out.push(step); }
    const kv = /^ {6}(?:- | {2})(name|run|uses):\s*(.*)$/.exec(line);
    if (!step || !kv) continue;
    if (kv[1] === 'name') step.name = kv[2];
    if (kv[1] === 'run') {
      if (/^\|/.test(kv[2])) { step.run = ''; block = true; } else step.run = kv[2];
    }
  }
  return out;
}

/** Every rule the file must hold; returns the names of the rules it breaks. */
export function releaseProblems(text) {
  const problems = [];
  const body = code(text);
  const on = topBlock(text, 'on');
  if (on !== '  push:\n    tags:\n      - \'v*\'') problems.push('trigger: only a pushed v* tag');
  const perms = topBlock(text, 'permissions');
  if (perms !== '  contents: read\n  id-token: write') problems.push('permissions: contents read, id-token write, nothing else');
  if (!body.includes(`\n    if: github.repository == '${PUBLIC_REPO}'\n`)) problems.push('guard: the job runs only in JKershaw/Harbour');
  if (/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url|GITHUB_TOKEN/.test(body)) problems.push('no token or secret');
  if (/^\s*environment:/m.test(body)) problems.push('no environment');
  const s = steps(text);
  const at = re => s.findIndex(x => x.run !== null && re.test(x.run));
  const tag = at(/GITHUB_REF_NAME/);
  const npmVersion = at(/npm --version/);
  const pack = at(/^npm run test:pack\s*$/);
  const publish = at(/^npm publish\b/);
  if (tag < 0) problems.push('a step checks the tag is v + version');
  if (npmVersion < 0) problems.push('a step checks npm is 11.5.1 or later');
  if (pack < 0) problems.push('npm run test:pack runs');
  if (publish < 0) problems.push('npm publish runs');
  else {
    if (s[publish].run.trim() !== 'npm publish') problems.push('npm publish takes no flags (no --tag, provenance is automatic)');
    if ([tag, npmVersion, pack].some(i => i < 0 || i > publish)) problems.push('every check runs before npm publish');
  }
  if (s.filter(x => x.run && /npm publish/.test(x.run)).length !== 1) problems.push('npm publish runs once');
  return problems;
}

/** Runs a step's bash with this env (and a fake `npm` on PATH when `npmVersion` is given); returns the exit code. */
function runStep(run, { env = {}, npmVersion } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-step-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.2.0' }));
    let path = process.env.PATH;
    if (npmVersion) {
      writeFileSync(join(dir, 'npm'), `#!/bin/sh\necho ${npmVersion}\n`);
      chmodSync(join(dir, 'npm'), 0o755);
      path = `${dir}:${path}`;
    }
    const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], { cwd: dir, encoding: 'utf8', env: { PATH: path, ...env } });
    return res.status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('release.yml (LIN-4611)', () => {
  test('holds every rule', () => {
    assert.deepEqual(releaseProblems(RELEASE), []);
  });

  // Each copy breaks one property; each must be named, so a loosened rule cannot pass vacuously.
  const BREAKS = [
    ['a branch push also triggers', ["    tags:\n      - 'v*'\n", "    tags:\n      - 'v*'\n    branches: [main]\n"], 'trigger: only a pushed v* tag'],
    ['a manual dispatch is added', ["on:\n  push:\n", 'on:\n  workflow_dispatch:\n  push:\n'], 'trigger: only a pushed v* tag'],
    ['the repository guard is lost', [`    if: github.repository == '${PUBLIC_REPO}'\n`, ''], 'guard: the job runs only in JKershaw/Harbour'],
    ['id-token is lost', ['  id-token: write\n', ''], 'permissions: contents read, id-token write, nothing else'],
    ['contents becomes write', ['  contents: read\n', '  contents: write\n'], 'permissions: contents read, id-token write, nothing else'],
    ['a token is wired in', ['        run: npm publish\n', '        run: npm publish\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n'], 'no token or secret'],
    ['registry-url is set', ["          node-version-file: '.nvmrc'\n", "          node-version-file: '.nvmrc'\n          registry-url: 'https://registry.npmjs.org'\n"], 'no token or secret'],
    ['an environment is named', ['    name: Publish to npm\n', '    name: Publish to npm\n    environment: release\n'], 'no environment'],
    ['the pack smoke is lost', ['        run: npm run test:pack\n', '        run: echo skipped\n'], 'npm run test:pack runs'],
    ['publish gains a dist-tag', ['        run: npm publish\n', '        run: npm publish --tag next\n'], 'npm publish takes no flags (no --tag, provenance is automatic)'],
    ['the npm version check is lost', ['NPM_VERSION=$(npm --version)', 'NPM_VERSION=11.6.0'], 'a step checks npm is 11.5.1 or later'],
  ];
  for (const [what, [from, to], want] of BREAKS) {
    test(`names it when ${what}`, () => {
      assert.equal(RELEASE.split(from).length - 1, 1, `"${from}" is in release.yml exactly once`);
      assert.ok(releaseProblems(RELEASE.replace(from, to)).includes(want), `names "${want}"`);
    });
  }

  test('publishing before the pack smoke is named', () => {
    const s = steps(RELEASE);
    const pack = s.find(x => /test:pack/.test(x.run ?? ''));
    const publish = s.find(x => /npm publish/.test(x.run ?? ''));
    const swapped = RELEASE.replace(`run: ${pack.run}`, 'run: PLACEHOLDER').replace(`run: ${publish.run}`, `run: ${pack.run}`).replace('run: PLACEHOLDER', `run: ${publish.run}`);
    assert.ok(releaseProblems(swapped).includes('every check runs before npm publish'));
  });

  test('the tag step, run as bash: v0.2.0 on a 0.2.0 package passes; any other tag fails', () => {
    const { run } = steps(RELEASE).find(x => /GITHUB_REF_NAME/.test(x.run ?? ''));
    assert.equal(runStep(run, { env: { GITHUB_REF_NAME: 'v0.2.0' } }), 0);
    for (const tag of ['v0.2.1', '0.2.0', 'v0.2.0-rc.1', '']) assert.equal(runStep(run, { env: { GITHUB_REF_NAME: tag } }), 1, `tag "${tag}"`);
  });

  test('the npm step, run as bash: 11.5.1 and later pass; older fails', () => {
    const { run } = steps(RELEASE).find(x => /npm --version/.test(x.run ?? ''));
    for (const v of ['11.5.1', '11.6.2', '11.10.0', '12.0.0']) assert.equal(runStep(run, { npmVersion: v }), 0, `npm ${v}`);
    for (const v of ['10.9.2', '11.4.9', '11.5.0']) assert.equal(runStep(run, { npmVersion: v }), 1, `npm ${v}`);
  });
});

describe('package.json for the provenance publish (LIN-4611)', () => {
  test('repository.url is the public repo the OIDC token comes from', () => {
    assert.deepEqual(PKG.repository, { type: 'git', url: REPOSITORY_URL });
  });

  test('the name and access the trusted-publisher link expects', () => {
    assert.equal(PKG.name, '@jkershaw/harbour');
    assert.equal(PKG.publishConfig?.access, 'public');
    assert.equal(PKG.private, undefined, 'a private package cannot publish');
  });
});

describe('the published README (LIN-4611)', () => {
  const README = readFileSync(new URL('README.md', root), 'utf8');
  const opening = README.split('\n## ')[0];

  test('opens with what Harbour is, and how to run it', () => {
    assert.match(opening, /^# Harbour\n\nHarbour is a control plane for AI-augmented software development\./);
    assert.ok(opening.includes('`npx @jkershaw/harbour`'), 'the opening names the command');
    assert.match(README, /## Quick start\n\n```bash\nnpx @jkershaw\/harbour\n```/);
  });

  test('says 0.1.0 was the retired local service dashboard, and where it lives now', () => {
    assert.match(opening, /0\.1\.0 of `@jkershaw\/harbour` was .*the retired local service dashboard/);
    assert.ok(opening.includes('(https://github.com/JKershaw/harbour-launcher)'));
  });
});
