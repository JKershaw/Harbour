// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the export keeps its own files, repo-relative (LIN-4752). Both are read from the source commit,
// never the working tree; `--refresh-lock` writes the lock into the working tree for review.
export const MANIFEST_PATH = 'scripts/export/manifest.json';
// The lock's path has one owner, the Library's clearance gate, which reads the same file (LIN-4781).
export { LOCK_REL as LOCK_PATH } from '../../lib/shipped-paths.js';
// The rules engine's data (nickname terms, denylisted ids and handles). Itself `out`: in the stage it refuses.
export const RULES_DATA_PATH = 'scripts/export/denylist.json';
// Trees held back by default (LIN-4607, decided 6 Dec): a file under one ships only when a papers
// entry names it with its clearance; anything else under them stays out without an out entry.
export const HELD_ROOTS = Object.freeze(['docs/papers/', 'docs/archive/']);
export const DEFAULT_SOURCE = 'origin/main';
