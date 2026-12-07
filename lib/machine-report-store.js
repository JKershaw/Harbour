// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4714: machine report store. Collection `machine-reports`.
 *
 * One doc per (urlKey, tokenId): the key that sent the beat is the machine (the key's name is the
 * machine's name; there is no machine record). REPLACED whole on every beat:
 *   { _id: `${urlKey}::${tokenId}`, urlKey, tokenId, consumerKind, receivedAt, expiresAt, report? }
 * `report` is present only when that beat carried a valid one (lib/consumer-heartbeat.js,
 * isMachineReport): the latest report is what the latest beat said, so a beat without one clears it
 * rather than leaving an old report under a fresh `receivedAt`.
 *
 * Keyed on the key's id, not `instanceId` (a restart is the same machine) and not the label (every
 * Simple Dispatcher key shares one). A beat with no tokenId writes nothing here.
 *
 * Retention: expiresAt = receivedAt + MACHINE_REPORT_TTL_MS, the longest a key lives
 * (LIFETIME_PROFILES.standing), so a quiet machine reads as "not seen lately" (lib/machine-reports.js)
 * for as long as its key could still exist instead of vanishing. A revoked key's doc can linger until
 * then, but readers join to live keys by id, so it is never shown. No TTL index (LIN-610): reads filter
 * `expiresAt > now` and the hourly cleanup (lib/hourly-cleanup.js) deletes expired docs.
 */
import { LIFETIME_PROFILES } from './proxy-scopes.js';
import { machineViewOf } from './machine-reports.js';

export const MACHINE_REPORT_TTL_MS = LIFETIME_PROFILES.standing.workingTtlSeconds * 1000;

export class MachineReportStore {
  /** @param {{collection: Object}} options - the 'machine-reports' collection */
  constructor({ collection }) {
    this.collection = collection;
  }

  /**
   * Replace the machine's doc with this beat's. Throws on a backend failure (the ingest handler's 500).
   *
   * @param {Object} args
   * @param {string} args.urlKey
   * @param {string|null} args.tokenId - id of the key that sent the beat
   * @param {Object} args.parsed - parseHeartbeat() output
   * @param {Date} [args.now]
   * @returns {Promise<boolean>} whether a doc was written
   */
  async record({ urlKey, tokenId, parsed, now = new Date() }) {
    if (!urlKey || !tokenId) return false;
    const _id = `${urlKey}::${tokenId}`;
    const doc = {
      _id,
      urlKey,
      tokenId,
      consumerKind: parsed.consumerKind,
      receivedAt: now,
      expiresAt: new Date(now.getTime() + MACHINE_REPORT_TTL_MS),
      ...(parsed.report ? { report: parsed.report } : {})
    };
    await this.collection.replaceOne({ _id }, doc, { upsert: true });
    return true;
  }

  /**
   * Every unexpired machine of a workspace as a machineViewOf view, newest beat first.
   * @returns {Promise<ReturnType<typeof machineViewOf>[]>}
   */
  async listForWorkspace(urlKey, now = new Date()) {
    const docs = await this.collection.find({ urlKey, expiresAt: { $gt: now } }).toArray();
    return docs
      .sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime())
      .map(doc => machineViewOf(doc, now));
  }

  /**
   * Delete expired docs. Never throws; returns the deleted count.
   * @returns {Promise<number>}
   */
  async cleanup(now = new Date()) {
    try {
      const result = await this.collection.deleteMany({ expiresAt: { $lt: now } });
      return result.deletedCount || 0;
    } catch (err) {
      console.error('Machine report cleanup error:', err);
      return 0;
    }
  }
}
