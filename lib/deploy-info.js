// SPDX-License-Identifier: AGPL-3.0-or-later
import { PACKAGE_VERSION } from './public-repo.js';

/**
 * Get deploy information from environment variables.
 *
 * Reads platform-neutral `DEPLOY_*` vars first. `commit` falls back to
 * Railway's auto-injected `RAILWAY_GIT_COMMIT_SHA` so the footer works by
 * default on Railway with no dashboard step; `version`/`createdAt` have no
 * Railway analog and stay `null` unless the neutral vars are set. `release` is the version this copy
 * ships as (package.json, LIN-4612): the footer links its source in the public repository.
 * @returns {Object} Deploy info object with version, createdAt, commit, release
 */
export function getDeployInfo() {
  return {
    version: process.env.DEPLOY_VERSION || null,
    createdAt: process.env.DEPLOY_CREATED_AT || null,
    commit: process.env.DEPLOY_COMMIT || process.env.RAILWAY_GIT_COMMIT_SHA || null,
    release: PACKAGE_VERSION
  }
}
