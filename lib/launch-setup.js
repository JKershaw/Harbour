// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one reader of a launch's setup (LIN-4717).
 *
 * A dispatcher posts one feedback entry per launch (simple-dispatcher `launch-setup.js`, LIN-4716):
 *
 *   { message: '[setup] ' + JSON, kind: 'setup', key: 'setup:<sessionId>:<launchMs>', stepId }
 *   JSON = { schema: 1, launch, harness, target, terminal, model, effort, effortRequested?, permissionProfile }
 *
 * The entry itself is the store: history rows are kept for the run's life and the key makes a retried post land once
 * (LIN-4556), so nothing copies the setup onto the run. A later reader (the Run page today, setup KPIs later) reads
 * the entries through this module.
 *
 * Two vintages are read the same way. From LIN-4717 on, the entry carries kind `setup` (a row in
 * lib/dispatch-feedback-kinds.js). Before it, Harbour dropped the unknown kind and kept the message, so those entries
 * are kind-less with the whole JSON in the message: they are read by the message's prefix, which is why no backfill is
 * needed. The prefix is read on a kind-less entry only; an entry with any other kind is never a setup, whatever its
 * message says.
 *
 * Every field is runner-supplied text that a page prints, so the read is strict: schema 1 only (another schema is "no
 * setup"), each field a string or null (anything else is null), unknown fields dropped, each string capped. It never
 * throws. Callers still escape what they print.
 *
 * `model` and `effort` here are what the LAUNCH asked for (null model = the harness's own default). The model the run
 * actually used is a different fact, read from its request records (lib/cost-read.js `lineageFigureOf`); the two are
 * never merged.
 *
 * This module imports nothing: lib/session-telemetry.js and the run view import it, and a leaf closes no cycle.
 */

/** The feedback-entry kind a setup is posted with (its row is in lib/dispatch-feedback-kinds.js). */
export const SETUP_KIND = 'setup';

/** The one wire schema this reader understands. */
export const SETUP_SCHEMA = 1;

/** The fields a setup carries, in wire order. `effortRequested` is sparse: present only when the launch asked for an effort its harness could not apply. */
export const SETUP_FIELDS = Object.freeze(['launch', 'harness', 'target', 'terminal', 'model', 'effort', 'effortRequested', 'permissionProfile']);

/** The longest a field may be when read; longer is cut to this. A real model id is well under it. */
export const SETUP_FIELD_MAX = 200;

const SETUP_PREFIX = '[setup] ';

const fieldOf = (value) => (typeof value === 'string' && value ? value.slice(0, SETUP_FIELD_MAX) : null);

/**
 * Read a `[setup] ` message. Null unless it is the prefix followed by a JSON object of schema 1.
 *
 * @param {unknown} message
 * @returns {{launch: string|null, harness: string|null, target: string|null, terminal: string|null, model: string|null, effort: string|null, effortRequested?: string, permissionProfile: string|null}|null}
 */
export function parseSetupMessage(message) {
  if (typeof message !== 'string' || !message.startsWith(SETUP_PREFIX)) return null;
  let parsed;
  try {
    parsed = JSON.parse(message.slice(SETUP_PREFIX.length));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== SETUP_SCHEMA) return null;
  const setup = {};
  for (const field of SETUP_FIELDS) {
    const value = fieldOf(parsed[field]);
    if (field === 'effortRequested') {
      if (value) setup.effortRequested = value;
    } else {
      setup[field] = value;
    }
  }
  return setup;
}

/**
 * The setup one feedback entry carries, or null. Kind `setup`, or kind-less with the prefix (stored before LIN-4717).
 *
 * @param {{kind?: string|null, message?: unknown}|null|undefined} entry
 * @returns {ReturnType<typeof parseSetupMessage>}
 */
export function readSetupEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.kind && entry.kind !== SETUP_KIND) return null;
  return parseSetupMessage(entry.message);
}

/**
 * Is this a kind-less entry that reads as a setup? The parked-wait walk and the transcript ask this for entries stored
 * before the kind existed (a kinded `setup` entry is already a relay by its row).
 *
 * @param {{kind?: string|null, message?: unknown}|null|undefined} entry
 * @returns {boolean}
 */
export function isKindlessSetupEntry(entry) {
  return !!entry && typeof entry === 'object' && !entry.kind && parseSetupMessage(entry.message) !== null;
}

/**
 * The step's setups, oldest first. `entries` is the step's feedback in posting order.
 *
 * @param {Array<object>|null|undefined} entries
 * @returns {Array<NonNullable<ReturnType<typeof parseSetupMessage>>>}
 */
export function setupsOf(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    const setup = readSetupEntry(entry);
    if (setup) out.push(setup);
  }
  return out;
}

/**
 * The latest setup among `entries` (the one the step runs on now: a warm follow-up does not relaunch, so it posts
 * none and the latest still stands), or null.
 *
 * @param {Array<object>|null|undefined} entries
 * @returns {ReturnType<typeof parseSetupMessage>}
 */
export function latestSetupOf(entries) {
  const all = setupsOf(entries);
  return all.length ? all[all.length - 1] : null;
}
