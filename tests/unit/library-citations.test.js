// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4782 (piece B of LIN-4609) — the Library serves a paper as its public copy: the citation transform the export
 * stage applies (lib/paper-citations.js), on the page and on the verbatim `.md` route alike.
 *
 * A temporary workshop tree (a repo root with `docs/` and a lock) holds a cleared paper that cites a held paper, a
 * review the workshop keeps, a shipped code file and the private repo. The page and the `.md` say what the release
 * file would say, byte for byte (the same transform under the lock's paths), and the release file itself, served from
 * a public tree, comes back unchanged. A listed essay outside `docs/papers/` is not a paper and is served as written,
 * as the stage leaves it.
 *
 * Hermetic: temporary directories and a loopback test server only.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/library-citations.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { GITHUB_BASE } from '../../lib/library.js';
import { createLibraryRouter } from '../../routes/library.js';
import { HELD_LINE, HELD_MARKER, pathsGate, transformPaper } from '../../lib/paper-citations.js';

const PAPER = 'docs/papers/harbour/cleared.md';
const SOURCE = [
  '---', 'title: The cleared paper', 'date: 2026-05-01', 'kind: paper', 'cites: ["docs/reviews/x.md@abc1234:2"]', '---', '',
  '# The cleared paper', '',
  'A cleared paper long enough to have a summary of its own, citing [the held paper](held.md) and [the review](../../reviews/x.md).', '',
  'The review is `docs/reviews/x.md@abc1234:2` in `docs/reviews/`; the renderer is [`lib/library.js`](../../../lib/library.js) in `lib/`.',
  'The [first commit](https://github.com/JKershaw/LinearViewer/commit/abc1234) and [a DOI](https://doi.org/10.1/x) close it.', '',
].join('\n');
const ESSAY = '# The cleared essay\n\nA listed essay that ships, citing [the review](reviews/x.md) as written, with words enough.\n';

const FILES = {
  [PAPER]: SOURCE,
  'docs/papers/harbour/held.md': '# The held paper\n\nA held paper with words enough to have a summary of its own here.\n',
  'docs/reviews/x.md': '# A review the workshop keeps\n',
  'docs/the-folded-loop.md': ESSAY,
  'lib/library.js': '// the renderer\n',
};
const LOCKED = [PAPER, 'docs/the-folded-loop.md', 'lib/library.js'];

function makeTree(files, lock) {
  const root = mkdtempSync(join(tmpdir(), 'library-citations-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  if (lock) {
    mkdirSync(join(root, 'scripts/export'), { recursive: true });
    writeFileSync(join(root, 'scripts/export/in.lock'), `# Every path the export ships (LIN-4752).\n${lock.join('\n')}\n`);
  }
  return root;
}

async function serve(docsRoot) {
  const app = express();
  app.use(createLibraryRouter({ docsRoot }));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    text: async path => (await fetch(`${base}${path}`, { redirect: 'manual' })).text(),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** The paper as the export stage writes it: what ships is the lock's paths, what the workshop has is every file. */
const RELEASE_FILE = transformPaper(SOURCE, {
  path: PAPER, ships: pathsGate([...LOCKED, 'scripts/export/in.lock']), known: pathsGate([...Object.keys(FILES), 'scripts/export/in.lock']),
});

describe('Library citations: the workshop tree serves the public copy', () => {
  let root;
  let site;
  before(async () => {
    root = makeTree(FILES, LOCKED);
    site = await serve(join(root, 'docs'));
  });
  after(async () => {
    await site.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('the .md route is the release file, byte for byte', async () => {
    const md = await site.text('/library/cleared.md');
    assert.equal(md, RELEASE_FILE);
    assert.ok(md.endsWith(`\n\n${HELD_LINE}\n`));
    assert.match(md, /citing the held paper and the review\./);
    assert.ok(md.includes(`The review is ${HELD_MARKER} in ${HELD_MARKER}; the renderer is [\`lib/library.js\`](../../../lib/library.js) in \`lib/\`.`));
    assert.ok(md.includes('cites: ["(held privately)"]'));
    assert.ok(md.includes('The first commit and [a DOI](https://doi.org/10.1/x) close it.'));
  });

  test('the page links only what ships, and says the evidence is held privately', async () => {
    const html = await site.text('/library/cleared');
    assert.ok(!/href="[^"]*(?:reviews\/x\.md|held\.md|LinearViewer\/commit)/.test(html), 'no live link to held material');
    assert.ok(html.includes(`href="${GITHUB_BASE}lib/library.js"`), 'a shipped file still links');
    assert.ok(html.includes('href="https://doi.org/10.1/x"'));
    assert.ok(html.includes(HELD_MARKER));
    assert.ok(html.includes(`<em>${HELD_LINE.slice(1, -1)}</em>`), 'the held-privately line renders');
  });

  test('the workshop source keeps its citations: the Library rewrites nothing on disk', () => {
    assert.equal(readFileSync(join(root, PAPER), 'utf8'), SOURCE);
  });

  test('a listed essay outside docs/papers/ is served as written, as the stage leaves it', async () => {
    assert.equal(await site.text('/library/doc/the-folded-loop.md'), ESSAY);
  });
});

describe('Library citations: the public tree serves the release file unchanged', () => {
  let root;
  let site;
  before(async () => {
    root = makeTree({ [PAPER]: RELEASE_FILE, 'lib/library.js': '// the renderer\n' }, null);
    site = await serve(join(root, 'docs'));
  });
  after(async () => {
    await site.close();
    rmSync(root, { recursive: true, force: true });
  });

  test('the transform is a fixed point on what the export wrote', async () => {
    assert.equal(await site.text('/library/cleared.md'), RELEASE_FILE);
  });
});
