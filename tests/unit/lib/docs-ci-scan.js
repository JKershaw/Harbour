// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The file scan behind tests/unit/docs-ci-status-signed-in.test.js (LIN-4742): CLAUDE.md and every text
 * file under docs/, except the folders the public export leaves out.
 *
 * It lives here so two tests read the one scan. The shipped test holds a floor set from the public tree
 * (the smaller of the two trees); the workshop test tests/unit/workshop/docs-ci-status-floor.test.js
 * holds the workshop's own, higher floor, so a scan that loses most of docs/ in the workshop still fails
 * (LIN-4608 close-out: a loosened guard needs a witness, plan-c5bab815 decision 4).
 */
import { readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

// LIN-1687's Out list, as repo-relative path tests. The papers' evidence folders are
// each paper's `*-evidence/` folder; the charter transcript is one named folder.
const LEFT_OUT = [
  (path) => path.startsWith('docs/reviews/'),
  (path) => path.startsWith('docs/plans/survey/'),
  (path) => path.startsWith('docs/papers/harbour/how-the-charter-got-complicated-transcript/'),
  (path) => path.startsWith('docs/papers/') && /\/[^/]*-evidence\//.test(path),
];

// Binary files can hold no instruction.
const BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2']);

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

/**
 * The repo-relative paths the scan reads.
 * @param {string} repoRoot absolute path of the tree to scan
 * @returns {string[]}
 */
export function scannedFiles(repoRoot) {
  const files = ['CLAUDE.md'];
  for (const full of walk(join(repoRoot, 'docs'))) {
    const path = relative(repoRoot, full).split(sep).join('/');
    if (BINARY.has(extname(path).toLowerCase())) continue;
    if (LEFT_OUT.some((leftOut) => leftOut(path))) continue;
    files.push(path);
  }
  return files;
}
