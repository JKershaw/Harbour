// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4781 — lib/shipped-paths.js: does a file ship?
 *
 * The lock decides in a workshop tree, presence in a public tree, and the test-only flag that shows held documents is
 * inert anywhere but `NODE_ENV=test`. The Library's use of the gate is in tests/unit/library-clearance.test.js.
 *
 * Hermetic: temporary directories only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/shipped-paths.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  LOCK_REL, SHOW_HELD_FLAG, everyPath, libraryGate, parseLockPaths, readShippedPaths,
} from '../../lib/shipped-paths.js';

describe('parseLockPaths reads the lock format', () => {
  test('comments and blank lines are skipped, CRLF endings tolerated, each path once', () => {
    const paths = parseLockPaths('# header\n\na.md\r\ndocs/b.md\n# note\na.md\n');
    assert.deepEqual([...paths].sort(), ['a.md', 'docs/b.md']);
  });
});

describe('readShippedPaths and libraryGate', () => {
  let workshop;
  let publicTree;

  before(() => {
    workshop = mkdtempSync(join(tmpdir(), 'shipped-paths-w-'));
    mkdirSync(join(workshop, 'scripts/export'), { recursive: true });
    mkdirSync(join(workshop, 'docs'), { recursive: true });
    writeFileSync(join(workshop, LOCK_REL), '# lock\ndocs/cleared.md\n');
    writeFileSync(join(workshop, 'docs/cleared.md'), 'x');
    writeFileSync(join(workshop, 'docs/held.md'), 'x');

    publicTree = mkdtempSync(join(tmpdir(), 'shipped-paths-p-'));
    mkdirSync(join(publicTree, 'docs'), { recursive: true });
    writeFileSync(join(publicTree, 'docs/present.md'), 'x');
  });
  after(() => {
    rmSync(workshop, { recursive: true, force: true });
    rmSync(publicTree, { recursive: true, force: true });
  });

  test('workshop tree: a path ships only when the lock lists it, whether or not the file is on disk', () => {
    const { mode, ships } = readShippedPaths(workshop);
    assert.equal(mode, 'workshop');
    assert.equal(ships('docs/cleared.md'), true);
    assert.equal(ships('docs/held.md'), false, 'on disk but not in the lock');
    assert.equal(ships('docs/absent.md'), false);
  });

  test('public tree: a path ships when the file is there', () => {
    const { mode, ships } = readShippedPaths(publicTree);
    assert.equal(mode, 'public');
    assert.equal(ships('docs/present.md'), true);
    assert.equal(ships('docs/absent.md'), false);
  });

  test('the tree\'s gate is the default: no flag, and no NODE_ENV read at all', () => {
    const ships = libraryGate(workshop, {});
    assert.equal(ships('docs/held.md'), false);
    assert.equal(ships('docs/cleared.md'), true);
  });

  test('the show-held flag passes every path under NODE_ENV=test', () => {
    assert.equal(libraryGate(workshop, { NODE_ENV: 'test', [SHOW_HELD_FLAG]: '1' }), everyPath);
  });

  test('the show-held flag is inert in production and development (fails closed)', () => {
    for (const NODE_ENV of ['production', 'development']) {
      const ships = libraryGate(workshop, { NODE_ENV, [SHOW_HELD_FLAG]: '1' });
      assert.equal(ships('docs/held.md'), false, NODE_ENV);
    }
  });

  test('only the exact value 1 turns the flag on', () => {
    for (const value of ['true', 'yes', '0', '']) {
      assert.equal(libraryGate(workshop, { NODE_ENV: 'test', [SHOW_HELD_FLAG]: value })('docs/held.md'), false, value);
    }
  });
});
