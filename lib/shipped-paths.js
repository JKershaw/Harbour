// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Does this file ship? The one clearance answer the Library reads (LIN-4781, piece A of LIN-4609).
 *
 * Papers and essays are held back by default and go public only once cleared (decided 6 Dec, LIN-4609). The
 * export already holds the cleared set: `scripts/export/manifest.json` says what may go and its reviewed expansion,
 * `scripts/export/in.lock`, lists every path that does (LIN-4752). The live Library reads that same list, so the
 * release and harbour.cat/library cannot disagree, and there is no second cleared list to drift (decision-abae7aa1).
 *
 * - Workshop tree (the lock exists): a path ships when the lock lists it.
 * - Public tree (no lock; the export carries `manifest.json`, `in.lock` and `denylist.json` out): a path ships when
 *   the file is there, because the release tree is itself the list.
 *
 * Paths are repo-relative and `/`-separated, as the lock writes them. The lock's path (`LOCK_REL`) and its line rule
 * (`lockLines`) are owned here and imported by the export (`scripts/export/paths.mjs`, `parseLock` in
 * `scripts/export/lock.mjs`), never retyped, so `lib/` keeps no dependency on the export tool and the two readers
 * of the lock cannot drift.
 *
 * No state is kept here: the callers (`loadLibrary`, `docsPresence` in `lib/library.js`) memoise per process, so a
 * deploy that brings a new lock brings it with a new process.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTestMode } from './deployment-mode.js';

/** The export lock, repo-relative. The one spelling: `scripts/export/paths.mjs` re-exports it as `LOCK_PATH`. */
export const LOCK_REL = 'scripts/export/in.lock';

/**
 * The test-only flag that shows held documents too: honoured only when `NODE_ENV=test`, so it is inert in
 * development and production. The workshop's browser specs (`tests/e2e/workshop/`) set it on the Playwright server:
 * their subject is how the whole corpus renders, held papers included, while the gate itself is proven by unit tests
 * against the router (`tests/unit/library-clearance.test.js`).
 */
export const SHOW_HELD_FLAG = 'LIBRARY_SHOW_HELD';

/** A gate that passes every path: the workshop corpus checks, which test rendering, not clearance. */
export function everyPath() {
  return true;
}

/** The lock's lines, in order and with any repeats: every line that is not blank and not a `#` comment (CRLF tolerated). */
export function lockLines(text) {
  return String(text).split('\n').map(raw => raw.replace(/\r$/, '')).filter(line => line.trim() !== '' && !line.startsWith('#'));
}

/** The lock's paths, as a set. */
export function parseLockPaths(text) {
  return new Set(lockLines(text));
}

/**
 * The clearance gate for a repo root, read now.
 * @param {string} repoRoot - absolute path of the tree's root (the parent of its `docs/`)
 * @returns {{ mode: 'workshop'|'public', ships: (repoRelativePath: string) => boolean }}
 */
export function readShippedPaths(repoRoot) {
  const lockFile = join(repoRoot, LOCK_REL);
  if (existsSync(lockFile)) {
    const locked = parseLockPaths(readFileSync(lockFile, 'utf8'));
    return { mode: 'workshop', ships: rel => locked.has(rel) };
  }
  return { mode: 'public', ships: rel => existsSync(join(repoRoot, rel)) };
}

/**
 * The gate the Library uses by default: the tree's clearance, unless the test-only {@link SHOW_HELD_FLAG} is set
 * under `NODE_ENV=test`. The flag is read first and the mode only when it is set, so an ordinary run never touches
 * `NODE_ENV`; anywhere but test mode the flag changes nothing (fails closed).
 * @param {string} repoRoot
 * @param {Object} [env=process.env]
 * @returns {(repoRelativePath: string) => boolean}
 */
export function libraryGate(repoRoot, env = process.env) {
  if (env[SHOW_HELD_FLAG] === '1' && isTestMode(env)) return everyPath;
  return readShippedPaths(repoRoot).ships;
}
