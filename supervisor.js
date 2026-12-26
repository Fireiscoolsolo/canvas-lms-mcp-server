#!/usr/bin/env node
/**
 * Active/standby supervisor for running the Canvas MCP server on two
 * machines without requiring both to be on at once, and without any
 * third-party file sync. Coordination happens entirely through the shared
 * public tunnel URL (the one thing both machines can always reach,
 * regardless of what network either is on) via the /internal/* endpoints
 * in index.js.
 *
 * State machine:
 *   - On boot, ask the public URL "who's running you?" (/internal/whoami).
 *     - Nobody answers -> become active immediately.
 *     - Someone answers and they're healthy -> pull their oauth-store.json
 *       (/internal/handoff) to stay in sync, then settle into standby
 *       WITHOUT disturbing them. Forcing a takeover on every boot would
 *       cost a real outage (the ngrok domain has to be released before it
 *       can be reclaimed) for no benefit when the existing instance is
 *       fine. Standby's own polling loop below is what eventually takes
 *       over, and only once the active one actually goes quiet.
 *   - While active: run the Canvas server + the tunnel as child processes. A
 *     step-down request arrives as an HTTP call to the *server* (which
 *     exits with code 42 to signal "this was deliberate"); seeing that exit
 *     code here releases the tunnel and drops into standby. Any other exit
 *     code is treated as a crash and restarted.
 *   - While standby: send a heartbeat to the active instance periodically
 *     (/internal/heartbeat, which also lists this computer on the status
 *     page). If it stops answering for a few consecutive checks, assume the
 *     other machine went offline and become active.
 *   - Safety net: if two machines somehow try to become active at once,
 *     ngrok only lets one claim the static domain. The loser detects that
 *     (via ngrok's local inspection API) and falls back to standby.
 *     Cloudflare Tunnel has no such claim: it runs both connectors and splits
 *     requests between them. So while active, each computer also asks the
 *     public URL who answers (/internal/whoami). If another computer does,
 *     both are serving, and the one that became active more recently steps
 *     back (or is asked to, when the other's checks only ever reach it).
 *
 * Requests from the command line arrive as small files in the settings
 * folder: stop.flag (shut down cleanly; `canvas-lms-mcp-remote stop`) and
 * takeover.flag (make this computer the active one; `... takeover`).
 *
 * Settings (.env): CANVAS_MCP_PUBLIC_URL and CANVAS_MCP_CLUSTER_SECRET (required, same on every machine),
 *   CANVAS_MCP_TUNNEL            ngrok (default) | cloudflared | none (you route the public address yourself)
 *   CANVAS_MCP_NGROK_PATH        where ngrok is, if the server can't find it (winget on Windows, Homebrew or PATH elsewhere)
 *   CANVAS_MCP_CLOUDFLARED_TOKEN the tunnel token from the Cloudflare dashboard (CANVAS_MCP_TUNNEL=cloudflared)
 *   CANVAS_MCP_CLOUDFLARED_PATH  where cloudflared is, if not on PATH
 *   CANVAS_MCP_FAILOVER_SECONDS  how long the active computer can be silent before a standby takes over. Default 50, or 330 on ngrok,
 *                                whose free plan has a monthly limit on requests
 * Flags: --log-file <file> writes the log there itself and rotates it at 5 MB (keeps 3 old files).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import dotenv from 'dotenv';
import { createRotatingLog } from './log-file.js';
import { redact } from './core/text.js';
import { ipFamilyFrom } from './core/config.js';
import { applyNetworkSettings } from './core/network.js';
import { startupProblems, findTunnelProgram, failoverTiming, ngrokTrouble, publicAddress, tunnelKind } from './startup-check.js';
import { callCluster } from './cluster-auth.js';
import { saveStoreCopy } from './oauth-provider.js';

dotenv.config({ quiet: true });
applyNetworkSettings({ ipFamily: ipFamilyFrom() });

const DIR = process.cwd(); // settings folder: .env, oauth-store.json and logs live here
const PKG_DIR = path.dirname(fileURLToPath(import.meta.url)); // where index.js lives (differs from DIR when installed from npm)
const NODE = process.execPath;
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version;
const argValue = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const LOG_FILE = argValue('--log-file') || process.env.CANVAS_MCP_LOG_FILE || '';
const TUNNEL = tunnelKind(); // null for a name nobody knows, which startupProblems refuses
// The tunnel program: the path in .env, the winget install on Windows, or PATH and the folders Homebrew and the usual
// installers use on a Mac or Linux. If it isn't anywhere, the first place tried is logged when it fails to start.
const NGROK = findTunnelProgram('ngrok').path;
const CLOUDFLARED = findTunnelProgram('cloudflared').path;
const CLOUDFLARED_TOKEN = process.env.CANVAS_MCP_CLOUDFLARED_TOKEN || '';
const PUBLIC_URL = publicAddress(process.env.CANVAS_MCP_PUBLIC_URL);
const CLUSTER_SECRET = process.env.CANVAS_MCP_CLUSTER_SECRET || '';
const PORT = Number(process.env.CANVAS_MCP_PORT || 3939);
const METRICS_PORT = Number(process.env.CANVAS_MCP_CLOUDFLARED_METRICS_PORT || PORT + 2);
const NGROK_API = `http://127.0.0.1:${process.env.CANVAS_MCP_NGROK_API_PORT || 4040}/api/tunnels`; // ngrok's own local page
const OAUTH_STORE_PATH = process.env.CANVAS_MCP_OAUTH_STORE_PATH || path.join(DIR, 'oauth-store.json');

const STEP_DOWN_EXIT_CODE = 42;
const PORT_PROBLEM_EXIT_CODE = 43;
const FAILURE_THRESHOLD = 2;
const { watchSelf: WATCH_SELF, pollMs: POLL_INTERVAL_MS, retryMs: RETRY_MS } = failoverTiming(process.env, TUNNEL);
const SYNC_EVERY_MS = 100000; // for an active computer too old to say when its sign-ins changed
const TUNNEL_BIND_TIMEOUT_MS = TUNNEL === 'cloudflared' ? 30000 : 12000;
const FLAG_CHECK_MS = 3000;
const FLAGS = { stop: path.join(DIR, 'stop.flag'), takeover: path.join(DIR, 'takeover.flag') };
const STATE_FILE = path.join(DIR, 'supervisor-state.json');

// ---------------------------------------------------------------------------
// Logging: secrets are removed line by line, then written to stdout or the rotating log file.
// ---------------------------------------------------------------------------
const SECRETS = [process.env.CANVAS_API_TOKEN, process.env.CANVAS_MCP_PASSWORD, CLUSTER_SECRET, CLOUDFLARED_TOKEN, process.env.CANVAS_MCP_TOTP_SECRET];
const logFile = LOG_FILE ? createRotatingLog(path.resolve(DIR, LOG_FILE)) : null;
const writeOut = (text) => {
  const clean = redact(text, SECRETS);
  if (logFile) { logFile.write(clean); if (process.stdout.isTTY) process.stdout.write(clean); }
  else process.stdout.write(clean);
};
/** Pipe a child's output through redaction one whole line at a time, so a secret is never split across writes. */
function pipeLines(stream) {
  let buf = '';
  stream.on('data', (d) => {
    buf += d;
    const i = buf.lastIndexOf('\n');
    if (i < 0) return;
    writeOut(buf.slice(0, i + 1));
    buf = buf.slice(i + 1);
  });
  stream.on('end', () => { if (buf) writeOut(`${buf}\n`); });
}

let serverChild = null;
let tunnelChild = null;
let state = 'starting';
let stateSince = Date.now();
let activeRun = 0; // which stretch of being active the split-brain check belongs to

const log = (...a) => writeOut(`[supervisor ${new Date().toISOString()}] ${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setState(next) {
  state = next;
  stateSince = Date.now();
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ state, since: new Date(stateSince).toISOString(), hostname: os.hostname(), pid: process.pid, tunnel: TUNNEL, public_url: PUBLIC_URL, version: VERSION, log_file: logFile?.file || null }, null, 2));
  } catch { /* read-only folder */ }
}

if (!PUBLIC_URL || !CLUSTER_SECRET) {
  log('CANVAS_MCP_PUBLIC_URL and CANVAS_MCP_CLUSTER_SECRET must both be set in .env');
  process.exit(1);
}
if (TUNNEL === 'cloudflared' && !CLOUDFLARED_TOKEN) {
  log('CANVAS_MCP_TUNNEL=cloudflared needs CANVAS_MCP_CLOUDFLARED_TOKEN (the tunnel token from the Cloudflare dashboard)');
  process.exit(1);
}

// The same check the server makes, so a server that can't start isn't restarted every few seconds forever.
const { errors: cannotStart, warnings: startupWarnings } = startupProblems(process.env);
for (const w of startupWarnings) log(`WARNING: ${w}`);
for (const e of cannotStart) log(`can't start: ${e.message}`);
if (cannotStart.length) process.exitCode = 1;

async function callInternal(pathname, { method = 'GET', body, timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await callCluster(PUBLIC_URL, CLUSTER_SECRET, pathname, { method, body, signal: controller.signal });
    const text = await res.text();
    clearTimeout(timer);
    if (!res.ok) return { ok: false, status: res.status, says: ngrokTrouble(res.headers, text) || `HTTP ${res.status}` };
    let data = null;
    try { data = JSON.parse(text); } catch { /* a web page */ }
    // A parked domain or a typo answers everything with 200. Waiting for that "server" to go quiet would take for ever.
    if (!data || typeof data !== 'object' || (/whoami|heartbeat/.test(pathname) && !data.hostname)) return { ok: false, status: res.status, says: `something else answers at ${PUBLIC_URL}, not this server; check CANVAS_MCP_PUBLIC_URL` };
    return { ok: true, data };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, error: e.cause?.code ? `${e.message} (${e.cause.code})` : e.message };
  }
}

/**
 * Heartbeat to the active computer (which lists us on its status page); older versions only know /internal/whoami.
 * A lost connection gets one quick retry, so a blip here doesn't count towards deciding the other computer has gone.
 */
async function checkActive() {
  const send = () => callInternal('/internal/heartbeat', { method: 'POST', body: { hostname: os.hostname(), state, version: VERSION } });
  let hb = await send();
  if (hb.error) { await sleep(2000); hb = await send(); }
  if (hb.ok || hb.status !== 404) return hb;
  return callInternal('/internal/whoami');
}

// child.on('error') fires when spawn itself fails (bad path, ENOENT, etc.)
// and — unlike 'exit' — is NOT guaranteed to be followed by an 'exit' event.
// Previously only 'exit' was handled, so a bad path (e.g. a hardcoded
// per-user ngrok path that doesn't exist on a different machine) surfaced
// as an unhandled 'error' event, which crashes the whole supervisor process
// — and the scheduled task's restart policy just crash-loops it forever.
// Guarding each handler with a "is this still the current child?" check
// prevents double-handling if both 'error' and 'exit' fire for the same
// failed spawn, or if a stale handler fires after a fresh restart.

function startServer() {
  const child = spawn(NODE, [path.join(PKG_DIR, 'index.js')], { cwd: DIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  serverChild = child;
  tellServer();
  pipeLines(child.stdout);
  pipeLines(child.stderr);
  child.on('error', (err) => {
    if (serverChild !== child) return;
    log(`canvas server failed to start: ${err.message}`);
    serverChild = null;
    if (state === 'active') {
      log('retrying in 3s');
      setTimeout(() => { if (state === 'active') startServer(); }, 3000);
    }
  });
  child.on('exit', (code) => {
    if (serverChild !== child) return;
    log(`canvas server exited (code ${code})`);
    serverChild = null;
    if (code === STEP_DOWN_EXIT_CODE) {
      stopTunnel();
      enterStandby();
    } else if (state === 'active') {
      const wait = code === PORT_PROBLEM_EXIT_CODE ? 30000 : 3000;
      log(`unexpected exit while active — restarting in ${wait / 1000}s`);
      setTimeout(() => { if (state === 'active') startServer(); }, wait);
    }
  });
}

/**
 * The environment for the tunnel program: everything it might need (PATH, proxies, its own NGROK_ or TUNNEL_ settings)
 * but none of this server's CANVAS_ settings, which hold the Canvas token, the password and the cluster secret.
 */
const tunnelEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CANVAS_/i.test(k))), ...extra });

/** The server ends the tunnel when this program is killed and can't do it any more (see index.js). */
const tellServer = () => { if (serverChild?.connected) serverChild.send({ tunnel: tunnelChild?.pid || null }, () => {}); };

function startTunnel() {
  if (TUNNEL === 'none') return;
  const [cmd, args, env, label] = TUNNEL === 'cloudflared'
    ? [CLOUDFLARED, ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${METRICS_PORT}`, 'run'], tunnelEnv({ TUNNEL_TOKEN: CLOUDFLARED_TOKEN }), 'cloudflared']
    : [NGROK, ['http', `--url=${PUBLIC_URL}`, String(PORT), '--log=stdout', '--inspect=false'], tunnelEnv(), 'ngrok']; // or ngrok keeps every request, passwords too, readable on 127.0.0.1:4040
  const child = spawn(cmd, args, { cwd: DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  tunnelChild = child;
  tellServer();
  pipeLines(child.stdout);
  pipeLines(child.stderr);
  child.on('error', (err) => {
    if (tunnelChild !== child) return;
    log(`${label} failed to start: ${err.message} (checked path: ${cmd})`);
    tunnelChild = null;
    if (state === 'active') {
      stopServer();
      enterStandby();
    }
  });
  child.on('exit', (code) => {
    if (tunnelChild !== child) return;
    log(`${label} exited (code ${code})`);
    tunnelChild = null;
    tellServer();
    if (state === 'active') {
      log(`${label} died unexpectedly while active — stepping back to standby rather than serve without a public tunnel`);
      stopServer();
      enterStandby();
    }
  });
}

/** Let the server finish what it is answering (a submission shouldn't be cut in half), then make sure it's gone. */
function stopServer() {
  const child = serverChild;
  serverChild = null;
  if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const late = setTimeout(() => child.kill(), 12000);
    child.once('exit', () => { clearTimeout(late); resolve(); });
    if (child.connected) child.send('stop', () => {}); else child.kill();
  });
}
function stopTunnel() {
  if (tunnelChild) { tunnelChild.kill(); tunnelChild = null; }
}

async function verifyTunnelBound(timeoutMs = TUNNEL_BIND_TIMEOUT_MS) {
  if (TUNNEL === 'none') return true;
  const targetHost = new URL(PUBLIC_URL).hostname;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (TUNNEL === 'cloudflared') {
        // cloudflared's metrics server answers /ready with 200 once at least one connection to Cloudflare is up.
        const res = await fetch(`http://127.0.0.1:${METRICS_PORT}/ready`);
        if (res.ok) return true;
      } else {
        const res = await fetch(NGROK_API);
        if (res.ok) {
          const data = await res.json();
          if ((data.tunnels || []).some((t) => { try { return new URL(t.public_url).hostname === targetHost; } catch { return false; } })) {
            return true;
          }
        }
      }
    } catch { /* the tunnel's local API isn't up yet, keep waiting */ }
    await sleep(1000);
  }
  return false;
}

async function becomeActive() {
  log('becoming active');
  setState('active');
  startServer();
  await sleep(1500); // give the server a moment to bind the port before the tunnel tries to forward to it
  startTunnel();
  const bound = await verifyTunnelBound();
  if (!bound) {
    log('could not claim the public tunnel (another instance likely already holds it) — stepping back to standby');
    stopTunnel();
    stopServer();
    enterStandby();
    return;
  }
  log(`active and serving at ${PUBLIC_URL}${TUNNEL === 'none' ? ' (no tunnel: the address is routed outside this program)' : ` through ${TUNNEL}`}`);
  if (WATCH_SELF) watchForAnotherActive(++activeRun);
}

/**
 * While serving, ask the public address who answers it. Normally that's this computer. If another one answers, both
 * are serving: apps fail at random and sign-ins split between two stores. The one that became active more recently
 * steps back to standby. When this one is older, it asks the other to step down instead, naming it, because its own
 * checks might be the only ones that reach the other computer.
 */
async function watchForAnotherActive(run) {
  const mine = () => `${os.hostname()}:${serverChild?.pid}`;
  while (state === 'active' && run === activeRun) {
    await sleep(POLL_INTERVAL_MS);
    if (state !== 'active' || run !== activeRun) return;
    const who = await callInternal('/internal/whoami', { timeoutMs: 5000 });
    const other = who.ok && who.data && typeof who.data === 'object' ? who.data : null;
    if (!other || (other.hostname === os.hostname() && Number(other.pid) === serverChild?.pid)) continue;
    const theirs = Date.parse(other.active_since || other.startedAt || '') || 0;
    const theyAreNewer = theirs > stateSince || (theirs === stateSince && `${other.hostname}:${other.pid}` > mine());
    if (theyAreNewer) {
      log(`${other.hostname || 'another computer'} is also serving the public address and took over later; asking it to step down`);
      await callInternal('/internal/step-down', { method: 'POST', body: { hostname: other.hostname, pid: other.pid } });
    } else {
      log(`${other.hostname || 'another computer'} is also serving the public address and has been serving longer; stepping back to standby`);
      await stopServer();
      stopTunnel();
      enterStandby();
      return;
    }
  }
}

async function enterStandby() {
  if (state === 'standby') return;
  setState('standby');
  log(`entering standby, watching for the active instance to go quiet (takes over after at most ${Math.round((POLL_INTERVAL_MS + RETRY_MS) / 1000)}s of silence)`);
  let failures = 0;
  let lastSync = Date.now();
  let lastStore = null; // the active computer's mark for its sign-ins when they were last copied
  while (state === 'standby') {
    await sleep(failures ? RETRY_MS : POLL_INTERVAL_MS);
    if (state !== 'standby') return;
    const who = await checkActive();
    if (state !== 'standby') return;
    if (who.ok) {
      failures = 0;
      // Keep the local token store warm. Refresh tokens rotate on every use
      // and access tokens expire hourly, so the boot-time-only copy goes
      // stale within about an hour — and taking over with a stale copy
      // would log out every connected device.
      const mark = who.data?.store;
      if (mark === undefined ? Date.now() - lastSync > SYNC_EVERY_MS : mark && mark !== lastStore) {
        lastSync = Date.now();
        if (await syncHandoffData({ quiet: true })) lastStore = mark;
      }
    } else {
      failures++;
      log(`heartbeat failed (${failures}/${FAILURE_THRESHOLD}): ${who.error || who.says}`);
      if (failures >= FAILURE_THRESHOLD) {
        log('active instance appears to be gone — taking over');
        await sleep(Math.random() * 4000); // jitter, in case both standbys notice at once
        if (state === 'standby') await becomeActive();
        return;
      }
    }
  }
}

async function syncHandoffData({ quiet = false } = {}) {
  const handoff = await callInternal('/internal/handoff');
  if (handoff.ok && saveStoreCopy(OAUTH_STORE_PATH, handoff.data)) {
    if (!quiet) log('synced session data from the active instance');
    return true;
  }
  log(`could not sync session data (${handoff.error || handoff.says || 'it was not a complete sign-in store, had nobody signed in, or could not be saved'}) — using local data as-is`);
  return false;
}

/** "Make this computer the active one": ask the active one to step down, wait for it to go quiet, then take over. */
async function takeOver() {
  if (state !== 'standby') { log('takeover asked, but this computer is already serving'); return; }
  setState('taking-over');
  log('taking over at the request of this computer');
  await syncHandoffData({ quiet: true });
  const asked = await callInternal('/internal/step-down', { method: 'POST' });
  if (!asked.ok) log(`the active computer didn't answer the step-down request (${asked.error || asked.says}); taking over anyway`);
  for (let i = 0; i < 15; i++) {
    await sleep(2000);
    if (!(await callInternal('/internal/whoami', { timeoutMs: 3000 })).ok) break;
  }
  await becomeActive();
}

let checkingFlags = false;
async function checkFlags() {
  if (checkingFlags) return;
  checkingFlags = true;
  try {
    if (fs.existsSync(FLAGS.stop)) {
      fs.rmSync(FLAGS.stop, { force: true });
      log('stopping (asked by "canvas-lms-mcp-remote stop")');
      shutdown(0);
    }
    if (fs.existsSync(FLAGS.takeover)) {
      fs.rmSync(FLAGS.takeover, { force: true });
      await takeOver();
    }
  } finally {
    checkingFlags = false;
  }
}

async function main() {
  log(`starting on ${os.hostname()} (version ${VERSION}, tunnel ${TUNNEL})`);
  for (const f of Object.values(FLAGS)) fs.rmSync(f, { force: true }); // requests left over from before a restart
  setInterval(checkFlags, FLAG_CHECK_MS).unref?.();
  const who = await callInternal('/internal/whoami');
  if (who.ok) {
    log(`${who.data?.hostname || 'another instance'} is already active and healthy — syncing data and starting in standby`);
    await syncHandoffData();
    await enterStandby();
  } else {
    if (/something else/.test(who.says)) log(`WARNING: ${who.says}`);
    await becomeActive();
  }
}

let ending = false;
async function shutdown(code = 0) {
  if (ending) return;
  ending = true;
  log('shutting down');
  await stopServer();
  stopTunnel();
  setState('stopped');
  process.exit(code);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

if (!cannotStart.length) main().catch((e) => { log(`fatal: ${e.stack || e.message}`); process.exit(1); });
