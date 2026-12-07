// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4781 (piece A of LIN-4609) — the Library serves only papers that ship.
 *
 * Two temporary trees, each a repo root holding `docs/`:
 *
 * - a workshop tree: `scripts/export/in.lock` lists `cleared.md`, one of its figures and one listed essay, and omits
 *   `held.md`, its figure, its Baby program and the other listed essay. A held document is in no catalog reader
 *   (search, sitemap, backlinks, Start here, docsPresence), and a stranger who asks for it by its address (the page,
 *   the verbatim `.md`, the figure) gets a 404, while the cleared one serves.
 * - the same tree with no lock (the public tree): every document present is shown.
 *
 * The real tree against the real lock is in tests/unit/workshop/library-clearance.test.js.
 *
 * Hermetic: temporary directories and a loopback test server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/library-clearance.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { docsPresence, loadLibrary } from '../../lib/library.js';
import { createLibraryRouter, sitemapEntries } from '../../routes/library.js';

const FIXTURE_PROGRAM = fileURLToPath(new URL('../fixtures/library-docs/papers/harbour/figures/fixture/program.json', import.meta.url));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n';

/** Writes a file under `root`, making its folders. */
function put(root, rel, text) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/**
 * A repo root with a cleared paper, a held paper (with its own figure and Baby program) and two listed essays
 * (`docs/the-folded-loop.md` cleared, `docs/ladder.md` held). With `lock`, the lock clears only the cleared ones.
 */
function makeTree({ lock }) {
  const root = mkdtempSync(join(tmpdir(), 'library-clearance-'));
  put(root, 'docs/papers/harbour/cleared.md', [
    '---', 'title: The cleared paper', 'date: 2026-05-01', 'kind: paper', '---', '',
    '# The cleared paper', '',
    'A cleared paper long enough to have a summary of its own, with a marmalade word to find it by in search.', '',
    '![A cleared chart](figures/cleared/chart.svg)', '',
    '```baby', 'held/program.json', 'A caption for a program that is held.', '```', '',
  ].join('\n'));
  put(root, 'docs/papers/harbour/held.md', [
    '---', 'title: The held paper', 'date: 2026-06-01', 'kind: essay', '---', '',
    '# The held paper', '',
    'A held paper long enough to have a summary of its own, with a quince word to find it by, citing [the cleared paper](cleared.md).', '',
    '![A held chart](figures/held/chart.svg)', '',
  ].join('\n'));
  put(root, 'docs/papers/harbour/figures/cleared/chart.svg', SVG);
  put(root, 'docs/papers/harbour/figures/held/chart.svg', SVG);
  mkdirSync(join(root, 'docs/papers/harbour/figures/held'), { recursive: true });
  cpSync(FIXTURE_PROGRAM, join(root, 'docs/papers/harbour/figures/held/program.json'));
  put(root, 'docs/the-folded-loop.md', '# The cleared essay\n\nA listed essay that ships, with enough words to be its own summary here.\n');
  put(root, 'docs/ladder.md', '# The held essay\n\nA listed essay that is held, with enough words to be its own summary here.\n');
  if (lock) {
    put(root, 'scripts/export/in.lock', [
      '# Every path the export ships, one per line (LIN-4752).',
      'docs/papers/harbour/cleared.md',
      'docs/papers/harbour/figures/cleared/chart.svg',
      'docs/the-folded-loop.md',
      'lib/library.js',
      '',
    ].join('\n'));
  }
  return root;
}

/** A loopback server over the Library router for `docsRoot`. */
async function serve(docsRoot) {
  const app = express();
  app.use(createLibraryRouter({ docsRoot }));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: path => fetch(`${base}${path}`, { redirect: 'manual' }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

describe('workshop tree: the lock decides what the Library serves', () => {
  let root;
  let docsRoot;
  let catalog;
  let http;

  before(async () => {
    root = makeTree({ lock: true });
    docsRoot = join(root, 'docs');
    catalog = loadLibrary(docsRoot);
    http = await serve(docsRoot);
  });
  after(async () => {
    await http.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('the catalog holds the cleared paper and essay, and not the held ones', () => {
    assert.deepEqual(catalog.docs.map(d => d.slug).sort(), ['cleared', 'doc/the-folded-loop']);
    assert.equal(catalog.docForSlug('held'), null);
    assert.equal(catalog.docForSlug('doc/ladder'), null);
    assert.deepEqual(catalog.essays, [], 'the held essay is on no shelf');
  });

  test('search does not find the held paper, and finds the cleared one', () => {
    assert.deepEqual(catalog.search('quince').results, []);
    assert.deepEqual(catalog.search('marmalade').results.map(r => r.doc.slug), ['cleared']);
  });

  test('the sitemap names the cleared documents and neither held one', () => {
    const paths = sitemapEntries(catalog).map(e => e.path);
    assert.ok(paths.includes('/library/cleared'));
    assert.ok(paths.includes('/library/doc/the-folded-loop'));
    assert.ok(!paths.includes('/library/held'));
    assert.ok(!paths.includes('/library/doc/ladder'));
  });

  test('a held paper\'s link to a cleared one makes no backlink', () => {
    assert.deepEqual(catalog.backlinksFor('cleared'), []);
  });

  test('Start here lists the cleared essay and not the held one', () => {
    const slugs = catalog.startHere.map(i => i.slug).filter(Boolean);
    assert.ok(slugs.includes('doc/the-folded-loop'));
    assert.ok(!slugs.includes('doc/ladder'));
  });

  test('only a cleared figure serves, and a held Baby program is not drawn into a cleared page', () => {
    assert.ok(catalog.figureFor('cleared/chart.svg'));
    assert.equal(catalog.figureFor('held/chart.svg'), null);
    const cleared = catalog.docForSlug('cleared');
    assert.equal(cleared.usesBaby, false, 'the held program stays a plain code block');
    assert.doesNotMatch(cleared.html, /library-baby/);
  });

  test('a stranger asking for the held paper by its address gets a 404 for the page, the .md and the figure', async () => {
    for (const path of ['/library/held', '/library/held.md', '/library/doc/ladder', '/library/doc/ladder.md', '/library/figures/held/chart.svg']) {
      const res = await http.get(path);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(await res.text(), /quince|The held/, `${path} leaks nothing of the held document`);
    }
  });

  test('the cleared paper, its .md, the cleared essay and the cleared figure serve', async () => {
    for (const path of ['/library/cleared', '/library/cleared.md', '/library/doc/the-folded-loop', '/library/figures/cleared/chart.svg']) {
      assert.equal((await http.get(path)).status, 200, path);
    }
  });

  test('the index and its search show nothing of the held paper', async () => {
    // The search box echoes the query back, so the held paper's own words are what must be absent, not the query's.
    for (const path of ['/library', '/library?q=quince', '/library?q=paper']) {
      const html = await (await http.get(path)).text();
      assert.doesNotMatch(html, /held paper|\/library\/held|quince word/i, path);
    }
    assert.match(await (await http.get('/library?q=quince')).text(), /0 results for/);
  });

  test('docsPresence: a shelf paper that is held does not count as a shelved document', () => {
    // The only essay-or-paper here that ships is `cleared.md`; take it away and the Library card has nothing to promise.
    const onlyHeld = makeTree({ lock: true });
    try {
      rmSync(join(onlyHeld, 'docs/papers/harbour/cleared.md'));
      assert.equal(docsPresence(join(onlyHeld, 'docs')).shelvedDocs, false);
      assert.equal(docsPresence(docsRoot).shelvedDocs, true);
    } finally {
      rmSync(onlyHeld, { recursive: true, force: true });
    }
  });

  test('the catalog files no presence entry of its own: the landing reuses the one loadLibrary made', () => {
    // A docs root keeps one presence entry per caller-named gate. Rewrite the lock to clear nothing after the catalog
    // is built: a second, tree-gated read would see the empty lock, so `shelvedDocs` staying true shows the landing's
    // docsPresence(docsRoot) is the entry the catalog's own call filed under the tree's gate, not a fresh scan.
    const fresh = makeTree({ lock: true });
    try {
      const freshDocs = join(fresh, 'docs');
      loadLibrary(freshDocs);
      put(fresh, 'scripts/export/in.lock', '# nothing ships\n');
      assert.equal(docsPresence(freshDocs).shelvedDocs, true);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe('public tree: no lock, so every document present is shown', () => {
  let root;
  let docsRoot;
  let http;

  before(async () => {
    root = makeTree({ lock: false });
    docsRoot = join(root, 'docs');
    http = await serve(docsRoot);
  });
  after(async () => {
    await http.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('the catalog, figures and presence hold every document and figure on disk', () => {
    const catalog = loadLibrary(docsRoot);
    assert.deepEqual(catalog.docs.map(d => d.slug).sort(), ['cleared', 'doc/ladder', 'doc/the-folded-loop', 'held']);
    assert.ok(catalog.figureFor('held/chart.svg'));
    assert.equal(catalog.docForSlug('cleared').usesBaby, true, 'the program is present, so it is drawn');
    assert.equal(docsPresence(docsRoot).shelvedDocs, true);
  });

  test('every document serves', async () => {
    for (const path of ['/library/held', '/library/held.md', '/library/cleared', '/library/doc/ladder', '/library/figures/held/chart.svg']) {
      assert.equal((await http.get(path)).status, 200, path);
    }
  });
});
