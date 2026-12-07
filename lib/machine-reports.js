// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4714: the one reader of a machine's latest report (lib/machine-report-store.js). Pure.
 *
 * "Seen lately" and "ready" are decided here, once, for the machine list, Dispatch and the queue
 * (LIN-4721, LIN-4720): they join these views to the workspace's keys by `tokenId` (the key's name is
 * the machine's name, lib/settings-keys.js) and never re-derive either rule.
 *
 * `seenLately` uses NOBODY_LISTENING_MS, imported from lib/consumer-poll-warning.js and never copied, with
 * the same boundary as buildConsumerPollWarning: a beat exactly at the limit is still seen lately, one
 * older than it is not. So the "nobody listening" warning and this read cannot disagree. It is NOT the
 * heartbeat GET's `stale` (3 x intervalMs): the ticket names the existing limit.
 */
import { NOBODY_LISTENING_MS } from './consumer-poll-warning.js';

/**
 * @param {Object} doc - a machine-reports doc
 * @param {Date} [now]
 * @returns {{tokenId: string, consumerKind: string, receivedAt: string, ageMs: number,
 *   seenLately: boolean, report: (Object|null)}}
 */
export function machineViewOf(doc, now = new Date()) {
  const receivedAt = new Date(doc.receivedAt);
  const ageMs = Math.max(0, now.getTime() - receivedAt.getTime());
  return {
    tokenId: doc.tokenId,
    consumerKind: doc.consumerKind,
    receivedAt: receivedAt.toISOString(),
    ageMs,
    seenLately: ageMs <= NOBODY_LISTENING_MS,
    report: doc.report ?? null
  };
}

/**
 * The one definition of "a ready machine that can run the harness": seen lately, and its latest report
 * says that harness is `ready`. A machine whose last beat carried no report is not ready for anything.
 *
 * @param {ReturnType<typeof machineViewOf>|null} view
 * @param {string} harnessId
 * @returns {boolean}
 */
export function isReadyFor(view, harnessId) {
  if (!view?.seenLately || !Array.isArray(view.report?.harnesses)) return false;
  return view.report.harnesses.some(h => h.id === harnessId && h.state === 'ready');
}
