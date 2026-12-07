// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4782 (piece B of LIN-4609): the citation transform a shipped paper goes through, in the export stage and the
 * Library (lib/paper-citations.js). Synthetic papers only: the real ones are workshop material, and their golden
 * before/after samples are in tests/unit/workshop/paper-citations-golden.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/paper-citations.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { HELD_LINE, HELD_MARKER, heldCitations, isPaperPath, isPrivateRepoUrl, pathsGate, transformPaper } from '../../lib/paper-citations.js';

const PAPER = 'docs/papers/harbour/sample.md';

/** The workshop this suite pretends to: what it tracks, and the part that ships. */
const TRACKED = [
  'lib/library.js', 'lib/prompts/stage-intent.js', 'routes/library.js', 'server.js',
  'docs/architecture/source-map.md', 'docs/reviews/x.md', 'docs/reviews/seams-2026-11-05.md', 'docs/plans/survey/log.md',
  'docs/papers/standard.md', 'docs/papers/proposals.md', 'docs/papers/harbour/sample.md', 'docs/papers/harbour/other.md',
  'docs/papers/harbour/held-paper.md', 'docs/papers/harbour/figures/sample/one.svg', 'docs/papers/harbour/figures/sample/held.svg',
  'docs/papers/harbour/sample-evidence/census.json', 'docs/papers/harbour/sample-evidence/notes/read.md',
  'experiments/rebuild-exp1/kit/shape.mjs', 'scripts/survey-scorecard.mjs', 'plans/old.md',
];
const SHIPPED = [
  'lib/library.js', 'lib/prompts/stage-intent.js', 'routes/library.js', 'server.js', 'docs/architecture/source-map.md',
  'docs/papers/proposals.md', 'docs/papers/harbour/sample.md', 'docs/papers/harbour/other.md',
  'docs/papers/harbour/figures/sample/one.svg',
];
const opts = { path: PAPER, ships: pathsGate(SHIPPED), known: pathsGate(TRACKED) };

/** The transform's body, without the held-privately line it appends. */
const body = markdown => transformPaper(markdown, opts).replace(`\n\n${HELD_LINE}\n`, '');

describe('links', () => {
  test('a link to a repo file that does not ship becomes its text', () => {
    assert.equal(body('See [the review](../../reviews/x.md) for more.'), 'See the review for more.');
    assert.equal(body('[a held paper](held-paper.md#findings) says so.'), 'a held paper says so.');
    assert.equal(body('The [survey log](../../plans/survey/log.md?plain=1#L3) counts it.'), 'The survey log counts it.');
  });

  test('a link to a shipped repo file, a DOI, harbour.cat or another public repo is untouched', () => {
    const kept = [
      'Read [the other paper](other.md#method) first.',
      'The [source map](../../architecture/source-map.md) has it.',
      'Cited as [doi:10.1257/mac.20180386](https://doi.org/10.1257/mac.20180386).',
      'See [the Library](https://harbour.cat/library) and [Lighthouse](https://github.com/JKershaw/lighthouse).',
      'A [section](#method) link, and [mail](mailto:someone@example.com).',
      'The figure folder is [here](figures/sample/).',
    ];
    for (const line of kept) assert.equal(body(line), line);
  });

  test('a link into the private repos becomes its text, whatever it points at', () => {
    const md = [
      '[migration](https://github.com/JKershaw/LinearViewer/commit/9426730f),',
      '[the file](https://github.com/JKershaw/LinearViewer/blob/a052a5dd/lib/library.js#L1-L9),',
      '[PR #1765](https://github.com/JKershaw/LinearViewer/pull/1765#issuecomment-1),',
      '[runner](https://github.com/JKershaw/simple-dispatcher/blob/main/hook.js) and',
      '[raw](https://raw.githubusercontent.com/JKershaw/LinearViewer/main/README.md).',
    ].join('\n');
    assert.equal(body(md), 'migration,\nthe file,\nPR #1765,\nrunner and\nraw.');
  });

  test('a bare or angle-bracketed private-repo URL becomes the marker; another URL stays', () => {
    assert.equal(body('CI at https://github.com/JKershaw/LinearViewer/actions/workflows/test.yml?query=x shows it.'), `CI at ${HELD_MARKER} shows it.`);
    assert.equal(body('Log: <https://github.com/JKershaw/LinearViewer/blob/a593d0ea/docs/plans/survey/log.md>.'), `Log: ${HELD_MARKER}.`);
    assert.equal(body('See https://doi.org/10.1002/wcc.782 and <https://arxiv.org/abs/2401.1>.'), 'See https://doi.org/10.1002/wcc.782 and <https://arxiv.org/abs/2401.1>.');
  });

  test('a private-repo URL written without a scheme is held too, in prose and as a link\'s own text (LIN-4782)', () => {
    assert.equal(body('Commit `2bebcc03`, github.com/JKershaw/LinearViewer/commit/2bebcc03.'), `Commit \`2bebcc03\`, ${HELD_MARKER}.`);
    assert.equal(body('PR #2221, [github.com/JKershaw/LinearViewer/pull/2221](https://github.com/JKershaw/LinearViewer/pull/2221).'), `PR #2221, ${HELD_MARKER}.`);
    assert.equal(body('Raw: raw.githubusercontent.com/someone/simple-dispatcher/main/x.md ends.'), `Raw: ${HELD_MARKER} ends.`);
    assert.equal(body('See github.com/JKershaw/lighthouse and github.com/JKershaw/LinearViewerFork.'), 'See github.com/JKershaw/lighthouse and github.com/JKershaw/LinearViewerFork.');
    assert.equal(body('Mirror at mygithub.com/JKershaw/LinearViewer/x stays.'), 'Mirror at mygithub.com/JKershaw/LinearViewer/x stays.');
  });

  test('the scan reports a schemeless private-repo URL, and finds none in the transform\'s output (LIN-4782)', () => {
    const md = 'Commit github.com/JKershaw/LinearViewer/commit/2bebcc03 and PR github.com/JKershaw/LinearViewer/pull/2221.';
    const found = heldCitations(md, opts);
    assert.deepEqual(found.map(f => f.kind), ['url', 'url']);
    assert.deepEqual(heldCitations(transformPaper(md, opts), opts), []);
    assert.equal(transformPaper(transformPaper(md, opts), opts), transformPaper(md, opts));
    // A scheme URL glued after '-' or '.' is still held; a schemeless host glued after '.' or '@' is not a github.com URL.
    assert.equal(body('pre-https://github.com/JKershaw/LinearViewer/pull/1 x'), `pre-${HELD_MARKER} x`);
    assert.equal(body('a.github.com/JKershaw/LinearViewer/x and me@github.com/JKershaw/LinearViewer/x stay.'), 'a.github.com/JKershaw/LinearViewer/x and me@github.com/JKershaw/LinearViewer/x stay.');
  });

  test('a link whose text holds a code span keeps the span when the target ships', () => {
    assert.equal(body('[`lib/library.js`](../../../lib/library.js)'), '[`lib/library.js`](../../../lib/library.js)');
    assert.equal(body('[`docs/reviews/x.md`](../../reviews/x.md), verbatim.'), `${HELD_MARKER}, verbatim.`);
  });

  test('isPrivateRepoUrl names the two private repos only', () => {
    assert.ok(isPrivateRepoUrl('https://github.com/JKershaw/LinearViewer'));
    assert.ok(isPrivateRepoUrl('https://www.github.com/jkershaw/linearviewer/tree/main/docs'));
    assert.ok(isPrivateRepoUrl('https://github.com/someone/simple-dispatcher/pull/3'));
    assert.ok(!isPrivateRepoUrl('https://github.com/JKershaw/lighthouse'));
    assert.ok(!isPrivateRepoUrl('https://github.com/JKershaw/LinearViewerFork'));
    assert.ok(!isPrivateRepoUrl('https://harbour.cat/library'));
  });
});

describe('path tokens', () => {
  test('a backticked path that does not ship becomes the marker; one that ships stays', () => {
    assert.equal(body('The reviewer wrote `docs/reviews/x.md` that day.'), `The reviewer wrote ${HELD_MARKER} that day.`);
    assert.equal(body('The renderer is `lib/library.js`.'), 'The renderer is `lib/library.js`.');
    assert.equal(body('A folder: `docs/reviews/`, and a shipped one: `lib/prompts/`.'), `A folder: ${HELD_MARKER}, and a shipped one: \`lib/prompts/\`.`);
  });

  test('path@sha follows its path: held when the path does not ship, kept when it does', () => {
    assert.equal(body('Per `docs/plans/survey/log.md@509f797e:2425,2494`.'), `Per ${HELD_MARKER}.`);
    assert.equal(body('Per `lib/library.js@a052a5dd:12-40`.'), 'Per `lib/library.js@a052a5dd:12-40`.');
    assert.equal(body('Per lib/library.js@a052a5dd:12 and docs/reviews/x.md@1d10f9b3:9.'), `Per lib/library.js@a052a5dd:12 and ${HELD_MARKER}.`);
  });

  test('a deleted workshop file is held: its root is the workshop\'s, and it does not ship', () => {
    assert.equal(body('Once in `lib/brief.js:21`.'), `Once in ${HELD_MARKER}.`);
  });

  test('bare paths in prose, an evidence folder beside the paper, and the runner\'s repo', () => {
    assert.equal(body('Run experiments/rebuild-exp1/kit/shape.mjs. Then read scripts/survey-scorecard.mjs, twice.'),
      `Run ${HELD_MARKER}. Then read ${HELD_MARKER}, twice.`);
    assert.equal(body('It writes `sample-evidence/` (see sample-evidence/notes/read.md).'), `It writes ${HELD_MARKER} (see ${HELD_MARKER}).`);
    assert.equal(body('The hook is simple-dispatcher/hook.js:12, as `simple-dispatcher/reapers.js` says.'),
      `The hook is ${HELD_MARKER}, as ${HELD_MARKER} says.`);
  });

  test('adjacent held tokens become one marker; a token in parentheses keeps one pair', () => {
    assert.equal(body('Run in order: `scripts/survey-scorecard.mjs`, `plans/old.md` and `docs/reviews/x.md`, then stop.'),
      `Run in order: ${HELD_MARKER}, then stop.`);
    assert.equal(body('The ladder (`docs/plans/survey/log.md@b5a4f77f:19-24`) thins.'), `The ladder ${HELD_MARKER} thins.`);
    assert.equal(body('Two runs (`docs/reviews/x.md`; `docs/reviews/seams-2026-11-05.md@1d10f9b3:22`) agree.'), `Two runs ${HELD_MARKER} agree.`);
  });

  test('plain LIN-nnn, commit shas, model ids, git refs and prose with a slash are left as written', () => {
    const kept = 'LIN-3300 landed in `19d7198a` on origin/main; openai/gpt-5 and `anthropic/claude-sonnet` ran it, public/private keys aside, and/or not.';
    assert.equal(body(kept), kept);
  });

  test('code fences, and a command span whose paths all ship or are not paths, are left alone', () => {
    const md = 'Re-run with `node lib/library.js --out <dir> --base origin/main` from the root.\n\n```sh\ncat docs/reviews/x.md\nnode scripts/survey-scorecard.mjs\n```\n\n~~~\n[x](../../reviews/x.md)\n~~~';
    assert.equal(body(md), md);
    assert.deepEqual(heldCitations(md, opts), []);
  });

  test('a command span keeps its command and holds only the word that names a file that does not ship', () => {
    const cases = [
      ['Run `node scripts/survey-scorecard.mjs --all` first.', `Run \`node ${HELD_MARKER} --all\` first.`],
      ['Run `scripts/survey-scorecard.mjs --every 8`.', `Run \`${HELD_MARKER} --every 8\`.`],
      ['Run `node scripts/survey-scorecard.mjs data/x.json --list-from`.', `Run \`node ${HELD_MARKER} data/x.json --list-from\`.`],
      ['Run `x --rule=docs/reviews/x.md,`, then `y "docs/plans/survey/log.md";`.', `Run \`x --rule=${HELD_MARKER},\`, then \`y "${HELD_MARKER}";\`.`],
      ['Run `node lib/library.js docs/reviews/x.md` (and see `cat docs/reviews/x.md | head`).', `Run \`node lib/library.js ${HELD_MARKER}\` (and see \`cat ${HELD_MARKER} | head\`).`],
      ['Two held: ``a scripts/survey-scorecard.mjs b plans/old.md``.', `Two held: \`\`a ${HELD_MARKER} b ${HELD_MARKER}\`\`.`],
      ['Run `cat docs/reviews/x.md|head`.', `Run \`cat ${HELD_MARKER}|head\`.`],
      ['Run `x >docs/reviews/x.md`.', `Run \`x >${HELD_MARKER}\`.`],
      ['Run `x docs/reviews/x.md&&y`.', `Run \`x ${HELD_MARKER}&&y\`.`],
      ['Run `x docs/reviews/x.md plans/old.md`.', `Run \`x ${HELD_MARKER} ${HELD_MARKER}\`.`],
    ];
    for (const [md, want] of cases) {
      assert.equal(body(md), want, md);
      assert.equal(transformPaper(transformPaper(md, opts), opts), transformPaper(md, opts), `idempotent: ${md}`);
      assert.deepEqual(heldCitations(transformPaper(md, opts), opts), [], `nothing left for the scan: ${md}`);
    }
  });

  test('the scan reports each held path word in a command span, so a paper that kept one is refused', () => {
    const md = 'Run `node scripts/survey-scorecard.mjs plans/old.md --all`; `node lib/library.js` stays.';
    assert.deepEqual(heldCitations(md, opts), [
      { kind: 'path', target: 'scripts/survey-scorecard.mjs' },
      { kind: 'path', target: 'plans/old.md' },
    ]);
  });

  test('the scan reports a held path word glued to a shell operator in a command span', () => {
    for (const md of ['Run `cat docs/reviews/x.md|head`.', 'Run `x >docs/reviews/x.md`.', 'Run `x docs/reviews/x.md&&y`.']) {
      assert.deepEqual(heldCitations(md, opts), [{ kind: 'path', target: 'docs/reviews/x.md' }], md);
    }
  });

  test('front matter citations follow the same rule and stay valid YAML scalars', () => {
    const md = '---\ntitle: T\ncites:\n  - "lib/library.js@a052a5dd:1-9"\n  - "docs/reviews/x.md@1d10f9b3:4,11"\n  - docs/plans/survey/log.md\n  - "19d7198a (2026-10-04, LIN-3300)"\nsources: [docs/reviews/x.md@1d10f9b3, https://doi.org/10.1/x]\n---\n\n# T\n';
    assert.equal(body(md), `---\ntitle: T\ncites:\n  - "lib/library.js@a052a5dd:1-9"\n  - "${HELD_MARKER}"\n  - ${HELD_MARKER}\n  - "19d7198a (2026-10-04, LIN-3300)"\nsources: [${HELD_MARKER}, https://doi.org/10.1/x]\n---\n\n# T`);
  });
});

describe('the held-privately line', () => {
  test('every paper gets it once, as its last paragraph, even with nothing to rewrite', () => {
    assert.equal(transformPaper('# T\n\nNothing cited.\n', opts), `# T\n\nNothing cited.\n\n${HELD_LINE}\n`);
    assert.equal(transformPaper('# T\n\nNo trailing newline', opts), `# T\n\nNo trailing newline\n\n${HELD_LINE}\n`);
  });

  test('a paper that already carries it is not given a second', () => {
    const md = `# T\n\n${HELD_LINE}\n\n## After\n`;
    assert.equal(transformPaper(md, opts), md);
  });
});

/** One paper with every shape at once. */
const KITCHEN = `---
title: Everything at once
cites:
  - "docs/reviews/x.md@1d10f9b3:9"
  - "lib/library.js@a052a5dd:1"
---

# Everything at once

See [the review](../../reviews/x.md), [the paper](other.md), \`docs/plans/survey/log.md@509f797e:2425\`,
\`plans/old.md\`, and docs/reviews/seams-2026-11-05.md. CI ran at https://github.com/JKershaw/LinearViewer/actions.
A [doi](https://doi.org/10.1/x), LIN-42 and \`19d7198a\`. (\`docs/reviews/x.md\`) and \`sample-evidence/\`.

| Claim | Source |
|---|---|
| One | \`docs/reviews/x.md:3\`, \`lib/library.js:4\` |

![a figure](figures/sample/one.svg)

\`\`\`
docs/reviews/x.md
\`\`\`
`;

describe('idempotence and the shared rule', () => {
  test('transforming twice is transforming once', () => {
    const once = transformPaper(KITCHEN, opts);
    assert.notEqual(once, KITCHEN);
    assert.equal(transformPaper(once, opts), once);
  });

  test('heldCitations finds what the transform rewrites, and nothing in its output', () => {
    const found = heldCitations(KITCHEN, opts);
    assert.deepEqual([...new Set(found.map(f => f.kind))].sort(), ['link', 'path', 'url']);
    assert.ok(found.some(f => f.kind === 'link' && f.target === '../../reviews/x.md'));
    assert.deepEqual(heldCitations(transformPaper(KITCHEN, opts), opts), []);
  });

  test('a held image or reference definition is reported, not rewritten: the manifest must ship a figure', () => {
    const md = '![held](figures/sample/held.svg)\n\n![kept](figures/sample/one.svg) ![web](https://example.com/a.png)\n\n[ref]: ../../reviews/x.md\n';
    assert.deepEqual(heldCitations(md, opts), [
      { kind: 'definition', target: '../../reviews/x.md' },
      { kind: 'image', target: 'figures/sample/held.svg' },
    ]);
    assert.equal(transformPaper(md, opts), `${md.trimEnd()}\n\n${HELD_LINE}\n`);
  });

  test('known defaults to ships: a root the shipped set has is still recognised', () => {
    const md = 'See `docs/reviews/x.md` and `lib/library.js`.';
    assert.equal(transformPaper(md, { path: PAPER, ships: pathsGate(SHIPPED) }), `See ${HELD_MARKER} and \`lib/library.js\`.\n\n${HELD_LINE}\n`);
  });

  test('a paper path is a markdown file under docs/papers/', () => {
    assert.ok(isPaperPath('docs/papers/harbour/x.md'));
    assert.ok(isPaperPath('docs/papers/README.md'));
    assert.ok(!isPaperPath('docs/papers/harbour/x-data.json'));
    assert.ok(!isPaperPath('docs/north-star.md'));
    assert.ok(!isPaperPath('lib/docs/papers/x.md'));
  });
});

describe('pathsGate', () => {
  test('answers files as listed and a folder by any file under it', () => {
    const gate = pathsGate(['a/b/c.md', 'd.md']);
    assert.ok(gate('a/b/c.md') && gate('d.md') && gate('a/') && gate('a/b/'));
    assert.ok(!gate('a/b') && !gate('a/b/x.md') && !gate('d/') && !gate('e/'));
  });
});
