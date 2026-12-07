// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Citations in a shipped paper (LIN-4782, piece B of LIN-4609): every paper that goes public stands on its own.
 *
 * The workshop's papers cite the workshop: links into github.com/JKershaw/LinearViewer, relative links into
 * `docs/reviews/` or an evidence folder, and file paths in backticks or prose. The workshop stays private, so in the
 * public copy those citations would be dead ends. One transform, applied by the export stage
 * (`scripts/export/stage.mjs`) and by the Library (`lib/library.js`, the page and the `.md` route), so the release file
 * and the Library page read the same:
 *
 * - A markdown link to a repo file that does not ship, or to any private-repo URL (`PRIVATE_REPO_URL`), becomes its
 *   link text. A link to a shipped repo file stays relative; other public URLs (harbour.cat, DOIs, arXiv) are untouched.
 *   A bare or `<…>` private-repo URL has no text, so it becomes the marker.
 * - A path token naming a repo file or folder that does not ship becomes `HELD_MARKER`; adjacent markers (joined only by
 *   a comma, `;`, `and`, `or` or `&`) become one. A token is a whole code span or a bare word in prose (front matter
 *   included) shaped like a path, with an optional `@sha` and `:lines` or `#L…` suffix. It names a repo path when its
 *   first folder is one the workshop has at its root (`lib/`, `docs/`, `plans/` …), when it starts `simple-dispatcher/`
 *   (the private runner's repo), or when, read from the paper's own folder, it names something the workshop has (an
 *   evidence folder beside the paper). Anything else (`openai/gpt-5`, `origin/main`) is not a path and is left alone.
 *   The path part alone decides: a `path@sha` token stays when its path ships and is held when it does not, which is
 *   the one rule `heldCitations` (the stage scan) applies too. A plain `LIN-nnn` or commit citation stays as written.
 * - Each paper gets `HELD_LINE` once, as its last paragraph, outside any section's first paragraph so no summary changes.
 * - Code fences are left alone. A code span that holds more than a path (a command) keeps its words, except a word that
 *   is a held path, which becomes the marker: a stranger cannot land on that script. Prose is never edited: only links
 *   and path tokens are rewritten.
 * - Idempotent: `transformPaper(transformPaper(x)) === transformPaper(x)`, because the Library reads the workshop's
 *   files and also the release's already-transformed ones.
 *
 * Images are not rewritten: a figure is the manifest's to ship with its paper, so `heldCitations` reports a relative
 * image that does not ship and the export refuses, rather than the transform quietly dropping a figure. A reference
 * definition (`[label]: url`) is not rewritten either (the papers use none); one that points at held material is
 * reported, so it cannot ship silently.
 *
 * Pure: no file system. The caller says what ships (`ships`) and what the workshop has (`known`), both over
 * repo-relative `/`-separated paths, a folder spelled with a trailing `/` (`pathsGate` builds both from a path list).
 */

import { posix } from 'node:path';

/** What a held path token becomes. */
export const HELD_MARKER = '(held privately)';

/** The one line every shipped paper carries, as its last paragraph. */
export const HELD_LINE = '*Citations to commits, tickets and files of the private workshop point to material that is held privately.*';

/** The markdown files the transform applies to: everything under `docs/papers/` (the stage and the Library agree). */
export function isPaperPath(repoRelativePath) {
  return typeof repoRelativePath === 'string' && repoRelativePath.startsWith('docs/papers/') && repoRelativePath.endsWith('.md');
}

/**
 * The private workshop's `owner/name`: the one spelling a detector reads (LIN-4612). Its public counterpart is
 * `PUBLIC_REPO_SLUG` (lib/public-repo.js); `tests/unit/public-repo.test.js` fails on a shipped file naming this one.
 */
export const WORKSHOP_SLUG = 'JKershaw/LinearViewer';

/** A URL into a repository that stays private: the workshop (`WORKSHOP_SLUG`) or the runner (simple-dispatcher). */
const PRIVATE_REPO_URL = new RegExp(
  String.raw`^(?:https?:)?\/\/(?:www\.)?(?:github\.com|raw\.githubusercontent\.com)\/(?:${WORKSHOP_SLUG}(?:[/?#.]|$)|[^/\s]+\/simple-dispatcher(?:[/?#.]|$))`,
  'i',
);

/** The private runner's repo, as the first folder of a path token. */
const PRIVATE_REPO_FOLDER = 'simple-dispatcher';

export function isPrivateRepoUrl(url) {
  return PRIVATE_REPO_URL.test(url);
}

/**
 * A ships/known predicate over a list of repo-relative file paths: a file is in it when listed, a folder (`x/`) when
 * any listed file is under it.
 * @param {Iterable<string>} paths
 * @returns {(repoRelativePath: string) => boolean}
 */
export function pathsGate(paths) {
  const files = new Set(paths);
  const folders = new Set();
  for (const file of files) {
    for (let at = file.indexOf('/'); at >= 0; at = file.indexOf('/', at + 1)) folders.add(file.slice(0, at + 1));
  }
  return rel => (rel.endsWith('/') ? folders.has(rel) : files.has(rel));
}

// ── Path tokens ──────────────────────────────────────────────────────────────

const SEG = '[\\w*~+-][\\w.*~+-]*';
const SUFFIX = '(?:@[0-9a-f]{7,40})?(?::\\d+(?:[-\\u2013]\\d+)?(?:,\\s?\\d+(?:[-\\u2013]\\d+)?)*|#L\\d+(?:-L\\d+)?)?';
/** A whole token: an optional `./`/`../` run, a path with at least one `/`, then the suffix. Groups: path, suffix. */
const TOKEN_BODY = `((?:\\.{1,2}/)*${SEG}(?:/${SEG})*/(?:${SEG}(?:/${SEG})*/?)?)(${SUFFIX})`;
const WHOLE_TOKEN = new RegExp(`^${TOKEN_BODY}$`);
/** A bare token in prose: not inside a word, URL, email or other path. */
const BARE_TOKEN = new RegExp(`(?<![\\w/.@:~%\\\\-])${TOKEN_BODY}(?![\\w/])`, 'g');

/** A token that names the private runner's repo: held wherever it points. */
const PRIVATE_ELSEWHERE = Symbol('private repo');

/**
 * The repo path a token names (`x/` for a folder; a glob names its folder), `PRIVATE_ELSEWHERE`, or null when the
 * token is not a repo path. Read from the repo root when its first folder is one the workshop has at its root, else
 * from the paper's folder, where it counts only if the workshop has it.
 */
function tokenTarget(rawPath, ctx) {
  let path = rawPath.replace(/\.+$/, '');
  const star = path.indexOf('*');
  if (star >= 0) path = path.slice(0, path.lastIndexOf('/', star) + 1);
  if (!path.includes('/')) return null;
  const first = path.split('/')[0];
  if (first === PRIVATE_REPO_FOLDER) return PRIVATE_ELSEWHERE;
  const folder = path.endsWith('/');
  const atRoot = !/^\.{1,2}\//.test(path) && ctx.known(`${first}/`);
  const joined = posix.normalize(atRoot ? path : posix.join(posix.dirname(ctx.path), path));
  if (joined === '..' || joined.startsWith('../')) return null;
  const rel = folder ? joined.replace(/\/?$/, '/') : joined;
  if (atRoot || ctx.known(rel) || (!folder && ctx.known(`${rel}/`))) return rel;
  return null;
}

/** True when a repo path ships (`lib/x` with no slash may be a folder spelled without it). */
function shipsPath(rel, ctx) {
  return ctx.ships(rel) || (!rel.endsWith('/') && ctx.ships(`${rel}/`));
}

/** True when a token's path names private material or a repo path that does not ship. */
function isHeldPath(rawPath, ctx) {
  const target = tokenTarget(rawPath, ctx);
  if (target === null) return false;
  return target === PRIVATE_ELSEWHERE || !shipsPath(target, ctx);
}

/**
 * A bare token counts only when it is plainly a path: an extension on its last part, a trailing `/`, two or more `/`,
 * an `@sha`, or a `./`/`../` start. A whole code span needs only the shape. So prose like `public/private` is not a path.
 */
function isPathShapedBare(rawPath, suffix) {
  if (suffix) return true;
  if (/^\.{1,2}\//.test(rawPath) || rawPath.endsWith('/')) return true;
  if ((rawPath.match(/\//g) || []).length >= 2) return true;
  return /\.[A-Za-z0-9]{1,8}$/.test(rawPath.replace(/\.+$/, ''));
}

// ── Links ────────────────────────────────────────────────────────────────────

/** A link destination's verdict: 'keep', 'held' (a repo path that does not ship, or a private-repo URL). */
function linkVerdict(dest, ctx) {
  const target = dest.trim().replace(/^<(.*)>$/, '$1');
  if (target === '' || target.startsWith('#')) return 'keep';
  if (/^(?:https?:)?\/\//i.test(target)) return isPrivateRepoUrl(target) ? 'held' : 'keep';
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return 'keep';
  if (target.startsWith('/')) return 'keep'; // a site path (harbour.cat), not a repo file
  let relPath = target.split('#')[0].split('?')[0];
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    // a malformed escape: read it as written
  }
  const folder = relPath === '' || relPath.endsWith('/');
  const resolved = posix.normalize(posix.join(posix.dirname(ctx.path), relPath || '.'));
  if (resolved === '..' || resolved.startsWith('../')) return 'held'; // outside the repo: a private sibling
  const rel = folder ? `${resolved.replace(/\/$/, '')}/` : resolved;
  return shipsPath(rel, ctx) ? 'keep' : 'held';
}

/** An inline link or image: `[text](dest "title")`, one level of nested brackets in the text. */
const INLINE_LINK = /(!?)\[((?:\\.|[^\[\]\\]|\[(?:\\.|[^\[\]\\])*\])*)\]\(\s*(<[^<>\n]*>|(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*)((?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*)\)/g;
/** An autolink `<url>`. */
const AUTOLINK = /<((?:https?:)?\/\/[^\s<>]+)>/g;
/** A bare URL (GFM autolinks these). */
const BARE_URL = /(?:(?<![\w/])(?:https?:\/\/|www\.)|(?<![\w/.@-])(?:github\.com|raw\.githubusercontent\.com)\/)[^\s<>()\[\]]*[^\s<>()\[\].,;:!?'"*_~]/g;
/** A reference definition line. */
const REF_DEFINITION = /^ {0,3}\[[^\]\n]+\]:\s*(<[^>\n]*>|\S+)/gm;

// ── Masking: code spans and kept destinations are hidden from the token pass ──

const MASK_OPEN = '\uE000';
const MASK_CLOSE = '\uE001';
const MASK = /\uE000(\d+)\uE001/g;
const HAS_MASK = /\uE000\d+\uE001/;
/** A code span: a backtick run, then text that does not cross a blank line, then the same run. */
const CODE_SPAN = /(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?)(?<!`)\1(?!`)/g;

function masker() {
  const held = [];
  return {
    hide(text) {
      held.push(text);
      return `${MASK_OPEN}${held.length - 1}${MASK_CLOSE}`;
    },
    get(i) {
      return held[i];
    },
    show(text) {
      let out = text;
      // Masks may nest (a kept link's text holds a code span): unmask until none is left.
      while (HAS_MASK.test(out)) out = out.replace(MASK, (_, i) => held[Number(i)]);
      return out;
    },
  };
}

// ── The walk ─────────────────────────────────────────────────────────────────

/** Splits markdown into `{ text, fence }` chunks, fenced code blocks (``` or ~~~) as their own chunks. */
function chunks(markdown) {
  const lines = markdown.split('\n');
  const out = [];
  let buf = [];
  let fence = null;
  const flush = (isFence) => {
    if (buf.length) out.push({ text: buf.join('\n'), fence: isFence });
    buf = [];
  };
  for (const line of lines) {
    if (fence === null) {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (open && !(open[1][0] === '`' && line.slice(open.index + open[0].length).includes('`'))) {
        flush(false);
        fence = open[1];
        buf.push(line);
        continue;
      }
      buf.push(line);
    } else {
      buf.push(line);
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        flush(true);
        fence = null;
      }
    }
  }
  flush(fence !== null);
  return out;
}

const MERGE = new RegExp(`${escapeRe(HELD_MARKER)}(?:[ \\t]*(?:,|;|&|\\band\\b|\\bor\\b)?[ \\t]*\\n?[ \\t]*${escapeRe(HELD_MARKER)})+`, 'g');

/** A marker that was a token in parentheses, `(` `path` `)`: one pair of parentheses is enough. */
const PARENTHESISED = new RegExp(`\\(${escapeRe(HELD_MARKER)}\\)`, 'g');

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A code span that is more than one token (`node scripts/x.mjs --all`): a stranger cannot land on a script that does not
 * ship, so each word that is a held path becomes the marker and the rest of the command stays. Words split on
 * whitespace, `=` and the shell operators `| & ; < >`; leading quotes and brackets and trailing quotes, brackets and `,;.` are not part of the word.
 * The marker has no `/`, so a second pass finds no word to change.
 */
function commandSpan(span, code, ctx, report) {
  const body = code[2].replace(/[^\s=|&;<>]+/g, word => {
    const [, lead, core, tail] = word.match(/^([`'"(\[{<]*)(.*?)([`'")\]}>,;.]*)$/s);
    const token = core.match(WHOLE_TOKEN);
    if (!token || !isHeldPath(token[1], ctx)) return word;
    report('path', core);
    return `${lead}${HELD_MARKER}${tail}`;
  });
  return `${code[1]}${body}${code[1]}`;
}

/**
 * Rewrites one non-fence chunk. `report(kind, detail)` is called for every held citation found; with `rewrite` false
 * the text is returned unchanged (the scan), with it true the held citations are replaced (the transform).
 */
function walkChunk(text, ctx, report, rewrite) {
  const m = masker();
  // 1. Code spans out of the way, so a link or token inside code is not read.
  let out = text.replace(CODE_SPAN, span => m.hide(span));

  // 2. Reference definitions: reported, never rewritten, and their destinations hidden from the token pass.
  out = out.replace(REF_DEFINITION, (whole, dest) => {
    if (linkVerdict(dest, ctx) === 'held') report('definition', dest);
    return whole.slice(0, whole.length - dest.length) + m.hide(dest);
  });

  // 3. Inline links and images.
  out = out.replace(INLINE_LINK, (whole, bang, linkText, dest, title) => {
    const verdict = linkVerdict(dest, ctx);
    if (bang) {
      const external = /^<?(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(dest.trim());
      if (verdict === 'held' && !external) report('image', dest.trim());
      return m.hide(whole);
    }
    if (verdict === 'held') {
      report('link', dest.trim());
      return rewrite ? linkText : m.hide(whole);
    }
    return `[${linkText}]${m.hide(`(${dest}${title})`)}`;
  });

  // 4. Autolinks and bare URLs.
  out = out.replace(AUTOLINK, (whole, url) => {
    if (!isPrivateRepoUrl(url)) return m.hide(whole);
    report('url', url);
    return rewrite ? HELD_MARKER : m.hide(whole);
  });
  out = out.replace(BARE_URL, url => {
    if (!isPrivateRepoUrl(/^https?:/i.test(url) ? url : `https://${url}`)) return m.hide(url);
    report('url', url);
    return rewrite ? HELD_MARKER : m.hide(url);
  });

  // 5. Code spans that are a whole path token, or a command with a held path among its words.
  out = out.replace(MASK, (whole, i) => {
    const span = m.get(Number(i));
    const code = span.match(/^(`+)([\s\S]*)\1$/);
    if (!code) return whole;
    const token = code[2].trim().match(WHOLE_TOKEN);
    if (!token) {
      const command = commandSpan(span, code, ctx, report);
      return rewrite && command !== span ? m.hide(command) : whole;
    }
    if (!isHeldPath(token[1], ctx)) return whole;
    report('path', code[2].trim());
    return rewrite ? HELD_MARKER : whole;
  });

  // 6. Bare path tokens in prose.
  out = out.replace(BARE_TOKEN, (whole, rawPath, suffix) => {
    if (!isPathShapedBare(rawPath, suffix) || !isHeldPath(rawPath, ctx)) return whole;
    report('path', whole);
    if (!rewrite) return whole;
    const trailing = rawPath.match(/\.+$/)?.[0] ?? '';
    return suffix ? HELD_MARKER : HELD_MARKER + trailing;
  });

  // Merging and unwrapping can each expose the other (`(` marker `) and` marker), so repeat until neither applies:
  // without it a second transform would merge what the first left, and the transform would not be idempotent.
  for (let prev = null; rewrite && prev !== out;) {
    prev = out;
    out = out.replace(MERGE, HELD_MARKER).replace(PARENTHESISED, HELD_MARKER);
  }
  return m.show(out);
}

function contextOf({ path, ships, known }) {
  if (typeof path !== 'string' || typeof ships !== 'function') throw new TypeError('paper citations need { path, ships }');
  return { path, ships, known: typeof known === 'function' ? known : ships };
}

function walk(markdown, ctx, report, rewrite) {
  return chunks(String(markdown)).map(c => (c.fence ? c.text : walkChunk(c.text, ctx, report, rewrite))).join('\n');
}

/**
 * The public copy of a paper: held links become their text, held path tokens the marker, and `HELD_LINE` is added once.
 * @param {string} markdown - the paper, front matter included
 * @param {{ path: string, ships: (rel: string) => boolean, known?: (rel: string) => boolean }} opts - `path` is the
 *   paper's repo-relative path (relative links and tokens resolve from its folder); `ships` says what goes public;
 *   `known` says what the workshop has (defaults to `ships`). Both answer a folder spelled `x/`.
 * @returns {string}
 */
export function transformPaper(markdown, opts) {
  const ctx = contextOf(opts);
  const body = walk(markdown, ctx, () => {}, true);
  if (body.includes(HELD_LINE)) return body;
  return `${body.replace(/\s*$/, '')}\n\n${HELD_LINE}\n`;
}

/**
 * Every citation in a paper that points at held material, by the same rule as `transformPaper`: what the stage scan
 * refuses. Empty for any `transformPaper` output, except a held image or reference definition (never rewritten).
 * @returns {{ kind: 'link'|'image'|'definition'|'url'|'path', target: string }[]}
 */
export function heldCitations(markdown, opts) {
  const ctx = contextOf(opts);
  const found = [];
  walk(markdown, ctx, (kind, target) => found.push({ kind, target }), false);
  return found;
}
