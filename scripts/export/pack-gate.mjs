// SPDX-License-Identifier: AGPL-3.0-or-later
// The pack smoke in the export gate (LIN-4755, LIN-4607 P6, plan-9785f5e8; finding-c7ee25d2: "the In
// list decides whether the published package boots"). After the tests gate, the release proves the
// package it would publish starts the way a person starts it: `npm pack`, `npm install` the tarball
// into an empty folder, boot the installed bin and ask it for /health. Twice: once as the stage ships,
// once with docs/archive removed (the essays are held back until cleared; the package must boot
// without them). A package that does not boot refuses the release, with no tag and no push, on a dry
// run too.
//
// What is packed is the stage's index, exported to a fresh folder (`git checkout-index`), never the
// stage folder itself: the tests gate has written node_modules/ and test output there, and the
// release tree is fixed from the index (release.mjs stageTree), so this packs exactly what ships.
//
// The boot contract is the real package's (bin/harbour.js, scripts/pack-smoke.mjs): package.json
// `bin` names exactly one command; it is started from an empty folder as
// `<bin> --port 0 --no-open --data-dir <empty temp dir>`, prints
// `Harbour running at http://localhost:<port>`, and answers GET /health with 200 at that port
// (asked at 127.0.0.1 with `Host: localhost:<port>`, as the local sign-in only answers at localhost).
// This is a generic boot check, not scripts/pack-smoke.mjs: that script's deeper checks are
// Harbour's own (`npm run test:pack`), the gate's is what any release must pass.
//
// Teardown contract, on success, refusal and timeout alike:
//   - every command runs over an env built from nothing (PATH, TMPDIR, a temp HOME and HARBOUR_HOME,
//     npm's notifier, fund and audit off): no token, no caller .npmrc, no real data folder;
//   - the server gets a free port the OS picks (--port 0) and an empty --data-dir inside the work
//     folder, so it never touches real data or a fixed port;
//   - the boot is bounded (bootTimeoutMs, default 90s, as scripts/pack-smoke.mjs) and so is every
//     npm command (npmTimeoutMs, default 5 min);
//   - the server runs in its own process group, written to a pid file the moment it starts; the boot
//     runner SIGTERMs the group after /health (SIGKILL after 10s), and kills it on any failure or
//     timeout; the gate then kills that group again from the pid file, in case the runner itself was
//     killed by its own timeout, before it removes anything;
//   - the one work folder (the exported copies, the tarballs, the install folders, the temp HOME and
//     npm cache, the data dir) is removed in a finally, whatever happened.
//
// Network: packing needs none. Installing the tarball installs the package's production
// dependencies from the npm registry (into an empty npm cache, shared by the two boots). A package
// with no dependencies installs offline. Offline, a package with dependencies refuses at the install
// with npm's own error (ENOTFOUND, EAI_AGAIN, ETIMEDOUT…) and a sentence saying the install needs the
// registry; it never passes.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RULES, refuse } from './refusal.mjs';

export const ARCHIVE_DIR = 'docs/archive';
// The two boots, in order: what the release ships, and the same without the held-back essays.
export const PACK_SMOKE_VARIANTS = Object.freeze([
  Object.freeze({ label: 'stage', removes: [] }),
  Object.freeze({ label: `stage without ${ARCHIVE_DIR}`, removes: [ARCHIVE_DIR] }),
]);
export const BOOT_TIMEOUT_MS = 90000;
export const NPM_TIMEOUT_MS = 5 * 60000;
export const READY_LINE = /Harbour running at http:\/\/localhost:(\d+)/;
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NETWORK_ERROR = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|network/i;

/**
 * The env every pack-smoke command runs over, built from nothing. `npmConfig` adds npm settings by
 * name (`{ fetch_retries: '0' }` becomes npm_config_fetch_retries), never read from the caller.
 */
export function packSmokeEnv({ home, callerEnv = process.env, npmConfig = {} }) {
  const env = {
    PATH: callerEnv.PATH ?? '',
    HOME: home,
    HARBOUR_HOME: join(home, '.harbour'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  if (callerEnv.TMPDIR) env.TMPDIR = callerEnv.TMPDIR;
  for (const [key, value] of Object.entries(npmConfig)) env[`npm_config_${key}`] = String(value);
  return env;
}

// Run as `node -e` with one JSON argument: starts the bin, waits for its ready line, asks /health,
// stops the server, and prints one JSON line `{ ok, port?, status?, why?, output }`. The server is
// spawned detached (its own process group) and its pid written to `pidFile` at once, so whoever
// outlives this runner can still kill it. The pipeline is synchronous; this keeps the one async part
// (a server and an HTTP request) in a child the gate waits for with a bounded spawnSync.
const BOOT_RUNNER = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const http = require('node:http');
const o = JSON.parse(process.argv[1]);
const READY = new RegExp(o.ready);
let output = '';
const done = (result) => { process.stdout.write(JSON.stringify({ ...result, output: output.slice(-4000) }) + '\\n'); };
const killGroup = (child, signal) => { try { process.kill(-child.pid, signal); } catch {} };
(async () => {
  const child = spawn(o.bin, ['--port', '0', '--no-open', '--data-dir', o.dataDir], { cwd: o.cwd, env: o.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid) writeFileSync(o.pidFile, String(child.pid));
  const exited = new Promise(r => child.once('exit', (code, signal) => r({ code, signal })));
  child.once('error', e => { output += String(e && e.message) + '\\n'; });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  let result;
  try {
    const deadline = Date.now() + o.timeoutMs;
    let port = null;
    while (!port && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      port = Number((output.match(READY) || [])[1]) || null;
      if (!port) await new Promise(r => setTimeout(r, 100));
    }
    port = port || Number((output.match(READY) || [])[1]) || null;
    if (!port) {
      const ended = child.exitCode !== null || child.signalCode !== null;
      result = { ok: false, why: ended
        ? 'the server exited before it printed its address (exit ' + child.exitCode + (child.signalCode ? ', signal ' + child.signalCode : '') + ')'
        : 'the server did not print its address within ' + Math.round(o.timeoutMs / 1000) + 's' };
    } else {
      const status = await new Promise(r => {
        const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', agent: false, headers: { host: 'localhost:' + port, connection: 'close' }, timeout: 15000 }, res => { res.resume(); res.on('end', () => r(res.statusCode)); });
        req.on('timeout', () => { req.destroy(); r('timeout'); });
        req.on('error', e => r('error: ' + e.message));
        req.end();
      });
      result = status === 200 ? { ok: true, port, status } : { ok: false, port, status, why: '/health answered ' + status + ', not 200' };
    }
  } catch (e) {
    result = { ok: false, why: 'the boot runner failed: ' + (e && e.message) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      killGroup(child, 'SIGTERM');
      const stopped = await Promise.race([exited.then(() => true), new Promise(r => setTimeout(() => r(false), 10000).unref())]);
      if (!stopped) killGroup(child, 'SIGKILL');
    }
  }
  done(result);
})();
`;

/** Kills the process group whose leader's pid is in `pidFile`, if the file and the group exist. */
export function killFromPidFile(pidFile) {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, 'utf8'));
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
}

/** The command line `bin` names, as `{ name }`, or `{ why }` when it is not exactly one. */
export function binOf(pkg) {
  if (typeof pkg?.bin === 'string') {
    const name = String(pkg.name ?? '').split('/').pop();
    return name ? { name } : { why: 'package.json has a bin but no name to call it by' };
  }
  const names = pkg?.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin) : [];
  if (names.length !== 1) return { why: `package.json "bin" names ${names.length} commands; the pack smoke boots exactly one` };
  return { name: names[0] };
}

const tail = text => String(text ?? '').trim().split('\n').slice(-12).join('\n');

/** One npm command; `{ ok, stdout, why }`. */
function npm(args, { cwd, env, timeoutMs, what }) {
  const res = spawnSync(NPM, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (res.status === 0) return { ok: true, stdout: res.stdout };
  const how = res.error?.code === 'ETIMEDOUT' ? `timed out after ${Math.round(timeoutMs / 1000)}s` : res.error ? res.error.message : `exit ${res.status}`;
  const out = tail(`${res.stderr ?? ''}\n${res.stdout ?? ''}`);
  const offline = NETWORK_ERROR.test(out) ? ' The install needs the npm registry for the package\'s dependencies; it cannot pass offline.' : '';
  return { ok: false, why: `${what} failed (${how}).${offline}${out ? `\n${out}` : ''}` };
}

/**
 * One boot: export the stage's index to a fresh folder, remove `variant.removes`, pack, install into
 * an empty project, boot the bin and ask /health. `{ ok, why? }`. Everything it makes is under
 * `work`, which the caller removes.
 */
export function bootVariant({ stageDir, variant, work, env, bootTimeoutMs = BOOT_TIMEOUT_MS, npmTimeoutMs = NPM_TIMEOUT_MS }) {
  const dir = mkdtempSync(join(work, 'boot-'));
  const copy = join(dir, 'package');
  const project = join(dir, 'project');
  const elsewhere = join(dir, 'elsewhere');
  const dataDir = join(dir, 'data');
  const pidFile = join(dir, 'server.pid');
  for (const d of [project, elsewhere, dataDir]) mkdirSync(d, { recursive: true });
  try {
    execFileSync('git', ['-C', stageDir, 'checkout-index', '-a', '-f', `--prefix=${copy}/`], { stdio: ['ignore', 'ignore', 'pipe'] });
    for (const p of variant.removes) rmSync(join(copy, p), { recursive: true, force: true });

    const packed = npm(['pack', '--json', '--pack-destination', dir], { cwd: copy, env, timeoutMs: npmTimeoutMs, what: 'npm pack' });
    if (!packed.ok) return { ok: false, why: packed.why };
    let tarball;
    try {
      tarball = join(dir, JSON.parse(packed.stdout)[0].filename);
    } catch (err) {
      return { ok: false, why: `npm pack printed no tarball name (${err.message})` };
    }

    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'harbour-export-pack-smoke', version: '1.0.0', private: true }, null, 2));
    const installed = npm(['install', '--no-audit', '--no-fund', '--loglevel=error', tarball], { cwd: project, env, timeoutMs: npmTimeoutMs, what: 'npm install of the packed tarball' });
    if (!installed.ok) return { ok: false, why: installed.why };

    const pkg = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8'));
    const bin = binOf(pkg);
    if (bin.why) return { ok: false, why: bin.why };
    const binPath = join(project, 'node_modules', '.bin', process.platform === 'win32' ? `${bin.name}.cmd` : bin.name);
    if (!existsSync(binPath)) return { ok: false, why: `the install made no ${bin.name} command (node_modules/.bin/${bin.name})` };

    const options = { bin: binPath, cwd: elsewhere, dataDir, env, pidFile, timeoutMs: bootTimeoutMs, ready: READY_LINE.source };
    const res = spawnSync(process.execPath, ['-e', BOOT_RUNNER, JSON.stringify(options)], { encoding: 'utf8', timeout: bootTimeoutMs + 30000, maxBuffer: 16 * 1024 * 1024 });
    let result;
    try {
      result = JSON.parse(String(res.stdout).trim().split('\n').pop());
    } catch {
      return { ok: false, why: `the boot runner did not report (${res.error?.code === 'ETIMEDOUT' ? 'timed out' : `exit ${res.status}`})${tail(res.stderr) ? `\n${tail(res.stderr)}` : ''}` };
    }
    if (result.ok) return { ok: true };
    return { ok: false, why: `${result.why}${tail(result.output) ? `\n--- server output ---\n${tail(result.output)}` : ''}` };
  } catch (err) {
    return { ok: false, why: err.message };
  } finally {
    killFromPidFile(pidFile);
  }
}

/**
 * The gate. Returns `{ refusals, ran }`: `ran` lists the variants booted, in order; the first that
 * fails refuses and stops. Options: `env` (the caller's env; only PATH and TMPDIR are read),
 * `npmConfig` (npm settings for its commands, packSmokeEnv),
 * `bootTimeoutMs`, `npmTimeoutMs`, `workRoot` (where the one work folder is made; the OS temp dir by
 * default), and `boot` (a seam: `({ stageDir, variant, work, env }) => { ok, why? }`, for tests about
 * the step and not the boot; the real pipeline uses bootVariant).
 * @param {{ stageDir: string, env?: object, npmConfig?: object, bootTimeoutMs?: number, npmTimeoutMs?: number, workRoot?: string, boot?: Function }} options
 */
export function runPackSmoke({ stageDir, env = process.env, npmConfig, bootTimeoutMs, npmTimeoutMs, workRoot = tmpdir(), boot = bootVariant }) {
  const refusals = [];
  const ran = [];
  const work = mkdtempSync(join(workRoot, 'harbour-export-pack-'));
  try {
    const home = join(work, 'home');
    mkdirSync(home, { recursive: true });
    const commandEnv = packSmokeEnv({ home, callerEnv: env, npmConfig });
    for (const variant of PACK_SMOKE_VARIANTS) {
      ran.push(variant.label);
      const res = boot({ stageDir, variant, work, env: commandEnv, bootTimeoutMs, npmTimeoutMs });
      if (!res.ok) {
        refusals.push(refuse(RULES.PACK_SMOKE, variant.label, `the package packed from the ${variant.label} did not boot and answer /health; no tag and no push. ${res.why}`));
        break;
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { refusals, ran };
}
