// SPDX-License-Identifier: AGPL-3.0-or-later
// The export lock (LIN-4752, plan-62ae5ffb item 3): `scripts/export/in.lock` lists every path that
// goes, one per line, sorted. The manifest says what may go; the lock is the reviewed list of what
// does. A path the manifest includes but the lock lacks refuses until `--refresh-lock` rewrites the
// lock and the diff is committed, so a new file under an included tree is seen in review before it
// ships. A lock line for a path that does not go refuses too, so the lock never claims more than ships.
import { lockLines } from '../../lib/shipped-paths.js';
import { LOCK_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';

const HEADER = [
  '# Every path the export ships, one per line (LIN-4752). Written by',
  '# `node scripts/export/export.mjs --refresh-lock`; commit the diff after reading it.',
];

/** Lock text for these paths: the header, then the paths sorted, one per line. */
export function formatLock(paths) {
  return [...HEADER, ...[...new Set(paths)].sort()].map(line => line + '\n').join('');
}

/**
 * Parses lock text: `{ paths: Set, refusals }`. The line rule (`#` lines and blank lines ignored) is `lockLines` in
 * lib/shipped-paths.js, which the Library's clearance gate reads the lock with too (LIN-4781).
 */
export function parseLock(text) {
  const paths = new Set();
  const refusals = [];
  for (const line of lockLines(text)) {
    if (paths.has(line)) refusals.push(refuse(RULES.LOCK, line, `${LOCK_PATH} lists this path twice`));
    paths.add(line);
  }
  return { paths: new Set([...paths].sort()), refusals };
}

/** Refusals for every difference between the selected paths and the lock. */
export function compareLock(selected, locked) {
  const refusals = [];
  const selectedSet = new Set(selected);
  for (const p of selected) {
    if (!locked.has(p)) {
      refusals.push(refuse(RULES.LOCK_MISSING, p, `the manifest includes this path but ${LOCK_PATH} lacks it; run --refresh-lock and commit the diff`));
    }
  }
  for (const p of locked) {
    if (!selectedSet.has(p)) {
      refusals.push(refuse(RULES.LOCK_STALE, p, `${LOCK_PATH} lists this path but it does not go; run --refresh-lock and commit the diff`));
    }
  }
  return refusals;
}
