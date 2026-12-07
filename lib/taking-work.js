// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The two ways a workspace takes work, as two facts (LIN-4698).
 *
 * Harbour has two ways to take queued work, and each is set up on its own:
 *
 *   - Simple Dispatcher: a program on the owner's machine that polls Harbour with a
 *     long-lived key: a runner key labelled `simple-dispatcher` (LIN-4589, made in Settings ›
 *     Taking work), or a queue token from the dispatch token store (lib/dispatch-tokens.js)
 *     until LIN-4592 retires those.
 *   - The Claude Code runner: the owner's own Claude Code session, holding a short-lived
 *     proxy key that carries the `take` grant, minted from the pasted prompt on /runner.
 *
 * Before this module Settings asked one either-one question ("is there some way to take
 * work?") and folded both ways' last use into one "Last poll", so it said "Runner ready"
 * with only a dispatcher key, and one way could look healthy while the other was dead.
 * Everything Settings says about the state of taking work is now computed here, per way.
 *
 * Run controls keep the either-one rule on purpose: either way lets the owner dispatch.
 * `canTakeWork` below is that rule, spelled once: `createRunControlsResolver`
 * (lib/run-controls.js) and the Settings places that want it (halt controls, Models) all
 * call it.
 *
 * Pure: the route passes the two stores' rows and the clock.
 *
 * "Working" is one limit, NOBODY_LISTENING_MS (lib/consumer-poll-warning.js), the single
 * limit Harbour already uses for "nobody is listening". A key used longer ago than that
 * reads "not seen lately". Stated limit: a key's last use is its last call to Harbour, not
 * a poll or a heartbeat (`validateToken` bumps `lastUsedAt` on every call), so the page
 * says "last used", never "polling".
 */

import { isLiveKey, hasTakeGrant } from './settings-keys.js';
import { NOBODY_LISTENING_MS, getConsumerLastSeenAt } from './consumer-poll-warning.js';
import { isSimpleDispatcherKey } from './proxy-scopes.js';
import { toEpochMs } from './utils/time.js';

/** An unexchanged bootstrap: the prompt or key was copied, nobody has picked it up yet. */
const isWaitingBootstrap = (row) => row.kind === 'bootstrap' && !row.consumed;

function latestIso(rows) {
  let best = null;
  for (const row of rows) {
    const t = Date.parse(row.lastUsedAt);
    if (Number.isFinite(t) && (!best || t > best.t)) best = { t, v: row.lastUsedAt };
  }
  return best ? best.v : null;
}

function wayOf(live, now, { waiting = false } = {}) {
  const lastUsedAt = latestIso(live);
  let state = 'none';
  if (live.length) state = lastUsedAt ? 'seen' : (waiting ? 'waiting' : 'unused');
  const recent = Boolean(lastUsedAt) && now - Date.parse(lastUsedAt) <= NOBODY_LISTENING_MS;
  return { state, liveCount: live.length, lastUsedAt, recent };
}

/**
 * @param {Object} args
 * @param {Array} [args.proxyRows] - ProxyTokenStore.listTokens(urlKey)
 * @param {Array} [args.dispatchRows] - DispatchTokenStore.listTokens(urlKey)
 * @param {number} [args.now]
 * @returns {{dispatcher: Way, runner: Way}} where Way is
 *   `{ state: 'none'|'waiting'|'unused'|'seen', liveCount: number, lastUsedAt: ?string, recent: boolean }`.
 *   `waiting`: every live key of that way is an unexchanged bootstrap (the dispatcher's way only when it
 *   has a Simple Dispatcher runner key; a queue token is never a bootstrap).
 */
export function takingWorkOf({ proxyRows = [], dispatchRows = [], now = Date.now() } = {}) {
  const rowsOf = (rows) => (Array.isArray(rows) ? rows : []);
  const dispatchLive = rowsOf(dispatchRows).filter(row => row && isLiveKey(row, now));
  // LIN-4589: Simple Dispatcher's runner key (`take` + its server-fixed label) is the dispatcher's way,
  // not the Claude Code runner's. Until LIN-4592 retires queue tokens, both kinds count there.
  const takeLive = rowsOf(proxyRows).filter(row => row && hasTakeGrant(row) && isLiveKey(row, now));
  const sdLive = takeLive.filter(isSimpleDispatcherKey);
  const runnerLive = takeLive.filter(row => !isSimpleDispatcherKey(row));
  const dispatcherLive = [...dispatchLive, ...sdLive];
  return {
    dispatcher: wayOf(dispatcherLive, now, { waiting: sdLive.length > 0 && dispatcherLive.every(isWaitingBootstrap) }),
    runner: wayOf(runnerLive, now, { waiting: runnerLive.length > 0 && runnerLive.every(isWaitingBootstrap) })
  };
}

/**
 * The runner poll's `otherConsumerLastSeenAt` (LIN-3130, LIN-4589): when Simple Dispatcher last called
 * Harbour, so the Claude Code runner kit defers to it (`other-consumer`, lib/runner-kit/runner.mjs).
 * The latest `lastUsedAt` across the workspace's queue tokens and its live Simple Dispatcher runner keys
 * (`isSimpleDispatcherKey`: `take` AND the server-fixed label), other than the caller's own key. The kit's
 * own keys never count, so its polls cannot make it defer to itself; a hand key a person names
 * `simple-dispatcher` has no grant and does not count. "Live" is `isLiveKey`: not expired, not a spent
 * bootstrap (an unexchanged one has never been used). Fail-soft like `getConsumerLastSeenAt`: a missing
 * store or a failed read counts as nothing seen.
 *
 * The three-argument `getConsumerLastSeenAt` (every take key, the dispatch factory's enqueue stamp) keeps
 * its meaning; this is its sibling for the one reader that must tell Simple Dispatcher from the kit.
 *
 * @param {Object} args
 * @param {Object} [args.dispatchTokenStore] - `listTokens(urlKey)`
 * @param {Object} [args.proxyTokenStore] - `listTokens(urlKey)`
 * @param {string} args.urlKey
 * @param {?string} [args.callerTokenId] - the polling key's own id, never counted
 * @param {number} [args.now]
 * @returns {Promise<string|null>} ISO timestamp, or null
 */
export async function otherConsumerLastSeenAt({ dispatchTokenStore = null, proxyTokenStore = null, urlKey, callerTokenId = null, now = Date.now() }) {
  if (!urlKey) return null;
  let latest = toEpochMs(await getConsumerLastSeenAt(dispatchTokenStore, urlKey));
  if (proxyTokenStore && typeof proxyTokenStore.listTokens === 'function') {
    const rows = await proxyTokenStore.listTokens(urlKey).catch(() => []);
    for (const row of rows || []) {
      if (!isSimpleDispatcherKey(row) || !isLiveKey(row, now)) continue;
      if (callerTokenId && row.tokenId === callerTokenId) continue;
      const seen = toEpochMs(row.lastUsedAt);
      if (seen != null && (latest == null || seen > latest)) latest = seen;
    }
  }
  return latest != null ? new Date(latest).toISOString() : null;
}

/** Either way is set up: the run-controls rule (lib/run-controls.js calls this; so does Settings). */
export function canTakeWork(takingWork) {
  return Boolean(takingWork) && (takingWork.dispatcher.state !== 'none' || takingWork.runner.state !== 'none');
}

/**
 * The sidebar's state for the Taking work area: one distinct short state per combination
 * (each at most STATE_MAX_LENGTH, lib/settings-areas.js). A fresh workspace reads "Not set up".
 */
export function takingWorkStateText(takingWork) {
  const d = takingWork?.dispatcher?.state && takingWork.dispatcher.state !== 'none';
  const r = takingWork?.runner?.state && takingWork.runner.state !== 'none';
  if (d && r) return 'Both keys';
  if (d) return 'Dispatcher key';
  if (r) return 'Runner key';
  return 'Not set up';
}

/**
 * LIN-4589: what a not-yet-picked-up key reads as, per way: the runner's comes from a pasted prompt,
 * Simple Dispatcher's is a key pasted into its config and exchanged on its first start.
 */
const WAITING_TEXT = Object.freeze({
  runner: 'Prompt copied, not picked up yet',
  dispatcher: 'Key made, Simple Dispatcher has not picked it up yet'
});

/**
 * Whether one way is working, in words: the status line both sections of the Taking work
 * area and Health share. `formatWhen(iso)` is the caller's relative-time formatter.
 * `tone` is 'ok' (used within the limit), 'warn' (used, but not lately) or '' (nothing to say yet).
 * `which` ('dispatcher' or 'runner', default 'runner') picks the waiting words.
 */
export function wayStatus(way, formatWhen, which = 'runner') {
  switch (way?.state) {
    case 'waiting': return { text: WAITING_TEXT[which] || WAITING_TEXT.runner, tone: '' };
    case 'unused': return { text: 'Key made, not used yet', tone: '' };
    case 'seen': return way.recent
      ? { text: `Last used ${formatWhen(way.lastUsedAt)}`, tone: 'ok' }
      : { text: `Last used ${formatWhen(way.lastUsedAt)}, not seen lately`, tone: 'warn' };
    default: return { text: 'No key yet', tone: '' };
  }
}
