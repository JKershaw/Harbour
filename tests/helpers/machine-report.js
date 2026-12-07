// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4714: the machine-report test data, in one place. `FIXTURE` is tests/fixtures/machine-report.json, the
 * example Harbour posts and reads back (Simple Dispatcher pins it, LIN-4713). `largestReport()` fills a report
 * with 80-character model ids until one more would pass REPORT_LIMITS.maxBytes; `wide` also sets every other
 * field of the report to its longest, for the body-cap check.
 */
import { readFileSync } from 'node:fs';
import { REPORT_LIMITS } from '../../lib/consumer-heartbeat.js';

export const FIXTURE = Object.freeze(JSON.parse(readFileSync(new URL('../fixtures/machine-report.json', import.meta.url), 'utf8')));

/** A fresh, mutable copy of FIXTURE. */
export const fixtureReport = () => structuredClone(FIXTURE);

/** @param {{wide?: boolean}} [options] */
export function largestReport({ wide = false } = {}) {
  const harness = (i) => wide
    ? { id: `h${i}`.padEnd(32, 'h'), state: 'not-supported', version: 'v'.repeat(REPORT_LIMITS.maxVersionLength), loginExpiresAt: '2026-12-07T12:00:00.000Z', models: [] }
    : { id: `harness-${i}`, state: 'ready', models: [] };
  const report = { harnesses: Array.from({ length: REPORT_LIMITS.maxHarnesses }, (_, i) => harness(i)) };
  if (wide) Object.assign(report, { profile: 'p'.repeat(24), opens: 'background', terminal: 't'.repeat(REPORT_LIMITS.maxTerminalLength) });
  const size = () => Buffer.byteLength(JSON.stringify(report));
  for (const h of report.harnesses) {
    while (h.models.length < REPORT_LIMITS.maxModels) {
      h.models.push(`m${h.models.length}`.padEnd(80, 'x'));
      if (size() > REPORT_LIMITS.maxBytes) { h.models.pop(); return report; }
    }
  }
  return report;
}
