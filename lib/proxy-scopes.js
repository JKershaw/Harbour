// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Proxy token scope + grant vocabulary (LIN-3129 / LIN-3059 S1, decision
 * lin3059-credential-boundary-j1-j4).
 *
 * One vocabulary, shared by the token model and every site that validates,
 * enforces or mints it. Scopes are the base capability on a proxy token; grants
 * are the closed set of extra authorities a credential can carry. `take` gates
 * the runner mounts; `dispatch` gates the four enqueue mounts
 * (`requireGrant('dispatch')`, LIN-2884 T3 / LIN-3136; the periodical mint, LIN-4313).
 *
 * Keep this file a leaf: no imports, no side effects. It is imported by
 * routes/proxy.js, lib/proxy-tokens.js, routes/proxy-tokens-admin.js,
 * routes/dispatch.js and lib/proxy-preamble.js (the A2 five).
 */

export const READ = 'read';
export const READ_WRITE = 'readWrite';

// The only two token scopes. Frozen so no site can widen the vocabulary in
// place and quietly create a second dialect.
export const SCOPES = Object.freeze([READ, READ_WRITE]);

// J1/J2(a): the closed grant set. `take` gates runner poll/take/feedback;
// `dispatch` gates enqueue (POST /dispatch, /recommend-and-dispatch,
// /autopilot/kickoff).
export const GRANTS = Object.freeze(['take', 'dispatch']);

// The runner credential carries the whole set (J2(a)).
export const RUNNER_GRANTS = Object.freeze(['take', 'dispatch']);

/**
 * Whether a grant is present in a grants value. Fails closed on anything that
 * is not an array (null/undefined/string/object), so an ownerless document or a
 * malformed field can never be read as holding authority.
 *
 * @param {unknown} grants
 * @param {string} name
 * @returns {boolean}
 */
export function hasGrant(grants, name) {
  return Array.isArray(grants) && grants.includes(name);
}

// LIN-3132 (LIN-3059 S1b): the closed lifetime-profile table. Declaring a grant
// changes authority, never lifetime — so a grant-bearing mint picks one of these
// named profiles and the exchange derives the working TTL from the profile
// STAMPED on the bootstrap, never from a caller/route `ttl`.
//
//   runner — J3(b): 1h bootstrap, 24h working (unchanged).
//   worker — LIN-376's native agent lifetimes: 48h bootstrap (must outlive the
//            24h dispatch queue), 48h working.
//   standing — LIN-4589: a runner left running on a machine (Simple Dispatcher).
//            48h to paste the bootstrap into its config, then a 90-day working
//            key: the hand key's and the queue token's lifetime
//            (`DEFAULT_TOKEN_TTL_SECONDS` in lib/proxy-tokens.js, which a test
//            pins equal; this file stays a leaf, so the value is written here).
export const LIFETIME_PROFILES = Object.freeze({
  runner: Object.freeze({ bootstrapTtlSeconds: 3600, workingTtlSeconds: 86400 }),
  worker: Object.freeze({ bootstrapTtlSeconds: 172800, workingTtlSeconds: 172800 }),
  standing: Object.freeze({ bootstrapTtlSeconds: 172800, workingTtlSeconds: 90 * 24 * 60 * 60 })
});

// LIN-4589: the server-fixed label of Simple Dispatcher's runner key (the
// `simple-dispatcher` copy purpose, routes/proxy-tokens-admin.js). Settings,
// Taking work and the runner poll's other-consumer stamp tell SD's key from the
// Claude Code runner kit's by this label AND the `take` grant: a grant-bearing
// key's label is never client-set, a hand key's is free text and has no grant.
export const SIMPLE_DISPATCHER_KEY_LABEL = 'simple-dispatcher';

/**
 * Whether a proxy key row is Simple Dispatcher's runner key (LIN-4589): it
 * carries `take` and the server-fixed label. Both, so a hand key a person names
 * `simple-dispatcher` (no grant) never reads as one.
 *
 * @param {unknown} row - a proxy token row (`grants`, `label`)
 * @returns {boolean}
 */
export function isSimpleDispatcherKey(row) {
  return Boolean(row) && hasGrant(row.grants, 'take') && row.label === SIMPLE_DISPATCHER_KEY_LABEL;
}

// J3(b): the runner profile's values, kept as named exports for the existing
// readers. Derived from the table so the two can never drift apart.
export const RUNNER_BOOTSTRAP_TTL_SECONDS = LIFETIME_PROFILES.runner.bootstrapTtlSeconds;
export const RUNNER_WORKING_TTL_SECONDS = LIFETIME_PROFILES.runner.workingTtlSeconds;

/**
 * Resolve a lifetime-profile NAME to a known profile name, failing safe to the
 * tighter `runner` profile. An own-property check (not truthiness or a property
 * read) means a missing, non-string, or unknown name — including inherited keys
 * like `constructor`/`__proto__` — can never widen a lifetime.
 *
 * @param {unknown} name
 * @returns {'runner'|'worker'|'standing'}
 */
export function resolveLifetimeProfile(name) {
  return (typeof name === 'string' && Object.prototype.hasOwnProperty.call(LIFETIME_PROFILES, name))
    ? name
    : 'runner';
}
