// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The account owns the workspace list; a session's list is rebuilt from it (LIN-4701, D1-D3 and D10 of plan-38a81de8,
 * piece 2 of LIN-4652).
 *
 * Before this, a person's workspaces lived only in the browser's session: an email sign-in on a new device copied the
 * old session's (empty) list and landed on an empty account page. The account already records what it holds, as
 * account-workspace edges (lib/account-workspace-store.js); this module reads them back into a session.
 *
 * ## What "the account's workspace" is
 *
 * A workspace is restored when the person's merge group (`resolveAccountGroup`, lib/account-group.js) holds a LIVE
 * edge for it (no `removedAt`: the person did not remove it, LIN-4700) AND there is a way to open it:
 *   - a Connection, owned by an account in the group, whose `referents` name the workspace's urlKey (Linear, Jira,
 *     GitHub). The restored entry is the connection-backed shape the app already uses (`id, name,
 *     urlKey, provider, bindings[{provider, scope, connectionId}], activeBinding`) and carries no credential: the
 *     hydration middleware (`hydrateSession`, lib/connection-credential.js) resolves the token per request and
 *     authorizes a merged account's Connection by its canonical owner;
 *   - or, for a local workspace, its registry row (the urlKey is its own store partition, so the edge plus the row is
 *     all it takes).
 * Name, urlKey and provider come from the urlKey registry (`getRegistryEntriesByIds`, lib/workspace-store.js). The
 * name (LIN-4772, {@link restoredName}) is the row's `name`, which every bind records (`recordWorkspace`); for a fresh
 * GitHub workspace whose row predates that, the repo its Connection is scoped to; for a GitHub account container
 * (`github:<userId>`) whose row predates that, the owner of its github binding's scope, else the login on the account's
 * own github identity; else the urlKey. A rebuild never sets
 * `name: urlKey` when a better name is known: that showed a GitHub workspace as `gh-…` on every device but the one that
 * connected it.
 *
 * Connections are read for every account in the group, not the canonical one only: a merge leaves the merged
 * account's live Connections under that account's `_id` prefix (`createAccountReferentReader`).
 *
 * A live edge with nothing to open it with (a definitive revocation released the Connection, a workspace from before
 * Connections, a registry gap, a provider Harbour no longer registers (LIN-4696): `isRegisteredProvider`) is a
 * Reconnect line on the account page, never a session entry. So is a workspace on
 * the session's lost list (`lostWorkspaces`, lib/workspace.js): a credential that failed while its Connection stayed,
 * which restoring would only drop again (D2 outcome 3, finding-26730a2e).
 *
 * ## When it runs (D3)
 *
 * At the email sign-in confirm (routes/email-auth.js), after an account merge confirm (routes/account-merge.js), and
 * on a signed-in page navigation (`isPageNavigation`, lib/session-codec.js: a GET accepting HTML, outside `/api/`; LIN-4759)
 * whose session has not been reconciled in the last minute (`reconcileMiddleware`; the stamp is
 * `WORKSPACE_RECONCILE_STAMP`, lib/session-codec.js). Both ways, for the entries it can vouch for:
 *   - it adds each restorable workspace the session lacks (matched by id or urlKey), never one on the lost list;
 *   - (LIN-4772) an entry it already holds, account-rebuildable, whose name is blank or its urlKey (an earlier restore
 *     named it so) takes the restored name when that is better; a real name the session holds is never replaced. And
 *     a held entry with a real name whose registry row has none records it there (`recordWorkspace`, best-effort), so
 *     the device that connected a workspace names it for every other device;
 *   - it drops a session entry the account can rebuild (connection-backed or local: not `countsAgainstCap`) whose
 *     edges in the group are all marked removed, so a removal on the laptop reaches the phone. An entry with no edge
 *     at all is never dropped: some sessions (a legacy sign-in, a test seam) hold a working workspace with none, so
 *     "no edge" is not "removed";
 *   - then (LIN-4758) it binds the viewer to each workspace the session still holds that has NO edge document of any
 *     kind, anyone's, edges marked removed included (`listWorkspacesWithNoEdge`, the store's first-edge rule), through
 *     `bindAccountToWorkspace`: the viewer is its first binder and so its owner, as at sign-in. A workspace that has
 *     edges, none of them the owner (one whose owner erased their account, or a crash-gap one from before LIN-4758),
 *     is never bound or given an owner here: edges alone can't tell those two apart, so an owner is recorded only at
 *     a first bind. Every entry with an id counts (a legacy one too: an edge carries no credential, so binding takes
 *     nothing from the session). Each bind records the registry row beside it (`recordWorkspace`, LIN-3700). A failed
 *     read or bind is logged and skipped. One count line, `healed=N`, when there was any such workspace;
 *   - a session-only legacy entry (its own credential, `countsAgainstCap`) is never touched: the account cannot judge it.
 *   - (LIN-4759) it takes off the lost list an entry whose workspace the group has since removed: a removal stays
 *     removed, and a stale lost entry would stop the restore above from ever bringing that urlKey back. An unreadable
 *     account leaves the list as it is. The Reconnect lines themselves are read fresh by the account page
 *     (`accountPageView`), the one place they are listed (LIN-4771); nothing is written onto the session for them.
 *
 * ## A signed-in account with no workspaces stays signed in (D10)
 *
 * `accountKeepsSessionWithoutWorkspaces`: an account with an email identity keeps its session when its last workspace
 * goes (the remove route, `ensureValidToken`'s and `handleWorkspaceRemoval`'s emptied-list arms in server.js) and
 * lands on `/account`. Without one (local-only, legacy, PAT) each of those behaves exactly as before. Settings ›
 * Sources' ask reads the same answer, so "you are signed out too" stays true (`removingEndsSession`, lib/workspace.js).
 *
 * Store-free: every store and the Connection reader are injected (server.js builds the one production instance), so
 * the connection-access guard's allow-lists stay as they are.
 */
import { resolveAccountGroup } from './account-group.js';
import { upsertWorkspace, removeWorkspace, linkProvider, countsAgainstCap, lostWorkspaces, clearLostWorkspace, normalizeProviderName, realWorkspaceName } from './workspace.js';
import { workspaceReconcileDue, stampWorkspaceReconcile, isPageNavigation, ACCOUNT_EMAIL_FIELD } from './session-codec.js';
import { isRegisteredProvider as registryHasProvider } from './providers/registry.js';
import { recordWorkspace } from './workspace-registry.js';

/** A fresh GitHub workspace's id (`crypto.randomUUID()`, lib/github-install-flow.js and routes/held-connection.js). */
const FRESH_WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A GitHub account container's id (`github:<userId>`); the user id is the scope of the account's github identity. */
const GITHUB_CONTAINER_ID = /^github:(\d+)$/;

/**
 * LIN-4772: the logins the account group already knows for its GitHub user ids: each github identity's `name` (recorded
 * by every GitHub sign-in, LIN-4493), by its scope (the user id). Never throws: a failed read names nothing, so a
 * container keeps what it had.
 * @param {import('./account-store.js').AccountStore} accountStore
 * @param {string[]} accountIds - the merge group
 * @returns {Promise<Map<string, string>>}
 */
async function githubIdentityNames(accountStore, accountIds) {
  const names = new Map();
  if (typeof accountStore?.getAccounts !== 'function') return names;
  try {
    for (const account of await accountStore.getAccounts(accountIds)) {
      for (const identity of account?.identities || []) {
        if (identity?.provider === 'github' && typeof identity.scope === 'string' && typeof identity.name === 'string' && identity.name.trim()) {
          names.set(identity.scope, identity.name);
        }
      }
    }
  } catch (err) {
    console.error('[account-workspace-restore] github identity read failed:', err?.name || 'Error');
  }
  return names;
}

/**
 * LIN-4772: the name a rebuilt entry shows. The registry row's `name` (recorded at every bind); else, for a fresh
 * GitHub workspace only, the repo its Connection is scoped to (`owner/repo` -> `repo`, the rule the fresh arms name it
 * by), which names a workspace connected before rows held a name; else the urlKey. GitHub-only and fresh-only: a Jira
 * binding's scope is a cloud id and a Linear one's the org key (the ID-like string again), and GitHub's account
 * container (`github:<userId>`) is named for the login, not the repo it is scoped to. That container is named by the owner of its
 * github binding's scope; with no binding, by the login on the account's own github identity (`identityNames`, userId ->
 * login, recorded by every GitHub sign-in; the latest installation's, so only a fallback), after the row's name and
 * before the urlKey.
 * @param {{id: string, urlKey: string, provider?: string, name?: string}} row - a `getRegistryEntriesByIds` row
 * @param {Array<{provider: string, scope: string}>} [bindings]
 * @param {Map<string, string>} [identityNames] - the group's github identities' names, by user id (`scope`)
 * @returns {string}
 */
export function restoredName(row, bindings = [], identityNames = new Map()) {
  const named = realWorkspaceName(row?.name, row?.urlKey);
  if (named) return named;
  const container = row?.provider === 'github' ? GITHUB_CONTAINER_ID.exec(row.id || '') : null;
  if (container) {
    // The owner of its github binding's scope (`owner/repo` -> `owner`) is the installation account's login: what a new
    // container is named by (lib/github-install-flow.js). The identity's name is only the fallback, for a container with
    // no binding (a Reconnect line): a sign-in refreshes it with the LATEST installation's login, so after an org install
    // it can be the org's, not this container's.
    const binding = bindings.find(b => normalizeProviderName(b.provider) === 'github' && typeof b.scope === 'string' && b.scope.includes('/'));
    const owner = binding ? realWorkspaceName(binding.scope.split('/')[0], row.urlKey) : null;
    if (owner) return owner;
    const login = realWorkspaceName(identityNames.get(container[1]), row.urlKey);
    if (login) return login;
  }
  if (row?.provider === 'github' && FRESH_WORKSPACE_ID.test(row.id || '')) {
    const binding = bindings.find(b => normalizeProviderName(b.provider) === 'github' && typeof b.scope === 'string');
    const repo = binding ? realWorkspaceName(binding.scope.split('/').pop(), row.urlKey) : null;
    if (repo) return repo;
  }
  return row?.urlKey;
}

/** LIN-4772: the entry's own name when it says more than its urlKey, else null (a blank name or the key is none). */
function realName(entry) {
  return entry?.urlKey ? realWorkspaceName(entry.name, entry.urlKey) : null;
}

/**
 * D10, the rule: an account with an email identity stays signed in with no workspaces. The one spelling of it, for a
 * caller that already holds the account's emails (Settings' remove ask, lib/render-settings.js).
 * @param {string[]|null|undefined} emails - the account's email identities (`listEmailIdentities`)
 * @returns {boolean}
 */
export function emailsKeepSession(emails) {
  return Array.isArray(emails) && emails.length > 0;
}

/**
 * D10: does this account stay signed in with no workspaces? {@link emailsKeepSession} over its email identities (read
 * across its merge chain, `listEmailIdentities`). Never throws: a failed read answers false, today's behaviour (the
 * session ends).
 * @param {import('./account-store.js').AccountStore} accountStore
 * @param {string|null|undefined} accountId
 * @returns {Promise<boolean>}
 */
export async function accountKeepsSessionWithoutWorkspaces(accountStore, accountId) {
  if (!accountId || typeof accountStore?.listEmailIdentities !== 'function') return false;
  try {
    return emailsKeepSession(await accountStore.listEmailIdentities(accountId));
  } catch (err) {
    console.error('[account-workspace-restore] email identity read failed:', err?.name || 'Error');
    return false;
  }
}

/**
 * The account page's view of the session's workspaces: where you are, and the Reconnect lines (live edges with
 * nothing to open them with, and the session's lost list), none of which the session already holds. Pure: `read` is
 * `readAccountWorkspaces`'s answer, or `{ ok: false }` when there is none (then only the lost list is shown). The one
 * home of the view: `accountPageView` and routes/email-auth.js (a router built with no restore) both use it.
 *
 * LIN-4772: a line is named by its real name: the lost entry's own (one that is only its urlKey counts as none), else
 * the registry row's (`read.names`); with neither, `name` is null and the page shows the urlKey, or with no row the
 * workspaceId (the known limit: nothing in the store names it).
 * @param {Object} session
 * @param {{ok: boolean, reconnect?: Object[], removedIds?: Set<string>, names?: Map<string, string>}} read
 * @returns {{workspaces: Object[], activeWorkspaceId: string|null, reconnect: Array<{workspaceId: string|null, urlKey: string|null, provider: string|null, name: string|null}>}}
 */
export function accountPageViewOf(session, read = { ok: false }) {
  const workspaces = (Array.isArray(session?.workspaces) ? session.workspaces : []).filter(w => w?.urlKey);
  const reconnect = [];
  const add = (line) => {
    if (holds(workspaces, { id: line.workspaceId, urlKey: line.urlKey })) return;
    if (reconnect.some(r => (line.workspaceId && r.workspaceId === line.workspaceId) || (line.urlKey && r.urlKey === line.urlKey))) return;
    reconnect.push(line);
  };
  for (const entry of lostWorkspaces(session)) {
    // Removed since (here by Dismiss, or on another device): not the person's to reconnect any more.
    if (read?.ok && entry.id && read.removedIds.has(entry.id)) continue;
    const name = realName(entry) || (read?.ok && entry.id ? read.names?.get(entry.id) : null) || null;
    add({ workspaceId: entry.id || null, urlKey: entry.urlKey, provider: entry.provider || null, name });
  }
  if (read?.ok) {
    for (const line of read.reconnect) add({ ...line, name: line.name || null });
    // A restorable workspace the session does not hold is on the lost list (shown above) or will be added by the
    // next reconcile; it is not a Reconnect line.
  }
  const active = workspaces.find(w => w.id === session?.activeWorkspaceId) || workspaces[0] || null;
  return { workspaces, activeWorkspaceId: active?.id || null, reconnect };
}

/** A restored local workspace: the same shape the local create route builds (token === partition, never expiring). */
function localEntry(row, addedAt) {
  const { id, urlKey } = row;
  const name = restoredName(row);
  const workspace = { id, name, urlKey, addedAt };
  linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
  return workspace;
}

/** A restored connection-backed workspace: bindings only, the active one marked; no credential anywhere. */
function connectionEntry(row, bindings, addedAt) {
  const { id, urlKey, provider } = row;
  const active = bindings.find(b => normalizeProviderName(b.provider) === normalizeProviderName(provider)) || bindings[0];
  return {
    id,
    name: restoredName(row, bindings),
    urlKey,
    provider: active.provider,
    bindings: bindings.map(b => ({ provider: b.provider, scope: b.scope, connectionId: b.connectionId })),
    activeBinding: { provider: active.provider, scope: active.scope },
    addedAt,
  };
}

/** Is this workspace (by id or urlKey) already in the list? */
function holds(list, { id, urlKey }) {
  return list.some(w => w && ((id && w.id === id) || (urlKey && w.urlKey === urlKey)));
}

/**
 * @param {Object} deps
 * @param {import('./account-store.js').AccountStore} deps.accountStore
 * @param {import('./account-workspace-store.js').AccountWorkspaceStore} deps.accountWorkspaceStore
 * @param {import('./workspace-store.js').WorkspaceStore} deps.workspaceStore - the urlKey registry
 * @param {Function} deps.readAccountReferents - `createAccountReferentReader(...)` (lib/connection-credential.js)
 * @param {() => number} [deps.now]
 * @param {{error: Function, info?: Function}} [deps.logger]
 */
export function createWorkspaceRestore({ accountStore, accountWorkspaceStore, workspaceStore, readAccountReferents, now = Date.now, logger = console, isRegisteredProvider = registryHasProvider } = {}) {
  /**
   * What the account holds, read across its merge group. Never throws: `{ok: false}` when a store read failed, and
   * then the caller changes nothing (an unreadable store is not "holds nothing").
   *
   * `names` (LIN-4772): each live workspace's restored name when it is better than its urlKey; `unnamed`: the
   * registry rows that hold no name, by workspace id (reconcile heals them from a named session entry).
   * @param {string} accountId - as written in the session
   * @returns {Promise<{ok: true, restorable: Object[], reconnect: Array<{workspaceId: string, urlKey: string|null, provider: string|null, name?: string|null}>, liveIds: Set<string>, removedIds: Set<string>, names: Map<string, string>, unnamed: Map<string, Object>}|{ok: false}>}
   */
  async function readAccountWorkspaces(accountId) {
    if (!accountId || !accountWorkspaceStore || !workspaceStore || typeof readAccountReferents !== 'function') return { ok: false };
    try {
      const accountIds = await resolveAccountGroup(accountStore, accountId);
      const edges = await accountWorkspaceStore.listEdgesForAccounts(accountIds);
      const liveIds = new Set();
      const markedIds = new Set();
      for (const edge of edges) (edge.removedAt ? markedIds : liveIds).add(edge.workspaceId);
      // A workspace is removed only when every edge the group holds for it is marked: a re-add by any account in the
      // group (bindAccountToWorkspace clears that account's mark) makes it live again.
      const removedIds = new Set([...markedIds].filter(id => !liveIds.has(id)));

      const registry = await workspaceStore.getRegistryEntriesByIds([...liveIds]);
      const connections = await readAccountReferents({ accountIds, ownerAccountId: accountId });
      const bindingsByUrlKey = new Map();
      for (const connection of connections) {
        for (const referent of connection.referents) {
          // LIN-4696: a referent naming a provider Harbour no longer registers opens nothing.
          if (!isRegisteredProvider(referent.provider)) continue;
          const list = bindingsByUrlKey.get(referent.urlKey) || [];
          if (!list.some(b => b.provider === referent.provider && b.scope === referent.scope)) {
            list.push({ provider: referent.provider, scope: referent.scope, connectionId: connection.connectionId });
          }
          bindingsByUrlKey.set(referent.urlKey, list);
        }
      }

      const identityNames = await githubIdentityNames(accountStore, accountIds);
      const addedAt = now();
      const restorable = [];
      const reconnect = [];
      const names = new Map();
      const unnamed = new Map();
      for (const workspaceId of liveIds) {
        const row = registry.get(workspaceId);
        if (!row) {
          reconnect.push({ workspaceId, urlKey: null, provider: null, name: null });
          continue;
        }
        if (!row.name) unnamed.set(workspaceId, row);
        const name = restoredName(row, bindingsByUrlKey.get(row.urlKey), identityNames);
        if (name !== row.urlKey) names.set(workspaceId, name);
        if (row.provider === 'local') {
          restorable.push(localEntry(row, addedAt));
          continue;
        }
        // LIN-4696: a row naming a provider Harbour no longer registers (a removed provider's leftover) never opens:
        // a Reconnect line the person can Dismiss, never a session entry. A row with no provider is legacy Linear.
        if (row.provider && !isRegisteredProvider(row.provider)) {
          reconnect.push({ workspaceId, urlKey: row.urlKey, provider: row.provider, name: names.get(workspaceId) || null });
          continue;
        }
        const bindings = bindingsByUrlKey.get(row.urlKey);
        if (bindings?.length) restorable.push(connectionEntry(row, bindings, addedAt));
        else reconnect.push({ workspaceId, urlKey: row.urlKey, provider: row.provider, name: names.get(workspaceId) || null });
      }
      return { ok: true, restorable, reconnect, liveIds, removedIds, names, unnamed };
    } catch (err) {
      logger.error(`[account-workspace-restore] could not read the account's workspaces: ${err?.name || 'Error'}`);
      return { ok: false };
    }
  }

  /**
   * Refresh the band's email from the account. The session keeps the address it signed in with (the email confirm
   * writes it) while the account still has it; otherwise the account's first email identity; none, it is cleared.
   * Never throws.
   */
  async function refreshAccountEmail(session) {
    try {
      const emails = typeof accountStore?.listEmailIdentities === 'function'
        ? await accountStore.listEmailIdentities(session.accountId)
        : [];
      if (emails.includes(session[ACCOUNT_EMAIL_FIELD])) return;
      if (emails.length) session[ACCOUNT_EMAIL_FIELD] = emails[0];
      else delete session[ACCOUNT_EMAIL_FIELD];
    } catch {
      /* the band keeps what it had */
    }
  }

  /**
   * Reconcile the session's workspace list with its account (see the file header), and stamp it.
   * @param {Object} session - req.session
   * @returns {Promise<{ok: boolean, added: string[], dropped: string[], healed?: string[], read?: Object}>} the urlKeys added and dropped, and the workspace ids bound (LIN-4758)
   */
  async function reconcile(session) {
    const result = { ok: false, added: [], dropped: [] };
    if (!session?.accountId) return result;
    const held = Array.isArray(session.workspaces) ? session.workspaces : [];
    // A personal-token session is a single-operator dev mode (lib/pat-session.js), not an account's list.
    if (held.length > 0 && held.every(w => w?.isPAT)) return result;
    stampWorkspaceReconcile(session, now());
    await refreshAccountEmail(session);

    const read = await readAccountWorkspaces(session.accountId);
    if (!read.ok) return result;

    for (const workspace of [...held]) {
      if (!workspace || countsAgainstCap(workspace)) continue;
      if (!read.removedIds.has(workspace.id)) continue;
      // Removed on another device (the edge mark, LIN-4700): its credential was already released there.
      removeWorkspace(session, workspace.id, 'removed');
      result.dropped.push(workspace.urlKey);
    }

    const healed = await bindEdgelessWorkspaces(session, read);

    // LIN-4759: a lost entry whose workspace the account has since removed (Dismissed here or on another device) is no
    // longer the person's to reconnect, so it leaves the list (the account page already skips it, accountPageViewOf).
    // Restore depends on this too: the loop below skips a urlKey on the lost list, so a stale entry would keep that
    // workspace from ever being restored if its edge comes back live. A removal stays removed.
    for (const entry of lostWorkspaces(session)) {
      if (entry.id && read.removedIds.has(entry.id)) clearLostWorkspace(session, entry.urlKey);
    }

    await renameHeldEntries(session, read);

    const lost = new Set(lostWorkspaces(session).map(entry => entry.urlKey));
    for (const entry of read.restorable) {
      if (lost.has(entry.urlKey)) continue;
      if (holds(session.workspaces || [], entry)) continue;
      // A restored entry never counts against the cap (countsAgainstCap), so this cannot throw the limit.
      upsertWorkspace(session, entry);
      result.added.push(entry.urlKey);
    }
    if (!session.activeWorkspaceId && session.workspaces?.length) session.activeWorkspaceId = session.workspaces[0].id;
    return { ok: true, added: result.added, dropped: result.dropped, healed, read };
  }

  /**
   * LIN-4772 (see the file header): names travel both ways between the session and the registry.
   *   - A held, account-rebuildable entry (not `countsAgainstCap`) whose name is none (blank, or its urlKey: an earlier
   *     restore named it so) takes the restored name when there is a better one. A real name is never replaced: the
   *     session may know better than the registry.
   *   - A held entry with a real name whose registry row (same id, same urlKey) has none writes it there
   *     (`recordWorkspace`: best-effort, never throws, gets id, urlKey, provider and name only). The row's own urlKey
   *     and provider are passed, so a heal only ever adds the name. Runs within the reconcile's once-a-minute stamp, and
   *     only until the row is named.
   * Never throws.
   */
  async function renameHeldEntries(session, read) {
    for (const workspace of session.workspaces || []) {
      if (!workspace?.id) continue;
      const own = realName(workspace);
      if (!own) {
        const better = read.names.get(workspace.id);
        if (better && !countsAgainstCap(workspace)) workspace.name = better;
        continue;
      }
      const row = read.unnamed.get(workspace.id);
      if (!row || row.urlKey !== workspace.urlKey) continue;
      await recordWorkspace(workspaceStore, { id: row.id, urlKey: row.urlKey, provider: row.provider, name: own }, { logger: { log: (line) => logger.info?.(line) } });
    }
  }

  /**
   * LIN-4758 (see the file header): bind the viewer to each workspace the session holds that has no edge of any kind.
   * Runs after the removed entries are dropped. The group's edges are already read (`read.liveIds`, `read.removedIds`),
   * so only an entry the group holds no edge for is asked about, in one query for all of them
   * (`listWorkspacesWithNoEdge`); in the common case there is none and nothing is queried. Never throws.
   * @returns {Promise<string[]>} the workspace ids bound
   */
  async function bindEdgelessWorkspaces(session, read) {
    const groupHolds = new Set([...read.liveIds, ...read.removedIds]);
    const entries = new Map();
    for (const w of session.workspaces || []) {
      if (w?.id && !w.isPAT && !groupHolds.has(w.id) && !entries.has(w.id)) entries.set(w.id, w);
    }
    if (!entries.size) return [];
    const healed = [];
    let edgeless = [];
    try {
      edgeless = await accountWorkspaceStore.listWorkspacesWithNoEdge([...entries.keys()]);
      for (const workspaceId of edgeless) {
        try {
          await accountWorkspaceStore.bindAccountToWorkspace(session.accountId, workspaceId);
          healed.push(workspaceId);
          // LIN-3700: every bind records the workspace's registry row beside it (best-effort, never throws, gets only
          // id, urlKey, provider and name, LIN-4772), so the next device's restore can open and name it rather than show
          // a Reconnect line.
          await recordWorkspace(workspaceStore, entries.get(workspaceId));
        } catch (err) {
          logger.error(`[account-workspace-restore] bind of an edgeless session workspace failed: ${err?.name || 'Error'}`);
        }
      }
    } catch (err) {
      logger.error(`[account-workspace-restore] could not read which session workspaces have no edge: ${err?.name || 'Error'}`);
    }
    // Only when an edgeless workspace was found: a due reconcile with none (or a failed read) logs nothing.
    if (edgeless.length) logger.info?.(`[account-workspace-restore] healed=${healed.length}`);
    return healed;
  }

  /**
   * The throttled page-navigation reconcile (D3): a signed-in GET that asks for HTML, at most once a minute per
   * session. Mounted in server.js after the session middleware and BEFORE the hydration middleware, so a restored
   * connection-backed entry is hydrated on the same request. Never blocks or fails the request.
   * @returns {(req, res, next) => Promise<void>}
   */
  function reconcileMiddleware() {
    return async function reconcileWorkspaces(req, _res, next) {
      try {
        // LIN-4759: the one page-navigation test, shared with opening a workspace (server.js `workspaceFromUrl`). It
        // added one rule to what this checked before (a GET accepting HTML): a path under `/api/` never counts. So an
        // `/api/` GET that sends an HTML Accept no longer reconciles. Those are a page's polls and fetches, never a person
        // arriving on a page; the next real page view (within the minute's stamp) reconciles as before.
        if (isPageNavigation(req)
          && req.session?.accountId
          && workspaceReconcileDue(req.session, now())) {
          await reconcile(req.session);
        }
      } catch (err) {
        logger.error(`[account-workspace-restore] reconcile failed: ${err?.name || 'Error'}`);
      }
      return next();
    };
  }

  /**
   * The account page's view of the session ({@link accountPageViewOf}) over a fresh read of its account.
   * @param {Object} session
   * @returns {Promise<{workspaces: Object[], activeWorkspaceId: string|null, reconnect: Object[]}>}
   */
  async function accountPageView(session) {
    const read = session?.accountId ? await readAccountWorkspaces(session.accountId) : { ok: false };
    return accountPageViewOf(session, read);
  }

  return {
    readAccountWorkspaces,
    reconcile,
    reconcileMiddleware,
    accountPageView,
  };
}
