// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Harbour's public source repository: the one place `lib/` spells its address (LIN-4612).
 *
 * The workshop where work happens goes private (LIN-4606); the public repository receives cleaned releases
 * (LIN-1687). Every public pointer to Harbour's source (the footer's Source link and release stamp, the Terms
 * contact link, the Library's GitHub links, the dispatch guide and runner runbook links) is built here, so the
 * next move edits one line. Markdown and JSON cannot import this; `tests/unit/public-repo.test.js` holds
 * `package.json` `repository.url` and `content/landing.md` to it, and fails on a second spelling under `lib/`.
 *
 * The footer's link is how a running Harbour offers its source under the AGPL (section 13). The public repository
 * starts with fresh history, so a workshop commit has no page there: a deploy links the source of the release it
 * ships (`releaseSourceUrl`), never a commit.
 */

import { readFileSync } from 'node:fs';

/** `owner/name` of the public repository. */
export const PUBLIC_REPO_SLUG = 'JKershaw/Harbour';

/** The branch the public repository's file links read. */
const PUBLIC_BRANCH = 'main';

/** The repository's home page. */
export const PUBLIC_REPO_URL = `https://github.com/${PUBLIC_REPO_SLUG}`;

/** The repository as visible link text, without the scheme. */
export const PUBLIC_REPO_LABEL = `github.com/${PUBLIC_REPO_SLUG}`;

/** Where people open issues. */
export const PUBLIC_ISSUES_URL = `${PUBLIC_REPO_URL}/issues`;

/** A file in the public repository, at its main branch. `path` is repo-relative, with no leading slash. */
export function publicBlobUrl(path = '') {
  return `${PUBLIC_REPO_URL}/blob/${PUBLIC_BRANCH}/${path}`;
}

/** A folder in the public repository, at its main branch. */
export function publicTreeUrl(path = '') {
  return `${PUBLIC_REPO_URL}/tree/${PUBLIC_BRANCH}/${path}`;
}

/** The source of one release: the tree at its `v<version>` tag, which `scripts/export` release pushes. */
export function releaseSourceUrl(version) {
  return `${PUBLIC_REPO_URL}/tree/v${version}`;
}

/**
 * The version this copy of Harbour ships as (`package.json`). Read from this module's location, never the cwd, so
 * the npm package finds it from any folder (LIN-4613).
 */
export const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
