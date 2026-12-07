// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The ways a file spells out Autopilot's ranks (LIN-4382), shared by tests/unit/lin-4382-precedence-written-once.test.js
 * and the workshop's held-docs check (tests/unit/workshop/lin-4382-survey-notes-pointer.test.js), which LIN-4763 and
 * LIN-4764 split from it.
 */
/**
 * Ways a file spells out the ranks, old and new. Whitespace is collapsed before matching, so
 * a rewrap does not hide one. Pointers ("walk the stack under the precedence policy") and the
 * ~40 unrelated uses of the word "precedence" in lib/ match none of these.
 */
export const RANK_PATTERNS = [
  // The old two- and three-level lists: "(1) an explicit goal from the human, else (2) ...".
  /\(1\)\**\s*an? (explicit )?goal from the human,? else/i,
  /overdue periodical/i,
  /past its cadence threshold/i,
  /supersedes the Orient/i,
  // The new order's own distinctive clauses.
  /no stack work can move now/i,
  /a Periodical lane reading `due`, the weekly floor/i
];

export const squash = (text) => text.replace(/\s+/g, ' ');

/**
 * LIN-4415: the retired completion tail's wording, its pointers, its LIN-4349 budget branch and its chain guard. Matched
 * after squash. Shared since LIN-4764 with the workshop's check of docs/autopilot.md, which the export keeps out.
 * `isPeriodicalReview` (LIN-4398) is a different symbol and is not matched: the `periodicalReview` pattern is
 * case-sensitive and word-bounded.
 */
export const RETIRED_TAIL = [
  /policy's tail/i,
  /scoped-run tail/i,
  /scoped run's tail/i,
  /ends with one Periodical/i,
  /takes no tail/i,
  /tail of its own/i,
  /\bperiodicalReview\b/,
  /one Periodical, then stop/i,
  /then the tail/i
];
