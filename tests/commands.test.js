// The commands people type when something is wrong: they say what is really going on, and don't get stuck.
// Temp folders, made-up values and servers on loopback only; nothing here touches a real startup service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCluster, clusterRequestOk } from '../cluster-auth.js';
import { runDoctor } from '../doctor.js';
import { readEnv, setEnvValues } from '../env-file.js';
import { removalReport } from '../service.js';
import { findTunnelProgram } from '../startup-check.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-cluster-secret-0123456789abcdef';
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CANVAS|NGROK)/i.test(k)));

function folder(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-commands-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (env) fs.writeFileSync(path.join(dir, '.env'), Object.entries({ CANVAS_MCP_CLUSTER_SECRET: SECRET, CANVAS_MCP_PORT: '9', ...env }).map(([k, v]) => `${k}=${v}\n`).join(''));
  return dir;
}
function cli(dir, args, input = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { cwd: dir, env: cleanEnv() });
    let out = '';
    const from = Date.now();
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out, ms: Date.now() - from }));
    child.stdin.end(input);
  });
}
async function site(t, answer) {
  const server = http.createServer(answer);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const crashed = (dir, more = {}) => {
  const { pid } = spawnSync(process.execPath, ['-e', '']); // a process that is gone
  fs.writeFileSync(path.join(dir, 'supervisor-state.json'), JSON.stringify({ state: 'active', since: new Date().toISOString(), pid, version: '1.6.0', tunnel: 'ngrok', ...more }));
};

test('after a crash, "stop", "takeover" and "status" know that nothing is running', { timeout: 40000 }, async (t) => {
  const dir = folder(t, { CANVAS_MCP_PUBLIC_URL: 'http://127.0.0.1:9' });
  crashed(dir);
  const stop = await cli(dir, ['stop']);
  assert.match(stop.out, /not running/);
  assert.ok(stop.ms < 8000, 'without waiting for it');
  assert.ok(!fs.existsSync(path.join(dir, 'stop.flag')));
  assert.match((await cli(dir, ['takeover'])).out, /isn't running/);
  assert.match((await cli(dir, ['status'])).out, /This computer: not running/);
});

const LIMIT = (_req, res) => { res.writeHead(403, { 'Content-Type': 'text/html', 'Ngrok-Error-Code': 'ERR_NGROK_727' }); res.end('<html>ERR_NGROK_727</html>'); };

async function doctor(dir, more = {}) {
  const lines = [];
  const { log } = console;
  console.log = (l) => lines.push(l);
  try { await runDoctor({ dir, version: '1', service: () => ({ installed: true, kind: 'x', name: 'x' }), network: async () => [], ...more }); } finally { console.log = log; }
  return lines.join('\n');
}

test('ngrok\'s monthly limit isn\'t blamed on the secret or the address', async (t) => {
  const url = await site(t, LIMIT);
  const dir = folder(t, { CANVAS_MCP_PUBLIC_URL: url });
  const { out } = await cli(dir, ['status']);
  assert.match(out, /this month/);
  assert.doesNotMatch(out, /must match/);
  const said = await doctor(dir);
  assert.match(said, /this month/);
  assert.doesNotMatch(said, /matches your tunnel/);
});

test('doctor reads the alert settings, and says when others can read the secrets', async (t) => {
  const dir = folder(t, { CANVAS_ALERTS_NTFY_TOPIC: 'x', CANVAS_ALERTS_QUIET: 'nights' });
  if (process.platform !== 'win32') fs.chmodSync(path.join(dir, '.env'), 0o644);
  const said = await doctor(dir);
  assert.match(said, /CANVAS_ALERTS_QUIET is "nights"/);
  if (process.platform !== 'win32') assert.match(said, /Other accounts[^\n]*\.env/);
});

test('"init" makes a settings file only you can read', async (t) => {
  const dir = folder(t, null);
  await cli(dir, ['init']);
  assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), /CANVAS_API_TOKEN/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o077, 0);
});

test('"logs" opens the log the server really writes', async (t) => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, 'other.log'), 'hello from the other log\n');
  crashed(dir, { log_file: path.join(dir, 'other.log') });
  assert.match((await cli(dir, ['logs'])).out, /hello from the other log/);
  fs.rmSync(path.join(dir, 'other.log'));
  assert.match((await cli(dir, ['logs'])).out, /other\.log/);
});

test('"rotate-password --password" asks for it and never shows it', async (t) => {
  const dir = folder(t, { CANVAS_MCP_PUBLIC_URL: 'http://127.0.0.1:9', CANVAS_MCP_PASSWORD: 'old-password-123' });
  const { out } = await cli(dir, ['rotate-password', '--password'], 'my very own "pass" word\n');
  assert.equal(readEnv(path.join(dir, '.env')).CANVAS_MCP_PASSWORD, 'my very own "pass" word');
  assert.doesNotMatch(out, /very own/);
  assert.match(out, /restart[^]*sign-out-all/i, 'first restart, then sign everyone out');
});

test('.env takes any value it can give back, refuses the rest, and keeps three old copies', (t) => {
  const dir = folder(t);
  const file = path.join(dir, '.env');
  for (const v of ['say "hi" to canvas', 'back\\new\\road', 'it\'s "both"', '#start', 'plain', ' edges ']) {
    setEnvValues(file, { CANVAS_MCP_PASSWORD: v });
    assert.equal(readEnv(file).CANVAS_MCP_PASSWORD, v);
  }
  assert.throws(() => setEnvValues(file, { CANVAS_MCP_PASSWORD: '\'"` #' }), /can't be saved/);
  assert.equal(readEnv(file).CANVAS_MCP_PASSWORD, ' edges ');
  fs.writeFileSync(path.join(dir, '.env.backup-mine'), 'kept');
  for (let day = 1; day <= 5; day++) setEnvValues(file, { A: String(day) }, new Date(Date.UTC(2030, 0, day)));
  const copies = fs.readdirSync(dir).filter((f) => f.startsWith('.env.backup-')).sort();
  assert.deepEqual(copies, ['.env.backup-20300103-000000', '.env.backup-20300104-000000', '.env.backup-20300105-000000', '.env.backup-mine']);
});

test('removing the startup service says what really happened', () => {
  assert.match(removalReport({ had: true, removed: true }), /^Removed/);
  assert.match(removalReport({ had: false, removed: false }), /no startup service/);
  const refused = removalReport({ had: true, removed: false, platform: 'win32', name: 'CanvasSupervisor' });
  assert.match(refused, /still there/);
  assert.match(refused, /Task Scheduler[^]*CanvasSupervisor/);
});

test('ngrok from the Microsoft Store is found', () => {
  const alias = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\ngrok.exe';
  assert.equal(findTunnelProgram('ngrok', { env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, platform: 'win32', exists: (f) => f === alias, home: 'C:\\Users\\a' }).path, alias);
});

test('the cluster secret stays home: calls are signed, and only an older computer gets the old kind', async (t) => {
  const seen = [];
  const answer = (check) => (req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push(req.headers); check(req, res, body); });
  };
  const ok = (req, body, now) => clusterRequestOk({ secret: SECRET, headers: req.headers, method: req.method, path: req.url, body, now });
  let clock = 0;
  const now = await site(t, answer((req, res, body) => {
    res.setHeader('X-Cluster-Time', Date.now() + clock);
    res.statusCode = ok(req, body, Date.now() + clock) ? 200 : 403;
    res.end('{}');
  }));
  assert.equal((await callCluster(now, SECRET, '/internal/step-down', { method: 'POST', body: { a: 1 } })).status, 200);
  clock = 3600000;
  assert.equal((await callCluster(now, SECRET, '/internal/whoami')).status, 200, 'also when a clock is an hour off');
  assert.equal((await callCluster(now, 'a-wrong-secret-0123456789', '/internal/whoami')).status, 403);
  assert.ok(seen.every((h) => !h['x-cluster-secret'] && !JSON.stringify(h).includes(SECRET)));

  const old = await site(t, answer((req, res) => { res.statusCode = req.headers['x-cluster-secret'] === SECRET ? 200 : 403; res.end(res.statusCode === 403 ? '{"error":"forbidden"}' : '{}'); }));
  assert.equal((await callCluster(old, SECRET, '/internal/whoami')).status, 200, 'version 1.5 and older');
  seen.length = 0;
  const stranger = await site(t, answer((_req, res) => { res.statusCode = 403; res.end('<html>no</html>'); }));
  await callCluster(stranger, SECRET, '/internal/whoami');
  const moved = await site(t, answer((_req, res) => { res.writeHead(302, { Location: stranger }); res.end(); }));
  await assert.rejects(callCluster(moved, SECRET, '/internal/whoami'));
  assert.ok(seen.length === 2 && seen.every((h) => !h['x-cluster-secret']), 'nobody else ever gets it, and redirects are not followed');
});

test('a signed call can\'t be changed or kept for later', () => {
  const sent = {};
  return callCluster('http://x', SECRET, '/internal/a', { method: 'POST', body: { a: 1 }, fetchImpl: async (_u, o) => { Object.assign(sent, o); return new Response('{}'); } }).then(() => {
    const headers = Object.fromEntries(Object.entries(sent.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const good = { secret: SECRET, headers, method: 'POST', path: '/internal/a', body: '{"a":1}', now: Number(headers['x-cluster-time']) };
    assert.equal(clusterRequestOk(good), true);
    for (const change of [{ body: '{"a":2}' }, { path: '/internal/b' }, { method: 'GET' }, { secret: '' }, { now: good.now + 6 * 60000 }]) assert.equal(clusterRequestOk({ ...good, ...change }), false, JSON.stringify(change));
  });
});

test('the commands that ask the serving computer, against a real one', { timeout: 60000 }, async (t) => {
  const port = await new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const dir = folder(t, { CANVAS_MCP_PORT: String(port), CANVAS_MCP_PUBLIC_URL: `http://127.0.0.1:${port}`, CANVAS_MCP_PASSWORD: 'a-long-test-password', CANVAS_API_TOKEN: 'fake-token', CANVAS_BASE_URL: 'http://127.0.0.1:9' });
  const store = path.join(dir, 'oauth-store.json');
  const app = (name) => ({ client_id: name, client_name: name, redirect_uris: ['https://claude.ai/x'], last_used_at: new Date().toISOString() });
  fs.writeFileSync(store, JSON.stringify({ clients: { one: app('one'), two: app('two') }, refreshTokens: { a: { clientId: 'one', scopes: [] }, b: { clientId: 'two', scopes: [] } }, accessTokens: {} }));
  const server = spawn(process.execPath, [path.join(ROOT, 'cli.js'), 'serve'], { cwd: dir, env: cleanEnv() });
  const gone = new Promise((r) => { server.once('exit', r); });
  try {
    await new Promise((resolve, reject) => { server.stderr.on('data', (d) => { if (/ready on/.test(d)) resolve(); }); gone.then(() => reject(new Error('it ended'))); });
    const [status, cluster, sessions] = await Promise.all([cli(dir, ['status']), cli(dir, ['cluster']), cli(dir, ['sessions'])]);
    assert.match(status.out, /Local server: running, \d+ tools/);
    assert.match(status.out, /Signed-in apps: (one, two|two, one)/);
    assert.match(cluster.out, new RegExp(`● ${os.hostname()}  serving`));
    assert.match(sessions.out, /● one .*id one/);
    assert.match((await cli(dir, ['sessions', 'sign-out', 'one'])).out, /Signed out\./);
    assert.doesNotMatch((await cli(dir, ['sessions'])).out, /● one/);
    assert.match((await cli(dir, ['sessions', 'sign-out-all'])).out, /Signed out 1 app/);
    assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')).refreshTokens, {});
  } finally { server.kill(); await gone; }
});

test('two-factor codes are turned on and off in .env', async (t) => {
  const dir = folder(t);
  const secret = () => readEnv(path.join(dir, '.env')).CANVAS_MCP_TOTP_SECRET;
  const { out } = await cli(dir, ['totp-setup']);
  assert.match(secret(), /^[A-Z2-7]{16,}$/);
  assert.ok(out.includes(secret()) && /otpauth:\/\//.test(out), 'shown once, to put in the phone');
  await cli(dir, ['totp-off']);
  assert.equal(secret() || '', '');
});

test('"stop" and "takeover" reach a supervisor that is running', { timeout: 30000 }, async (t) => {
  const dir = folder(t);
  const say = (state) => fs.writeFileSync(path.join(dir, 'supervisor-state.json'), JSON.stringify({ state, since: new Date().toISOString(), pid: process.pid, version: '1', tunnel: 'ngrok' }));
  say('active');
  assert.match((await cli(dir, ['takeover'])).out, /already the one serving/);
  say('standby');
  await cli(dir, ['takeover']);
  assert.ok(fs.existsSync(path.join(dir, 'takeover.flag')));
  const watch = setInterval(() => { if (fs.existsSync(path.join(dir, 'stop.flag'))) say('stopped'); }, 100);
  try { assert.match((await cli(dir, ['stop'])).out, /Stopped\./); } finally { clearInterval(watch); }
});

test('doctor finds nothing wrong with a good setup', async (t) => {
  const site_ = await site(t, (q, res) => res.end(JSON.stringify(q.url.includes('tokens') ? [] : { ok: true, tools: 242, id: '1', name: 'Alex' })));
  const port = new URL(site_).port;
  const dir = folder(t, { CANVAS_API_TOKEN: 'fake', CANVAS_BASE_URL: site_, CANVAS_MCP_PUBLIC_URL: site_, CANVAS_MCP_PASSWORD: 'a-long-test-password', CANVAS_MCP_PORT: port, CANVAS_MCP_TUNNEL: 'none' });
  const said = await doctor(dir);
  assert.match(said, /as Alex/);
  assert.match(said, /reachable from anywhere/);
  assert.match(said, /Everything looks good/);
  assert.match(await doctor(dir, { service: () => ({ installed: false, kind: 'x' }) }), /1 problem found/);
});
