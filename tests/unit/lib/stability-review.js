// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared by the stability tests and their workshop halves (LIN-4764), so each lookup is spelled once:
 *  - rowsOf: a stability-measures reading's rows keyed by row key (tests/unit/stability-measures.test.js and
 *    tests/unit/workshop/stability-measures-evidence.test.js);
 *  - the Stability Review prompt's bullets and the one naming a committed declaration of its measures
 *    (tests/unit/periodicals.test.js and tests/unit/workshop/periodicals-stability-declaration.test.js).
 */

/** A reading's rows by key: { [row.key]: row }. */
export const rowsOf = (reading) => Object.fromEntries(reading.measures.flatMap((m) => m.rows.map((r) => [r.key, r])));

/** The prompt's top-level bold bullets (`- **...`), in order. */
export const bulletLinesOf = (prompt) => prompt.split('\n').filter((line) => line.startsWith('- **'));

/** The bullet that defers to a committed declaration of the review's measures, or '' when there is none. */
export const declarationBulletOf = (prompt) => bulletLinesOf(prompt).find((line) => /declaration of this review's measures/.test(line)) || '';
