// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The workshop-only roots and the workshop test home (LIN-4608 P1, LIN-4761).
 *
 * The workshop is the full private tree; the public tree is what the export ships. These roots
 * exist only in the workshop: research papers, reviews, the archive, experiments and the recorded
 * eval fixtures. A census that excludes one of them may skip its "stale exclusion: this path does
 * not exist" check for that root alone, since in the public tree the root is absent by design, or holds
 * only the papers John cleared (plan-c5bab815 decision 4; the held roots, below). The list is the one place that says so; the workshop test
 * tests/unit/workshop/workshop-roots.test.js holds that each root still exists in the workshop, so
 * the list cannot go stale, and that the export's HELD_ROOTS are all in it.
 *
 * The held roots (docs/papers/, docs/archive/) are held by default, not whole: a paper John clears ships through the
 * manifest's papers list (LIN-4609; the first clearance, LIN-4784, ships most of docs/papers/). So the public tree has
 * docs/papers/, holding only cleared papers and their figures, and heldBackHere checks an entry under it at full
 * strength there: a census entry naming a held file under docs/papers/ would read stale in the public tree. Today the
 * only census entry under it is the `docs/papers/` exclusion itself (helpers/retirement-census.js), which that tree has.
 *
 * It lives beside the census helpers, not under scripts/export/, because shipped censuses import it
 * and the export's own files may stay out of the public tree.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const WORKSHOP_ONLY_ROOTS = Object.freeze([
  'docs/papers/',
  'docs/reviews/',
  'docs/archive/',
  'experiments/',
  'scripts/eval/fixtures/',
]);

/**
 * The other paths the export keeps out that a shipped census names (LIN-4764). The public tree is what the export
 * manifest (scripts/export/, LIN-4754) classifies in, and it keeps out more than the roots above: workshop research
 * notes, dated eval records and the workshop-only scripts. Only the ones a shipped census's exclusion or allowance names
 * are listed, each as the manifest's own `out` entry (a tree ending in `/`, or one file). The workshop test
 * tests/unit/workshop/workshop-roots.test.js holds that each exists here and that the real manifest keeps every tracked
 * file under it out, so the list cannot go stale or let a shipped path pass as held.
 */
export const WORKSHOP_ONLY_PATHS = Object.freeze([
  'docs/autopilot-experiment.md',
  'docs/lin-260-prompt-scaling-research.md',
  'docs/lin-418-llm-tracking-research.md',
  'docs/plan-LIN-180-dispatch-custom-prompt.md',
  'docs/plans/',
  'docs/prompt-pipeline/',
  'docs/prompt-system-audit.html',
  'docs/prompt-system-audit.md',
  'docs/recommendation-engine-redesign.md',
  'scripts/drop-task-snapshots-collection.mjs',
  'scripts/dry-run-owner-backfill.mjs',
  'scripts/eval-plan-review-verdict.mjs',
  'scripts/eval/assessment-scaffold-out/',
  'scripts/eval/build-widened-routing-fixtures.mjs',
  'scripts/eval/fixtures-widened/',
  'scripts/eval/jev-routing-corpus.json',
  'scripts/eval/jev-routing-eval.mjs',
  'scripts/eval/jev-routing-out/',
  'scripts/eval/lin-263-spike2-out/',
  'scripts/eval/lin-263-spike2-results.md',
  'scripts/eval/lin-263-spike3-out/',
  'scripts/eval/lin-263-spike4-results.md',
  'scripts/eval/lin-3309-pass-bar/',
  'scripts/eval/lin-3372-selector-context/',
  'scripts/eval/recommend-baseline/',
  'scripts/export/manifest.json',
  'scripts/owner-backfill-mongo-smoke.test.mjs',
  'scripts/owner-backfill-script.test.mjs',
  'scripts/owner-backfill.js',
  'scripts/owner-backfill.test.mjs',
  'scripts/run-owner-backfill.mjs',
  'scripts/survey-overlap-lib.mjs',
]);

/** True when a repo-relative path is a workshop-only entry (a root or a listed path) or lies under one. */
const coveredBy = (entry, path) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry);

/** True when a repo-relative path lies under a workshop-only root. */
export const isUnderWorkshopOnlyRoot = (path) => WORKSHOP_ONLY_ROOTS.some((root) => path.startsWith(root));

/**
 * True when a repo-relative path lies under a workshop-only root, or is or lies under a workshop-only path, that this
 * tree does not have: the public tree, where it is held back by design (LIN-4763, LIN-4764, plan-c5bab815
 * decision 4; a held root the public tree has, with its cleared papers, is checked at full strength). A census's exclusion or allowance there names nothing, and is not stale for that. Anywhere else, or
 * under an entry this tree has (the workshop, where tests/unit/workshop/workshop-roots.test.js holds that every entry
 * exists), it is false, so the census's stale check runs at full strength.
 * @param {string} path - repo-relative
 * @param {(entry: string) => boolean} rootExists - whether this tree has the root or path
 */
export function heldBackHere(path, rootExists) {
  const entry = [...WORKSHOP_ONLY_ROOTS, ...WORKSHOP_ONLY_PATHS].find((e) => coveredBy(e, path));
  return entry !== undefined && !rootExists(entry);
}

// Where tests whose subject is private material live (plan-c5bab815 decision 1). Both trees are
// carried `out` by the export manifest and run by the workshop's CI only.
export const WORKSHOP_UNIT_DIR = 'tests/unit/workshop/';
export const WORKSHOP_E2E_DIR = 'tests/e2e/workshop/';
// The glob every unit-test command names. In the public tree it matches nothing and `node --test`
// passes on that (finding-705edcbf): no skip logic anywhere.
export const WORKSHOP_UNIT_GLOB = 'tests/unit/workshop/*.test.js';

/**
 * The `.js` files a census of the unit suites should read, as names relative to tests/unit/: the top
 * level and the workshop folder (`workshop/<name>`), which the unit run covers too. The workshop folder
 * is absent from the public tree, so a missing folder lists nothing rather than throwing.
 */
export function unitSuiteFiles(unitDir) {
  const workshop = join(unitDir, 'workshop');
  const top = readdirSync(unitDir).filter((f) => f.endsWith('.js'));
  const held = existsSync(workshop) ? readdirSync(workshop).filter((f) => f.endsWith('.js')).map((f) => `workshop/${f}`) : [];
  return [...top, ...held].sort();
}
