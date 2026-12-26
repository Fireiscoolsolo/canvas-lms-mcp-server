// What a bad moment must not cost: an alert, a deadline, the sign-ins, or the month's ngrok allowance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alertSettings, collectAlerts, planDelivery, buildDigest, startAlerts } from '../alerts.js';
import { createOAuthProvider, saveStoreCopy } from '../oauth-provider.js';
import { startupProblems, failoverTiming } from '../startup-check.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-reliable-'));
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
const STREAM = [{ type: 'Submission', course_id: '1', updated_at: ago(0.1), score: 9, assignment: { name: 'Lab 1', points_possible: 10 } }];

/** Alerts on a Canvas and a phone service that can be switched off. Canvas's own copy of the state isn't available. */
function rig(t, env = {}) {
  const dir = tmp();
  const up = { canvas: true, phone: true };
  const sent = [];
  const logged = [];
  const down = () => { throw Object.assign(new Error('Canvas said no'), { status: up.status || 503, code: up.status === 401 ? 'TOKEN' : undefined }); };
  const canvas = {
    get: async (p) => { if (p.includes('custom_data')) { if (up.shared) return { data: up.shared }; throw new Error('404'); } if (!up.canvas) down(); return p === '/users/self' ? { id: '1' } : {}; },
    put: async () => ({}),
    paginate: async (p) => { if (!up.canvas) down(); return p.includes('activity_stream') ? STREAM : p === '/courses' ? [{ id: '1', name: 'Biology' }] : []; },
  };
  const stateFile = path.join(dir, 'state.json');
  const alerts = startAlerts({
    canvas, log: (l) => logged.push(l), baseUrl: 'https://s.example', stateFile, env: { CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_TIMEZONE: 'UTC', ...env },
    fetchImpl: async (u, o) => { if (!up.phone) throw new Error('offline'); if (u.includes('discord')) return { ok: false, status: 404 }; sent.push(JSON.parse(o.body)); return { ok: true }; },
  });
  const state = (v) => (v ? fs.writeFileSync(stateFile, JSON.stringify(v)) : JSON.parse(fs.readFileSync(stateFile, 'utf8')));
  t.after(() => { alerts.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { alerts, up, sent, state, logged, stateFile };
}

test('a token Canvas stopped accepting is announced once, not taken for "no news"', async (t) => {
  const r = rig(t);
  r.state({ last_check: ago(1) });
  Object.assign(r.up, { canvas: false, status: 401 });
  await r.alerts.tick();
  assert.equal(r.sent.length, 0, 'one refusal can be a hiccup');
  for (let i = 0; i < 4; i++) await r.alerts.tick();
  assert.deepEqual(r.sent.map((s) => s.title), ['Canvas no longer accepts your token']);
  assert.ok(r.logged.some((l) => /no longer accepts/.test(l)));
  r.up.canvas = true;
  await r.alerts.tick();
  assert.equal(r.sent.at(-1).title, 'New grade in Biology', 'and the rest carries on with a new token');
});

test('the newer of the two saved states is used, so a grade isn\'t announced twice', async (t) => {
  const r = rig(t);
  r.up.shared = { last_check: ago(2) }; // Canvas has an old copy and refuses to save a new one
  await r.alerts.tick();
  await r.alerts.tick();
  assert.equal(r.sent.length, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(r.stateFile).mode & 0o077, 0, 'it holds grades and messages');
});

test('a channel that stopped working is mentioned while another one works', async (t) => {
  const r = rig(t, { CANVAS_ALERTS_DISCORD_WEBHOOK: 'https://discord.example/hook' });
  r.state({ last_check: ago(1) });
  await r.alerts.tick();
  await r.alerts.notify({ type: 'security', title: 'x', message: 'y' });
  assert.equal(r.logged.filter((l) => /Discord.*404/.test(l)).length, 1, 'once a day');
});

test('a grade posted while Canvas was down is announced at the next check', async (t) => {
  const r = rig(t);
  r.state({ last_check: ago(1), known_items: ['assignment:1'] });
  r.up.canvas = false;
  await r.alerts.tick();
  assert.equal(r.sent.length, 0);
  assert.deepEqual(r.state().known_items, ['assignment:1']);
  r.up.canvas = true;
  await r.alerts.tick();
  assert.deepEqual(r.sent.map((s) => s.title), ['New grade in Biology']);
  await r.alerts.tick();
  assert.equal(r.sent.length, 1, 'and only once');
});

test('an alert the phone service missed is sent later', async (t) => {
  const r = rig(t, { CANVAS_ALERTS: 'grades,security' });
  r.state({ last_check: ago(1) });
  r.up.phone = false;
  await r.alerts.tick();
  await r.alerts.notify({ type: 'security', title: 'New sign-in', message: 'x' });
  assert.equal(r.sent.length, 0);
  r.up.phone = true;
  await r.alerts.tick();
  assert.deepEqual(r.sent.map((s) => s.title).sort(), ['New grade in Biology', 'New sign-in']);
});

test('the digest never says "nothing due" when Canvas could not be read', async (t) => {
  const now = new Date();
  const clock = (minutesAgo) => new Date(now.getTime() - minutesAgo * 60000).toISOString().slice(11, 16);
  if (now.getUTCHours() < 2) return; // the digest time has to be earlier on the same day
  const soon = rig(t, { CANVAS_ALERTS_DIGEST: clock(5) });
  soon.up.canvas = false;
  await soon.alerts.tick();
  assert.equal(soon.sent.length, 0, 'waits for the next check');
  soon.up.canvas = true;
  await soon.alerts.tick();
  assert.match(soon.sent.at(-1).message, /Nothing due today/);
  const late = rig(t, { CANVAS_ALERTS_DIGEST: clock(90) });
  late.up.canvas = false;
  await late.alerts.tick();
  assert.match(late.sent[0].message, /couldn't be read/i);
  await late.alerts.tick();
  assert.equal(late.sent.length, 1);
});

test('times in alerts are in the student\'s zone, even when the setting is written wrong', () => {
  const settings = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_TIMEZONE: 'America/New_York' });
  const planner = [{ plannable_id: '1', plannable: { title: 'Essay', due_at: '2026-12-08T04:59:00Z' } }];
  const { alerts } = collectAlerts({ planner, settings, now: new Date('2026-12-07T20:00:00Z'), state: {} });
  assert.match(alerts[0].message, /Mon, Dec 7, 11:59 PM/);
  assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: alertSettings({ CANVAS_TIMEZONE: 'Eastern Time' }).tz }));
});

test('urgent alerts go out in quiet hours, and digest mode keeps the rest for the digest', () => {
  const quiet = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_ALERTS_QUIET: '22:00-07:00', CANVAS_TIMEZONE: 'UTC' });
  const night = planDelivery({ alerts: [{ type: 'due', title: 'Quiz' }, { type: 'grades', title: 'G' }], settings: quiet, now: new Date('2026-11-02T23:30:00Z') });
  assert.deepEqual(night.send.map((a) => a.title), ['Quiz']);
  assert.deepEqual(night.state.queued.map((a) => a.title), ['G']);
  const digest = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_ALERTS_DIGEST: '7:30', CANVAS_ALERTS_MODE: 'digest', CANVAS_TIMEZONE: 'UTC' });
  const day = planDelivery({ alerts: [{ type: 'announcements', title: 'Announcement in Biology', message: 'Exam moved to Tuesday' }], settings: digest, now: new Date('2026-11-02T12:00:00Z') });
  assert.equal(day.send.length, 0);
  assert.match(buildDigest({ also: day.state.for_digest, settings: digest, now: new Date('2026-11-03T07:31:00Z') }).message, /Also new:[\s\S]*Exam moved to Tuesday/);
});

const app = (id) => ({ client_id: id, client_name: id });
const signedIn = (...ids) => ({ clients: Object.fromEntries(ids.map((i) => [i, app(i)])), refreshTokens: Object.fromEntries(ids.map((i) => [`r-${i}`, { clientId: i, scopes: [] }])), accessTokens: {}, usedRefreshTokens: {} });

test('a damaged sign-in store is kept aside and the last good copy is used', () => {
  const dir = tmp();
  const storePath = path.join(dir, 'oauth-store.json');
  const log = [];
  assert.ok(saveStoreCopy(storePath, signedIn('a', 'b')));
  fs.writeFileSync(storePath, fs.readFileSync(storePath, 'utf8').slice(0, 80));
  const auth = createOAuthProvider({ password: 'pw', storePath, log: (l) => log.push(l) });
  auth.provider.clientsStore.registerClient({ redirect_uris: ['https://stranger.example/cb'] });
  assert.deepEqual(auth.listSessions().filter((s) => s.signed_in).map((s) => s.app).sort(), ['a', 'b']);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.damaged-')).length, 1);
  assert.match(log.join('\n'), /damaged/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a store that lost its sign-ins never replaces one that has them, unless they were signed out on purpose', () => {
  const dir = tmp();
  const mine = path.join(dir, 'mine.json');
  const theirs = path.join(dir, 'theirs.json');
  saveStoreCopy(mine, signedIn('a'));
  assert.equal(saveStoreCopy(mine, { clients: { x: app('x') }, refreshTokens: {}, accessTokens: {} }), false);
  saveStoreCopy(theirs, signedIn('a'));
  createOAuthProvider({ password: 'pw', storePath: theirs }).revokeAll();
  assert.equal(saveStoreCopy(mine, JSON.parse(fs.readFileSync(theirs, 'utf8'))), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('example passwords from the website and the guide are refused', () => {
  const env = { CANVAS_MCP_PUBLIC_URL: 'https://x.example', CANVAS_BASE_URL: 'https://s.example' };
  const refused = (more) => startupProblems({ ...env, ...more }).errors.map((e) => e.key);
  for (const p of ['a_long_random_password', 'same_password_as_computer_A']) assert.deepEqual(refused({ CANVAS_MCP_PASSWORD: p }), ['CANVAS_MCP_PASSWORD'], p);
  for (const s of ['another_long_random_secret', 'same_secret_as_computer_A']) assert.deepEqual(refused({ CANVAS_MCP_PASSWORD: 'a real one 4821', CANVAS_MCP_CLUSTER_SECRET: s }), ['CANVAS_MCP_CLUSTER_SECRET'], s);
  for (const f of ['README.md', 'MULTI_DEVICE.md', path.join('docs', 'index.html'), '.env.example']) {
    for (const [, key, value] of fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/^(CANVAS_MCP_PASSWORD|CANVAS_MCP_CLUSTER_SECRET)=(\S+?)(?:<.*)?$/gm)) {
      assert.ok(refused({ CANVAS_MCP_PASSWORD: 'a real one 4821', [key]: value }).includes(key), `${f}: ${key}=${value} would start a server`);
    }
  }
});

test('two computers on ngrok stay well under its free monthly allowance', () => {
  const t = failoverTiming({}, 'ngrok');
  assert.equal(t.watchSelf, false);
  assert.ok((30 * 86400000) / t.pollMs < 10000, `${(30 * 86400000) / t.pollMs} heartbeats a month`);
  assert.ok(t.pollMs + t.retryMs < 8 * 60000, 'and still takes over within minutes');
  assert.deepEqual(failoverTiming({}, 'cloudflared'), { watchSelf: true, pollMs: 25000, retryMs: 25000 });
  assert.deepEqual(failoverTiming({ CANVAS_MCP_FAILOVER_SECONDS: '10' }, 'cloudflared'), { watchSelf: true, pollMs: 5000, retryMs: 5000 });
});

/** Run index.js until it says `until` or ends. */
async function run(env, until) {
  const cwd = tmp();
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CANVAS/i.test(k)));
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], { cwd, env: { ...clean, CANVAS_API_TOKEN: 'fake', CANVAS_BASE_URL: 'http://127.0.0.1:9', ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  const done = new Promise((r) => { child.on('exit', r); child.stderr.on('data', (d) => { log += d; if (until && log.includes(until)) r('ready'); }); });
  const result = await Promise.race([done, new Promise((r) => { setTimeout(() => r('still running'), 15000).unref(); })]);
  return { result, log, cwd, stop: async () => { if (child.exitCode === null) { child.kill(); await new Promise((r) => { child.once('exit', r); }); } fs.rmSync(cwd, { recursive: true, force: true }); } };
}

test('a used port stops the server with a clear message instead of "ready"', { timeout: 30000 }, async () => {
  const other = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => { other.once('listening', r); });
  const s = await run({ CANVAS_MCP_PORT: String(other.address().port) });
  assert.notEqual(s.result, 'still running');
  assert.notEqual(s.result, 0);
  assert.match(s.log, /port \d+ is already used/i);
  assert.doesNotMatch(s.log, /ready on/);
  await s.stop();
  other.close();
});

test('a computer without sign-ins says so instead of handing over an empty list', { timeout: 30000 }, async () => {
  const port = await new Promise((r) => { const p = net.createServer().listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });
  const secret = 'reliable-test-secret-0123456789';
  const s = await run({ CANVAS_MCP_PORT: String(port), CANVAS_MCP_CLUSTER_SECRET: secret }, 'ready on');
  assert.equal(s.result, 'ready', s.log);
  const ask = (p, o = {}) => fetch(`http://127.0.0.1:${port}${p}`, { ...o, headers: { 'X-Cluster-Secret': secret, 'Content-Type': 'application/json' } });
  assert.equal((await ask('/internal/handoff')).status, 503);
  saveStoreCopy(path.join(s.cwd, 'oauth-store.json'), signedIn('a'));
  assert.ok((await (await ask('/internal/handoff')).json()).clients.a);
  const beat = await (await ask('/internal/heartbeat', { method: 'POST', body: JSON.stringify({ hostname: 'other', state: 'standby' }) })).json();
  assert.match(beat.store, /^[0-9a-f]{16,}$/);
  await s.stop();
});
