// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The refire broker's session-key mint (LIN-1397, LIN-3135, LIN-3805, LIN-4468, LIN-4492), one body for
 * its two doors (LIN-4589):
 *
 *   - the queue door, POST /api/dispatch/broker-token (routes/dispatch.js), behind a queue token;
 *   - the runner door, POST /api/proxy/runner/broker-token (routes/proxy-runner.js), behind a runner key
 *     (`take` grant).
 *
 * Both mint a single-use bootstrap for a session a runner refires, and reply the same shape: 201
 * `{ token }` on the declared lane, 201 `{ token, expiresAt }` on the plain lane. They differ in one
 * policy, and it is a required argument so no door can omit it:
 *
 *   - `queue` (unchanged from the route this was extracted from): `itemId` optional. The taker check
 *     (B2, by label) runs only on a row with a grant declaration; an itemless call and an undeclared row
 *     get the plain mint (stamped from the row when one is named). The queue door's ownerless lane
 *     (LIN-1447/1448) stays in that door, before this runs.
 *   - `runner`: `itemId` required (400, nothing minted, without one). Before ANY mint lane the caller
 *     must hold a key id and an owner, and the row must be live and taken by this key's id, read through
 *     `readTakenForUsage` (`ownershipFilterOf`, lib/dispatch-store.js: the one "who took this row" rule).
 *     Keyed on the id, not the label: every Simple Dispatcher key carries the same server-fixed label, so
 *     a label check would let any of them mint for another's rows. A refusal is 403
 *     `REFIRE_CALLER_NOT_PERMITTED` with one body for every reason.
 *
 * What both still leave (stated, LIN-4589 Decision 3): a plain-lane mint goes through `createToken`,
 * which forces `parentTokenId` null, so a session key outlives revoking the key that minted it. The
 * runner door bounds that to rows the minting key itself took.
 *
 * A store read fault is the retryable 503 (`replyStoreFault`), nothing minted.
 */
import { badRequest, jsonError, serviceUnavailable, replyStoreFault } from './errors.js';
import { stampFromRow, stampForItem } from './item-stage-stamp.js';
import { dispatchMintOptions } from './stage-writes.js';
import { provisionResumeCredential, isStructuralGrantRefusal } from './proxy-preamble.js';
import { BOOTSTRAP_TOKEN_TTL_SECONDS } from './proxy-tokens.js';
import { READ_WRITE } from './proxy-scopes.js';
import { UUID_REGEX } from './dispatch-validation.js';
import { deriveTerminalStatus, NEVER_RAN } from './dispatch-terminal.js';

/** The two door policies. */
export const BROKER_POLICY = Object.freeze({ QUEUE: 'queue', RUNNER: 'runner' });

const NOT_PERMITTED_MESSAGE = 'Caller may not re-mint the declared credential for this item';

/**
 * One generic body for every reason, so the response never says which condition failed; the reason goes
 * to the server log only.
 */
function refusalOf(res, logTag, urlKey, itemId) {
  return (reason) => {
    console.warn(logTag, { urlKey, itemId, reason });
    return jsonError(res, 403, NOT_PERMITTED_MESSAGE, { code: 'REFIRE_CALLER_NOT_PERMITTED', retryable: false });
  };
}

/** A row the taker may still re-mint for: present, not never-ran, taken, not closed by its own feedback. */
function livenessRefusalOf(row) {
  if (!row) return 'status-unreadable';
  if (NEVER_RAN.has(row.status)) return 'terminal';
  if (row.status !== 'taken') return 'not-taker';
  // LIN-3364: deliberately `deriveTerminalStatus`, not `deriveWireTerminal` — a closed stamp is a liveness fact for readers, not a revocation; a still-alive runner keeps its re-mint.
  if (deriveTerminalStatus(row.feedback) !== null) return 'terminal';
  return null;
}

/**
 * The declared lane (LIN-3135 R2): re-mint through the T2 helper, which re-reads the record itself and
 * mints from the RECORDED owner/workspace/grants. `createdBy` is ignored on that declared branch; it is
 * passed only for the window where the row vanished between the two reads, where the helper's plain path
 * then mints exactly the grant-less bootstrap for this caller — never an ownerless one, and never
 * claiming to be declared. `expiresAt` is omitted: the helper does not return it and a derived value
 * would be a second source of truth.
 */
async function mintDeclared(res, { proxyTokenStore, dispatchQueueStore, urlKey, itemId, createdBy, baseUrl, row }) {
  let resumed;
  try {
    // LIN-4468: the refired row's own stage stamps the re-minted token (its kind, its ticket).
    const stamp = stampFromRow(row);
    resumed = await provisionResumeCredential({
      proxyTokenStore,
      dispatchStore: dispatchQueueStore,
      urlKey,
      baseUrl,
      label: 'refire-broker',
      harness: 'claude-code',
      followUpTo: itemId,
      createdBy,
      prompt: null,
      writes: stamp.writes,
      writesTarget: stamp.writesTarget,
      // LIN-4492: the refired row's own run (or the run it resumes), the same stamp as its stage.
      passId: stamp.passId
    });
  } catch (err) {
    if (isStructuralGrantRefusal(err)) {
      return jsonError(res, err.status, err.message, { code: err.code, retryable: false });
    }
    if (replyStoreFault(res, err)) return;
    console.error('Broker-token declared re-mint failed:', err?.code || err?.message);
    if (err?.code === 'OWNER_CHECK_UNAVAILABLE' || err?.proxyAttachFailed) {
      return serviceUnavailable.json(res, 'Could not re-mint the declared broker token; retry');
    }
    return serviceUnavailable.json(res, 'Could not mint a broker bootstrap token');
  }

  if (!resumed?.bootstrapToken) {
    return serviceUnavailable.json(res, 'Could not mint a broker bootstrap token');
  }
  return res.status(201).json({ token: resumed.bootstrapToken });
}

/**
 * The plain lane (LIN-4468): a grant-less bootstrap stamped with the row's stage. `stampOf` yields the
 * stamp; a fault reading it is caught with the mint (503), so nothing is minted unstamped.
 */
async function mintPlain(res, { proxyTokenStore, urlKey, createdBy, stampOf }) {
  let minted;
  try {
    const stamp = await stampOf();
    minted = await proxyTokenStore.createToken(urlKey, {
      kind: 'bootstrap',
      scope: READ_WRITE,
      label: 'refire-broker',
      ttl: BOOTSTRAP_TOKEN_TTL_SECONDS,
      createdBy,
      // LIN-4492: a runner's broker token is a dispatch credential; it names the refired row's run (none for an
      // itemId-less refire, which `writerOf` will refuse once the records routes wire it: LIN-4493).
      ...dispatchMintOptions({ writes: stamp.writes, writesTarget: stamp.writesTarget, passId: stamp.passId })
    });
  } catch (err) {
    console.error('Broker-token mint failed:', err.message);
    return serviceUnavailable.json(res, 'Could not mint a broker bootstrap token');
  }

  if (!minted?.token) {
    return serviceUnavailable.json(res, 'Could not mint a broker bootstrap token');
  }
  return res.status(201).json({ token: minted.token, expiresAt: minted.expiresAt });
}

/** Reads the row's grant declaration; null after replying (503) on a fault. Never a fallback mint. */
async function readDeclaration(res, dispatchQueueStore, urlKey, itemId) {
  try {
    return { lookup: await dispatchQueueStore.getGrantDeclaration(urlKey, itemId) };
  } catch (err) {
    // The store already logged the fault (ids only).
    if (replyStoreFault(res, err)) return null;
    serviceUnavailable.json(res, 'Could not read the item\'s grant declaration; retry');
    return null;
  }
}

/**
 * B1 (authority): the caller's key was created by the RECORDED owner's own session. It gates only — the
 * mint owner stays the recorded one. An ownerless record has no owner to compare, so B1 is skipped and the
 * helper refuses it GRANT_OWNERLESS (B2 applies first).
 */
function ownerMismatch(lookup, callerOwner) {
  const recordedOwner = lookup.record?.ownerAccountId;
  return typeof recordedOwner === 'string' && recordedOwner.trim() !== '' && callerOwner !== recordedOwner;
}

async function queueDoor(res, ctx) {
  const { dispatchQueueStore, urlKey, itemId, caller } = ctx;
  // Absent → the inline plain mint, untouched, with no store read.
  if (itemId !== undefined) {
    // Present but malformed fails closed rather than falling back.
    if (typeof itemId !== 'string' || !UUID_REGEX.test(itemId)) {
      return badRequest.json(res, 'Invalid item ID format');
    }
    const read = await readDeclaration(res, dispatchQueueStore, urlKey, itemId);
    if (!read) return;
    const { lookup } = read;

    if (lookup?.state === 'record') {
      const refuse = refusalOf(res, '[dispatch] broker-declared-remint-refused', urlKey, itemId);
      if (ownerMismatch(lookup, caller.owner)) return refuse('owner-mismatch');

      // B2 (session binding): this caller took the row and it is still live on its own feedback — the
      // addFeedback ownership precedent, as a read, keyed on the queue token's label.
      // LIN-3805: getItemFeedback returns null only for a genuinely absent row and throws a
      // DispatchStoreFault on a read fault. A fault is a retryable 503 (still fails closed: nothing is
      // minted), never the final 403 `status-unreadable` the runner would give up on; any other error is
      // a bug and is rethrown to the global 500.
      let row = null;
      try {
        row = await dispatchQueueStore.getItemFeedback(urlKey, itemId);
      } catch (err) {
        if (replyStoreFault(res, err)) return;
        throw err;
      }
      const dead = livenessRefusalOf(row);
      if (dead) return refuse(dead);
      if (!caller.label || row.takenByTokenLabel !== caller.label) return refuse('not-taker');
      return mintDeclared(res, { ...ctx, createdBy: caller.owner, row });
    }
  }

  // LIN-4468: a refire that names an existing row (the runner always does) mints a plain token stamped
  // with that row's stage, not an unrestricted one. No itemId, or an itemId that names no row, is
  // stage-less and mints as before. A read fault is a 503: nothing is minted unstamped.
  return mintPlain(res, {
    ...ctx,
    createdBy: caller.owner,
    stampOf: () => (itemId !== undefined
      ? stampForItem(dispatchQueueStore, urlKey, itemId)
      : { writes: null, writesTarget: null, passId: null })
  });
}

async function runnerDoor(res, ctx) {
  const { dispatchQueueStore, urlKey, itemId, caller } = ctx;
  if (itemId === undefined || itemId === null) {
    return badRequest.json(res, 'itemId is required: a session key is minted for the row this key took');
  }
  if (typeof itemId !== 'string' || !UUID_REGEX.test(itemId)) {
    return badRequest.json(res, 'Invalid item ID format');
  }
  const refuse = refusalOf(res, '[dispatch] broker-runner-mint-refused', urlKey, itemId);
  // Fail closed before any read: with no id, `ownershipFilterOf` falls to its label branch, which matches
  // every legacy take under that label. Proxy keys always carry an id, and a grant-bearing key always has an
  // owner (the grant mint refuses an ownerless one); this is the guard if one ever does not.
  if (!caller.tokenId) return refuse('no-key-id');
  if (!caller.owner) return refuse('no-owner');

  // 1. Ownership: the row is taken by THIS key's id (the rule addFeedback and usage posts use).
  let taken;
  try {
    taken = await dispatchQueueStore.readTakenForUsage(itemId, urlKey, caller.label, { takenByTokenId: caller.tokenId });
  } catch (err) {
    if (replyStoreFault(res, err)) return;
    throw err;
  }
  if (!taken) return refuse('not-taker');

  // 2. Liveness, and the row the stamp is read from. A taker cannot change once a row is taken, so the two
  // reads cannot disagree on who took it.
  let row = null;
  try {
    row = await dispatchQueueStore.getItemFeedback(urlKey, itemId);
  } catch (err) {
    if (replyStoreFault(res, err)) return;
    throw err;
  }
  const dead = livenessRefusalOf(row);
  if (dead) return refuse(dead);

  // 3. Only then a mint lane: declared (B1, then the recorded authority) or plain (stamped from the row).
  const read = await readDeclaration(res, dispatchQueueStore, urlKey, itemId);
  if (!read) return;
  const { lookup } = read;
  if (lookup?.state === 'record') {
    if (ownerMismatch(lookup, caller.owner)) return refuse('owner-mismatch');
    return mintDeclared(res, { ...ctx, createdBy: caller.owner, row });
  }
  return mintPlain(res, { ...ctx, createdBy: caller.owner, stampOf: () => stampFromRow(row) });
}

/**
 * Mint a refired session's key and reply on `res`.
 *
 * @param {import('express').Response} res
 * @param {Object} args
 * @param {'queue'|'runner'} args.policy - BROKER_POLICY; required, an unknown value throws
 * @param {Object} args.proxyTokenStore
 * @param {Object} args.dispatchQueueStore
 * @param {string} args.urlKey - from the caller's key, never the body
 * @param {unknown} args.itemId - the body's `itemId`, unvalidated
 * @param {{owner: (string|null), label: (string|null), tokenId: (string|null)}} args.caller
 * @param {string} args.baseUrl - publicOrigin(req)
 * @returns {Promise<unknown>}
 */
export async function mintBrokerToken(res, args) {
  const { policy } = args;
  if (policy === BROKER_POLICY.QUEUE) return queueDoor(res, args);
  if (policy === BROKER_POLICY.RUNNER) return runnerDoor(res, args);
  throw new Error(`mintBrokerToken: unknown policy ${String(policy)}`);
}
