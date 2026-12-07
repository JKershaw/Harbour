// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4612: every public pointer to Harbour's source names the public repository, and nothing public points into the
 * private workshop.
 *
 * 1. The shipped-files guard: no file the release ships names the workshop's slug (the detectors excepted).
 * 2. The served-pages guard: no link on a public page (or a signed-in page's chrome) leads into the workshop, and the
 *    footer's Source link, the Terms contact link and the Library's links start at the public repository.
 * 3. The footer: a deploy's stamp links the source of the release it ships, never a workshop commit.
 * 4. One home: `lib/public-repo.js` is the only place under `lib/` that spells the public address, and the files
 *    that cannot import it (`package.json`, `content/landing.md`) agree with it.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/public-repo.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, shippedSourceFiles } from './helpers/shipped-sources.js';
import { LOCK_REL, parseLockPaths, readShippedPaths } from '../../lib/shipped-paths.js';
import { WORKSHOP_SLUG } from '../../lib/paper-citations.js';
import {
  PUBLIC_REPO_SLUG, PUBLIC_REPO_URL, PUBLIC_REPO_LABEL, PUBLIC_ISSUES_URL, PACKAGE_VERSION,
  publicBlobUrl, publicTreeUrl, releaseSourceUrl,
} from '../../lib/public-repo.js';
import { renderFrameFooter, renderPublicFrame } from '../../lib/components/frame.js';
import { renderDeployInfo } from '../../lib/components/footer.js';
import { getDeployInfo } from '../../lib/deploy-info.js';
import { renderLandingPage } from '../../lib/render-landing.js';
import { renderPrivacyPolicy, renderTermsOfService } from '../../lib/render-legal.js';
import { renderDispatchPage } from '../../lib/render-dispatch.js';
import { renderRunnerSetupPage, RUNNER_SETUP_STATES } from '../../lib/render-runner-setup.js';
import { loadLibrary, DEFAULT_DOCS_ROOT, GITHUB_BASE, GITHUB_TREE_BASE } from '../../lib/library.js';
import { renderLibraryDoc, renderLibraryIndex } from '../../lib/render-library.js';
import { createGettingStartedRouter } from '../../routes/getting-started.js';

/** The workshop's slug (its one spelling is the detector's), in any case, or with its slash regex-escaped as a test asserting a URL would write it. */
const PRIVATE_SLUG_RE = new RegExp(WORKSHOP_SLUG.replace('/', '\\\\?/'), 'i');

/**
 * Shipped files that must keep naming the workshop: detecting it is their job (LIN-4609's transform turns a link into
 * the workshop into plain text at export and in the Library, and these are that transform and its tests).
 */
const DETECTORS = Object.freeze([
  'lib/paper-citations.js',
  'tests/unit/paper-citations.test.js',
  'tests/unit/library-citations.test.js',
  // LIN-4742: no doc may tell an agent to read the private workshop's API anonymously (GitHub answers 404).
  'tests/unit/docs-ci-status-signed-in.test.js',
]);

/** Papers are rewritten by the export (LIN-4609's transform), so their source keeps the workshop's evidence links. */
const TRANSFORMED_AT_EXPORT = 'docs/papers/';

/** Does a path ship? The Library's own answer (lib/shipped-paths.js): the lock in the workshop, presence in public. */
const SHIPPED = readShippedPaths(REPO);

/** What ships, as a list: the lock's paths in the workshop; in the public tree (no lock) its tracked files. */
function shippedPaths() {
  if (SHIPPED.mode === 'workshop') return [...parseLockPaths(readFileSync(join(REPO, LOCK_REL), 'utf8'))];
  return execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean);
}

/** Every `<a>` in a page: its href and its visible text. */
function anchors(html) {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
    href: (attrs.match(/\bhref="([^"]*)"/) || [])[1] || '',
    text: inner.replace(/<[^>]*>/g, ''),
  }));
}

/** The anchors in a page that lead into, or name, the workshop. */
function privateLinks(html) {
  return anchors(html).filter(a => PRIVATE_SLUG_RE.test(a.href) || PRIVATE_SLUG_RE.test(a.text));
}

/** GET a path from a router mounted on a throwaway app, as a signed-out visitor would. */
async function getFrom(router, path) {
  const { default: express } = await import('express');
  const app = express();
  app.use(router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return await res.text();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const DEPLOY = { version: 'v9', commit: 'abcdef1234567890', createdAt: '2026-12-07T10:00:00Z', release: '0.2.1' };

describe('the public repository has one home (LIN-4612)', () => {
  test('the module builds every address from the one slug', () => {
    assert.equal(PUBLIC_REPO_SLUG, 'JKershaw/Harbour');
    assert.equal(PUBLIC_REPO_URL, 'https://github.com/JKershaw/Harbour');
    assert.equal(PUBLIC_REPO_LABEL, 'github.com/JKershaw/Harbour');
    assert.equal(PUBLIC_ISSUES_URL, 'https://github.com/JKershaw/Harbour/issues');
    assert.equal(publicBlobUrl('docs/x.md'), 'https://github.com/JKershaw/Harbour/blob/main/docs/x.md');
    assert.equal(publicTreeUrl('docs/'), 'https://github.com/JKershaw/Harbour/tree/main/docs/');
    assert.equal(releaseSourceUrl('0.2.1'), 'https://github.com/JKershaw/Harbour/tree/v0.2.1');
  });

  test('package.json names the same repository and version', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    assert.equal(pkg.repository.url, `git+${PUBLIC_REPO_URL}.git`);
    assert.equal(PACKAGE_VERSION, pkg.version);
  });

  test('content/landing.md (markdown, which cannot import; the signed-out previews draw it) links only the module\'s repository', () => {
    const landing = readFileSync(join(REPO, 'content/landing.md'), 'utf8');
    const repoUrls = [...landing.matchAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+[^\s)]*/g)].map(m => m[0]);
    assert.ok(repoUrls.length >= 3, `the self-host prompt, Source and Issues links: ${repoUrls.join(', ')}`);
    for (const url of repoUrls) assert.ok(url.startsWith(PUBLIC_REPO_URL), `${url} starts at ${PUBLIC_REPO_URL}`);
    assert.match(landing, new RegExp(`@linkText: ${PUBLIC_REPO_LABEL.replace(/[.]/g, '\\.')}\\s*$`, 'm'));
  });

  test('no file under lib/ but the module spells the public address', () => {
    const spelled = shippedSourceFiles()
      .filter(f => f.startsWith('lib/') && f !== 'lib/public-repo.js')
      .filter(f => readFileSync(join(REPO, f), 'utf8').includes(`github.com/${PUBLIC_REPO_SLUG}`));
    assert.deepEqual(spelled, [], 'build the address from lib/public-repo.js');
  });
});

describe('no shipped file names the workshop (LIN-4612)', () => {
  test('every path the release ships, bar the detectors and the papers the export rewrites', () => {
    const paths = shippedPaths();
    assert.ok(paths.length > 1000, `the shipped list is read (${paths.length} paths)`);
    for (const detector of DETECTORS) assert.ok(paths.includes(detector), `${detector} still ships, so its exception is not stale`);
    const hits = paths
      .filter(p => !p.startsWith(TRANSFORMED_AT_EXPORT) && !DETECTORS.includes(p))
      .filter(p => existsSync(join(REPO, p)))
      .filter(p => PRIVATE_SLUG_RE.test(readFileSync(join(REPO, p), 'latin1')));
    assert.deepEqual(hits, [], `point these at ${PUBLIC_REPO_SLUG} (lib/public-repo.js), or at nothing`);
  });
});

describe('no served page links into the workshop (LIN-4612)', () => {
  test('the footer: Source is the public repository; the stamp links the release, never a commit', () => {
    const footer = renderFrameFooter(DEPLOY);
    const source = anchors(footer).find(a => a.text === 'Source');
    assert.equal(source.href, PUBLIC_REPO_URL);
    assert.deepEqual(privateLinks(footer), []);
    assert.ok(!footer.includes('/commit/'), 'no commit link: workshop commits do not exist in the public history');
    assert.ok(anchors(footer).every(a => !a.href.includes(DEPLOY.commit.slice(0, 7))), 'no link carries the sha');
    const release = anchors(footer).find(a => a.href === releaseSourceUrl('0.2.1'));
    assert.ok(release, 'the stamp links the source of the release it ships');
    assert.equal(release.text, 'v0.2.1');
    assert.ok(footer.includes(DEPLOY.commit.slice(0, 7)), 'the short sha is still shown, as text');
  });

  test('a deploy ships the package version; a commit-only stamp (Railway) links that release; with nothing, the repository', () => {
    assert.equal(getDeployInfo().release, PACKAGE_VERSION);
    const commitOnly = renderDeployInfo({ commit: 'abc1234def5678', release: PACKAGE_VERSION });
    assert.deepEqual(anchors(commitOnly).map(a => a.href), [releaseSourceUrl(PACKAGE_VERSION)]);
    assert.deepEqual(anchors(renderDeployInfo({ commit: 'abc1234def5678' })), [], 'no release known: the sha as text, no link');
    assert.deepEqual(anchors(renderDeployInfo({})), [{ href: PUBLIC_REPO_URL, text: PUBLIC_REPO_LABEL }]);
    // A copy with no DEPLOY_*/RAILWAY_GIT_COMMIT_SHA env (a local npx Harbour) still knows its release, and links it.
    assert.deepEqual(anchors(renderDeployInfo({ release: PACKAGE_VERSION })).map(a => a.href), [releaseSourceUrl(PACKAGE_VERSION)]);
    const noEnv = renderDeployInfo({ ...getDeployInfo(), version: null, createdAt: null, commit: null });
    assert.deepEqual(anchors(noEnv).map(a => a.href), [releaseSourceUrl(PACKAGE_VERSION)], 'getDeployInfo with no env links its release');
  });

  test('the landing, Privacy and Terms', () => {
    // content/landing.md (the self-host prompt, Source and Issues) feeds the signed-out previews (/swipe, /swim), not
    // this page: its witness is the landing.md test above. The landing links the source from its footer.
    const landing = renderLandingPage({ deployInfo: DEPLOY, agentOrigin: 'https://harbour.example' });
    assert.deepEqual(privateLinks(landing), []);
    assert.ok(anchors(landing).some(a => a.href === PUBLIC_REPO_URL), 'the landing links the source');
    assert.ok(!PRIVATE_SLUG_RE.test(landing), 'nor names the workshop anywhere on the page');
    assert.deepEqual(privateLinks(renderPrivacyPolicy({ deployInfo: DEPLOY })), []);
    const terms = renderTermsOfService({ deployInfo: DEPLOY });
    assert.deepEqual(privateLinks(terms), []);
    assert.ok(anchors(terms).some(a => a.href === PUBLIC_ISSUES_URL && a.text === `${PUBLIC_REPO_LABEL}/issues`), 'the Terms contact link');
  });

  test('getting-started', async () => {
    const html = await getFrom(createGettingStartedRouter(), '/getting-started');
    assert.match(html, /data-testid="getting-started"/);
    assert.deepEqual(privateLinks(html), []);
  });

  test('a signed-out error page in the public frame', () => {
    assert.deepEqual(privateLinks(renderPublicFrame({ title: 'Oops', deployInfo: DEPLOY })), []);
  });

  test('the Dispatch guide and the runner runbook link docs that ship, in the public repository', () => {
    const shipsHere = (url) => SHIPPED.ships(url.slice(publicBlobUrl('').length));
    const dispatch = renderDispatchPage({ urlKey: 'w', deployInfo: DEPLOY });
    assert.deepEqual(privateLinks(dispatch), []);
    const guide = anchors(dispatch).find(a => a.text.includes('Full integration guide'));
    assert.ok(guide.href.startsWith(publicBlobUrl('')), guide.href);
    assert.ok(shipsHere(guide.href), `${guide.href} names a file that ships`);
    let docLinks = 0;
    for (const state of RUNNER_SETUP_STATES) {
      const page = renderRunnerSetupPage({ state, urlKey: 'w' }, { deployInfo: DEPLOY });
      assert.deepEqual(privateLinks(page), [], state);
      for (const a of anchors(page).filter(x => x.href.startsWith(publicBlobUrl('')))) {
        assert.ok(shipsHere(a.href), `${a.href} names a file that ships`);
        docLinks++;
      }
    }
    assert.ok(docLinks > 0, 'the runbook link was seen');
  });

  test('the Library: the index and every page it serves', () => {
    assert.equal(GITHUB_BASE, publicBlobUrl(''));
    assert.equal(GITHUB_TREE_BASE, publicTreeUrl(''));
    const catalog = loadLibrary(DEFAULT_DOCS_ROOT);
    assert.deepEqual(privateLinks(renderLibraryIndex(catalog)), []);
    assert.ok(catalog.docs.length > 0, 'the Library serves documents');
    let viewSource = 0;
    for (const doc of catalog.docs) {
      const html = renderLibraryDoc(doc, catalog);
      assert.deepEqual(privateLinks(html), [], doc.slug);
      const source = anchors(html).find(a => a.text === 'View source on GitHub');
      if (source) { assert.ok(source.href.startsWith(publicTreeUrl('')), source.href); viewSource++; }
    }
    assert.ok(viewSource > 0, 'a page links its source');
  });
});
