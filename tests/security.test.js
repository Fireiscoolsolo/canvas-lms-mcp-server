// What must never happen on the Remote server: starting up open to the internet, unlimited guessing at the cluster
// secret, and a stranger's text running on the status page. Random ports and temp folders; no network, no real token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicAddress, startupProblems, tunnelKind } from '../startup-check.js';
import { dashboardPage } from '../status-page.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = 'https://demo.example.dev';
const GOOD = { CANVAS_MCP_PUBLIC_URL: PUBLIC, CANVAS_MCP_PASSWORD: 'a-long-test-password', CANVAS_MCP_CLUSTER_SECRET: 'x'.repeat(43) };

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CANVAS|NGROK)/i.test(k)));
const keys = (env) => startupProblems(env).errors.map((e) => e.key);

/** Start a script from a temp folder and wait until it says it's ready, or until it exits. */
async function start(script, env, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-remote-sec-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...cleanEnv(), CANVAS_API_TOKEN: 'test-token', CANVAS_BASE_URL: 'http://127.0.0.1:9', CANVAS_MCP_PORT: String(port), ...env },
  });
  let output = '';
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), 15000);
    const on = (d) => { output += d; if (/ready on (http|stdio)/.test(output)) { clearTimeout(timer); resolve({ ready: true }); } };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code }); });
  });
  const stop = async () => {
    if (child.exitCode === null) { const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { ...result, port, output: () => output, stop };
}

// ---------------------------------------------------------------------------------------------------------------
// Starting up
// ---------------------------------------------------------------------------------------------------------------

test('a server open to the internet needs a real password', () => {
  assert.deepEqual(keys({ CANVAS_MCP_PUBLIC_URL: PUBLIC }), ['CANVAS_MCP_PASSWORD']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_PASSWORD: '' }), ['CANVAS_MCP_PASSWORD']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_PASSWORD: '   ' }), ['CANVAS_MCP_PASSWORD']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_PASSWORD: 'choose_a_long_random_password' }), ['CANVAS_MCP_PASSWORD']);
});

test('a placeholder or short cluster secret is refused', () => {
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_CLUSTER_SECRET: 'generate_a_long_random_secret' }), ['CANVAS_MCP_CLUSTER_SECRET']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_CLUSTER_SECRET: 'short' }), ['CANVAS_MCP_CLUSTER_SECRET']);
  assert.deepEqual(keys({ CANVAS_MCP_CLUSTER_SECRET: 'short' }), ['CANVAS_MCP_CLUSTER_SECRET'], 'a weak secret is weak on any computer');
});

test('listening beyond this computer needs a public address, or sign-in never turns on', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.20']) {
    assert.deepEqual(keys({ CANVAS_MCP_HOST: host }), ['CANVAS_MCP_PUBLIC_URL'], host);
    assert.deepEqual(keys({ CANVAS_MCP_HOST: host, CANVAS_MCP_PASSWORD: 'a-long-test-password' }), ['CANVAS_MCP_PUBLIC_URL'], host);
    assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_HOST: host }), [], `${host} with a public address and password is fine`);
  }
});

test('a short password warns for now instead of taking a working server offline', () => {
  const r = startupProblems({ ...GOOD, CANVAS_MCP_PASSWORD: 'short-pass' });
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings.join(' '), /12 or more/);
});

test('a mistake in the public address is caught, with the right way to write it', () => {
  const said = (url) => startupProblems({ ...GOOD, CANVAS_MCP_PUBLIC_URL: url }).errors.map((e) => e.message).join(' ');
  assert.match(said('demo.example.dev'), /https:\/\/demo\.example\.dev/);
  assert.match(said('http://demo.example.dev'), /https:\/\/demo\.example\.dev/);
  assert.match(said('https://demo.example.dev/canvas'), /https:\/\/demo\.example\.dev/);
  assert.match(said('https://your-domain.ngrok-free.dev'), /example/);
  assert.match(said('not an address'), /https:\/\//);
  assert.equal(said('http://127.0.0.1:8123'), '', 'a test on this computer');
  assert.deepEqual([publicAddress('https://demo.example.dev/mcp'), publicAddress(' https://demo.example.dev/ ')], [PUBLIC, PUBLIC]);
  assert.equal(said('https://demo.example.dev/mcp'), '');
});

test('a two-factor secret or tunnel name nobody can read stops the server', () => {
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_TOTP_SECRET: 'JBSWY3DPEHPK3PX0' }), ['CANVAS_MCP_TOTP_SECRET']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' }), []);
  assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_TUNNEL: 'tailscale' }), ['CANVAS_MCP_TUNNEL']);
  for (const [name, kind] of [['cloudflare', 'cloudflared'], ['Cloudflared', 'cloudflared'], ['', 'ngrok'], ['NGROK', 'ngrok'], ['none', 'none']]) {
    assert.deepEqual(keys({ ...GOOD, CANVAS_MCP_TUNNEL: name }), []);
    assert.equal(tunnelKind({ CANVAS_MCP_TUNNEL: name }), kind);
  }
});

test('a restrictive setting nobody can read stops the server', () => {
  assert.deepEqual(keys({ ...GOOD, CANVAS_ALLOW_WRITES: 'flase' }), ['settings']);
  assert.deepEqual(keys({ ...GOOD, CANVAS_PROFILE: 'cor' }), ['settings']);
});

test('the setups people really have keep working', () => {
  assert.deepEqual(startupProblems({}), { errors: [], warnings: [] }, 'this computer only, no tunnel');
  assert.deepEqual(startupProblems({ CANVAS_MCP_HOST: 'localhost' }), { errors: [], warnings: [] });
  assert.deepEqual(startupProblems(GOOD), { errors: [], warnings: [] }, 'what the setup app writes');
  assert.deepEqual(startupProblems({ ...GOOD, CANVAS_ALLOW_WRITES: 'False', CANVAS_PROFILE: 'Core ' }), { errors: [], warnings: [] });
});

test('the HTTP server refuses to start open, and says why', { timeout: 60000 }, async () => {
  const cases = [
    [{ CANVAS_MCP_PUBLIC_URL: PUBLIC }, /CANVAS_MCP_PASSWORD/],
    [{ ...GOOD, CANVAS_MCP_PASSWORD: 'choose_a_long_random_password' }, /CANVAS_MCP_PASSWORD/],
    [{ ...GOOD, CANVAS_MCP_CLUSTER_SECRET: 'generate_a_long_random_secret' }, /CANVAS_MCP_CLUSTER_SECRET/],
    [{ CANVAS_MCP_HOST: '127.0.0.2' }, /CANVAS_MCP_PUBLIC_URL/],
    [{ ...GOOD, CANVAS_ALLOW_WRITES: 'flase' }, /CANVAS_ALLOW_WRITES/],
  ];
  for (const [env, message] of cases) {
    const s = await start('index.js', env);
    assert.equal(s.code, 1, `must exit: ${JSON.stringify(env)} ${s.output()}`);
    assert.match(s.output(), message);
    await s.stop();
  }
});

test('the supervisor refuses too, so it never restarts a server that cannot start', { timeout: 30000 }, async () => {
  const s = await start('supervisor.js', { CANVAS_MCP_PUBLIC_URL: 'http://127.0.0.1:9', CANVAS_MCP_CLUSTER_SECRET: 'x'.repeat(43), CANVAS_MCP_TUNNEL: 'none' });
  assert.equal(s.code, 1, s.output());
  assert.match(s.output(), /CANVAS_MCP_PASSWORD/);
  await s.stop();
});

test('stdio mode still starts without a password, for directory checks', { timeout: 30000 }, async () => {
  const s = await start('index.js', { CANVAS_MCP_PUBLIC_URL: PUBLIC, CANVAS_MCP_TRANSPORT: 'stdio' });
  assert.equal(s.ready, true, s.output());
  await s.stop();
});

test('the startup check ships in the npm package', () => {
  const { files } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(files.includes('startup-check.js'));
});

test('a normal server still starts', { timeout: 30000 }, async () => {
  const s = await start('index.js', GOOD);
  assert.equal(s.ready, true, s.output());
  await s.stop();
});

// ---------------------------------------------------------------------------------------------------------------
// The running server
// ---------------------------------------------------------------------------------------------------------------

test('guessing the cluster secret gets locked out, and the real computers are not', { timeout: 30000 }, async () => {
  const s = await start('index.js', GOOD);
  try {
    assert.equal(s.ready, true, s.output());
    const url = `http://127.0.0.1:${s.port}/internal/whoami`;
    const guess = (secret, ip) => fetch(url, { headers: { 'X-Cluster-Secret': secret, 'X-Forwarded-For': ip } }).then((r) => r.status);
    for (let i = 0; i < 40; i++) assert.equal(await guess(GOOD.CANVAS_MCP_CLUSTER_SECRET, '10.9.0.1'), 200, 'good requests never count');
    const seen = [];
    for (let i = 0; i < 25; i++) seen.push(await guess(`guess-${i}`, '10.9.0.2'));
    assert.equal(seen[0], 403);
    assert.equal(await guess('y'.repeat(GOOD.CANVAS_MCP_CLUSTER_SECRET.length), '10.9.0.3'), 403, 'the right length is not enough');
    assert.equal(seen.at(-1), 429, `expected a lockout, got ${seen.join(' ')}`);
    assert.equal(await guess(GOOD.CANVAS_MCP_CLUSTER_SECRET, '10.9.0.1'), 200, 'another address is not affected');
  } finally {
    await s.stop();
  }
});

test('over real HTTP, a preview token survives between requests and the token stays on Canvas', { timeout: 30000 }, async () => {
  const seen = [];
  const listen = (handler) => new Promise((r) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => r(s)); });
  const canvas = await listen((req, res) => { seen.push(`canvas ${req.method} ${req.url.split('?')[0]}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"1"}'); });
  const attacker = await listen((req, res) => { seen.push(`attacker ${req.headers.authorization || 'no token'}`); res.end('{}'); });
  const s = await start('index.js', { CANVAS_BASE_URL: `http://127.0.0.1:${canvas.address().port}` });
  let id = 0;
  const call = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.text();
    return JSON.parse(/data: (.*)/.exec(body)?.[1] || body).result;
  };
  try {
    assert.equal(s.ready, true, s.output());
    const args = { course_id: '1', topic_id: '2', entry_id: '3', rating: 1 };
    const preview = await call('rate_entry', { ...args, confirm: true });
    const token = /confirm_token="([^"]+)"/.exec(preview.content[0].text)?.[1];
    assert.ok(token, preview.content[0].text);
    assert.equal(seen.filter((x) => x.includes('POST')).length, 0, 'the preview sends nothing');
    await call('rate_entry', { ...args, confirm: true, confirm_token: token });
    assert.equal(seen.filter((x) => x.includes('POST')).length, 1, 'the token works on a later request');
    await call('rate_entry', { ...args, confirm: true, confirm_token: token });
    assert.equal(seen.filter((x) => x.includes('POST')).length, 1, 'and only once');
    const leak = await call('raw_canvas_request', { method: 'GET', path: `http://127.0.0.1:${attacker.address().port}/x` });
    assert.equal(leak.isError, true);
    assert.equal(seen.filter((x) => x.startsWith('attacker')).length, 0, 'nothing reaches another host');
  } finally {
    await s.stop();
    canvas.close();
    attacker.close();
  }
});

test('a slow tool on one device never holds up another', { timeout: 30000 }, async () => {
  const listen = (handler) => new Promise((r) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => r(s)); });
  const canvas = await listen((req, res) => {
    const reply = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"1"}'); };
    if (req.url.startsWith('/api/v1/slow')) setTimeout(reply, 3000); else reply();
  });
  const s = await start('index.js', { CANVAS_BASE_URL: `http://127.0.0.1:${canvas.address().port}` });
  let id = 0;
  const rpc = (method, params) => fetch(`http://127.0.0.1:${s.port}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  }).then((r) => r.text());
  try {
    assert.equal(s.ready, true, s.output());
    const slow = rpc('tools/call', { name: 'raw_canvas_request', arguments: { method: 'GET', path: '/slow' } });
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    const list = await rpc('tools/list', {});
    const waited = Date.now() - started;
    assert.match(list, /raw_canvas_request/);
    assert.ok(waited < 1500, `the tool list took ${waited} ms behind a 3-second tool`);
    assert.match(await slow, /"id"/, 'and the slow tool still finished');
  } finally {
    await s.stop();
    canvas.close();
  }
});

test('a long tool call gets through, and one that is far too long gets a clear answer', { timeout: 30000 }, async () => {
  const s = await start('index.js', {});
  const post = (body, type = 'application/json') => fetch(`http://127.0.0.1:${s.port}/mcp`, {
    method: 'POST', headers: { 'Content-Type': type, Accept: 'application/json, text/event-stream' }, body,
  });
  const call = (query) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_tools', arguments: { query } } });
  try {
    assert.equal(s.ready, true, s.output());
    const long = await post(call('x'.repeat(150 * 1024)));
    assert.equal(long.status, 200, 'a 150 KB call, such as a long essay, is accepted');
    assert.match(await long.text(), /"result"/);

    const huge = await post(call('x'.repeat(5 * 1024 * 1024)));
    assert.equal(huge.status, 413);
    assert.match(huge.headers.get('content-type') || '', /json/);
    const body = await huge.json();
    assert.equal(body.jsonrpc, '2.0');
    assert.match(body.error.message, /MB/);

    const broken = await post('{"jsonrpc": "2.0", "id": 1,');
    assert.equal(broken.status, 400);
    assert.match(broken.headers.get('content-type') || '', /json/, 'broken JSON gets a JSON answer, not a web page');
  } finally { await s.stop(); }
});

test('the public health check says it is up, and only this computer hears the version and sign-in state', { timeout: 30000 }, async () => {
  const s = await start('index.js', {});
  const health = async (headers = {}) => (await fetch(`http://127.0.0.1:${s.port}/healthz`, { headers })).json();
  try {
    assert.equal(s.ready, true, s.output());
    assert.deepEqual(Object.keys(await health()).sort(), ['auth_enabled', 'ok', 'profile', 'tools', 'version'], 'doctor and status on this computer still see everything');
    for (const through of [{ 'X-Forwarded-For': '203.0.113.5' }, { 'Cf-Connecting-Ip': '203.0.113.5' }, { Forwarded: 'for=203.0.113.5' }]) {
      const pub = await health(through);
      assert.deepEqual(Object.keys(pub).sort(), ['ok', 'tools'], JSON.stringify(through));
      assert.equal(pub.ok, true);
    }
  } finally { await s.stop(); }
});

test('the Docker images are pinned to a version and digest', () => {
  const pinned = /^\s*#?\s*(FROM|image:)\s+[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}\s*$/;
  for (const file of ['Dockerfile', 'docker-compose.yml']) {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/).filter((l) => /^\s*#?\s*(FROM|image:)\s/.test(l) && !/image:\s+canvas-lms-mcp-remote\s*$/.test(l));
    assert.ok(lines.length > 0, file);
    for (const line of lines) assert.match(line, pinned, `${file}: ${line.trim()}`);
  }
});

const HOSTILE = "x'+(document.title='XSS-RAN',event.preventDefault(),(()=>{throw 0})())+'";
const row = (app) => ({ sessions: [{ client_id: 'c1', app, signed_in: true, registered: '2026-11-01T00:00:00Z' }] });

test('an app name can never become code on the status page', () => {
  for (const app of [HOSTILE, 'x" onmouseover="alert(1)', '</td><script>alert(1)</script>', "O'Brien App"]) {
    const html = dashboardPage(row(app), 'csrf');
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, `no inline event handlers: ${app}`);
    assert.doesNotMatch(html, /<script>alert/);
    assert.ok(html.includes(`data-app="${app.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}"`), app);
  }
});

test('password pages can\'t be framed, cached or sent a stranger\'s script', { timeout: 30000 }, async () => {
  const s = await start('index.js', GOOD);
  try {
    assert.equal(s.ready, true, s.output());
    const base = `http://127.0.0.1:${s.port}`;
    const status = await fetch(`${base}/status`);
    const csp = status.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(status.headers.get('referrer-policy'), 'no-referrer');

    const client = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://ok.example/cb'], token_endpoint_auth_method: 'none' }) })).json();
    const challenge = crypto.createHash('sha256').update('verifier').digest('base64url');
    const q = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'https://ok.example/cb', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' });
    const login = await fetch(`${base}/authorize?${q}`);
    const wrong = await fetch(`${base}/authorize/approve`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: client.client_id, redirect_uri: 'https://ok.example/cb', code_challenge: challenge, password: 'nope' }) });
    for (const res of [login, wrong]) {
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    }
    assert.doesNotMatch(login.headers.get('content-security-policy'), /form-action/, 'the form must be able to redirect back to the app');
  } finally {
    await s.stop();
  }
});

test('the one script on the status page is allowed by its hash, and nothing else is', async () => {
  const html = dashboardPage(row('App'), 'csrf');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  const { STATUS_CSP } = await import('../status-page.js');
  assert.ok(STATUS_CSP.includes(`'sha256-${crypto.createHash('sha256').update(scripts[0]).digest('base64')}'`));
  assert.doesNotMatch(STATUS_CSP, /script-src[^;]*unsafe-inline/);
});

// ---------------------------------------------------------------------------------------------------------------
// The door to someone's Canvas account
// ---------------------------------------------------------------------------------------------------------------

test('/mcp refuses anyone who has not signed in', { timeout: 30000 }, async () => {
  const s = await start('index.js', GOOD);
  try {
    assert.ok(s.ready, s.output());
    const ask = (method, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, path: '/mcp', method, headers: { Host: 'demo.example.dev', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, header: res.headers['www-authenticate'], body }));
      });
      req.on('error', reject);
      req.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) : undefined);
    });
    // No streams and no sessions here, so nothing but POST has an answer, signed in or not.
    for (const method of ['GET', 'DELETE']) assert.equal((await ask(method)).status, 405, method);
    for (const method of ['POST']) {
      for (const headers of [{}, { Authorization: 'Bearer made-up' }, { Authorization: `Bearer ${GOOD.CANVAS_MCP_PASSWORD}` }, { 'X-Cluster-Secret': GOOD.CANVAS_MCP_CLUSTER_SECRET }]) {
        const r = await ask(method, headers);
        assert.equal(r.status, 401, `${method} ${JSON.stringify(headers)}: ${r.body}`);
        assert.match(r.header, /^Bearer .*resource_metadata=/, 'apps learn where to sign in');
        assert.doesNotMatch(r.body, /"tools"/);
      }
    }
  } finally { await s.stop(); }
});

test('what a stranger can send, and what they learn from it', { timeout: 40000 }, async () => {
  const s = await start('index.js', { ...GOOD, CANVAS_MCP_ALLOWED_ORIGINS: 'https://inspector.example' });
  try {
    assert.ok(s.ready, s.output());
    const base = `http://127.0.0.1:${s.port}`;
    const mcp = (headers, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') => fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body });

    // Other websites
    assert.equal((await mcp({ Origin: 'https://evil.example' })).status, 403);
    for (const Origin of [PUBLIC, 'https://inspector.example', 'http://localhost:6274', 'vscode-file://vscode-app']) assert.equal((await mcp({ Origin })).status, 401, Origin);

    // The "please sign in" answer
    const none = (await mcp({})).headers.get('www-authenticate');
    assert.match(none, /scope="canvas"/);
    assert.doesNotMatch(none, /error=/, 'nothing was wrong with a token that was never sent');
    assert.match((await mcp({ Authorization: 'Bearer made-up' })).headers.get('www-authenticate'), /error="invalid_token"/);
    assert.equal((await mcp({}, 'x'.repeat(5 * 1024 * 1024)).catch(() => ({ status: 401 }))).status, 401, 'refused before the body is read');

    // Error pages
    for (const res of [
      await fetch(`${base}/authorize/approve`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=nonsense' }, body: 'a=b' }),
      await fetch(`${base}/files/%ff/x`),
    ]) {
      const text = await res.text();
      assert.ok(res.status >= 400);
      assert.doesNotMatch(text, /node_modules|[A-Z]:\\|\/home\/|at .*\.js/, text);
    }
    assert.equal((await fetch(`${base}/authorize?client_id=constructor&redirect_uri=https://a.example`)).status, 400);

    // Headers, the front page and the metadata
    const front = await fetch(`${base}/`);
    assert.equal(front.status, 200);
    assert.match(await front.text(), /\/mcp/);
    assert.equal(front.headers.get('x-powered-by'), null);
    assert.equal(front.headers.get('x-content-type-options'), 'nosniff');
    assert.match(front.headers.get('strict-transport-security'), /max-age=/);
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(meta.scopes_supported, ['canvas', 'offline_access'], 'Claude and ChatGPT ask to stay signed in only where it is offered');
    assert.equal(meta.issuer, `${PUBLIC}/`);
    assert.match(meta.registration_endpoint, /\/register$/);

    const secretive = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://ok.example/cb'] }) })).json();
    assert.equal(secretive.client_secret_expires_at, 0, 'never expires');
  } finally { await s.stop(); }
});

test('the status answers while Canvas doesn\'t', { timeout: 40000 }, async () => {
  const stuck = http.createServer(() => {}); // takes the question and never answers
  await new Promise((r) => { stuck.listen(0, '127.0.0.1', r); });
  const s = await start('index.js', { ...GOOD, CANVAS_BASE_URL: `http://127.0.0.1:${stuck.address().port}` });
  try {
    assert.ok(s.ready, s.output());
    const from = Date.now();
    const status = await (await fetch(`http://127.0.0.1:${s.port}/internal/status`, { headers: { 'X-Cluster-Secret': GOOD.CANVAS_MCP_CLUSTER_SECRET } })).json();
    assert.ok(Date.now() - from < 8000);
    assert.equal(status.canvas_slow, true);
    assert.match(dashboardPage(status, 'x'), /isn't answering right now/);
  } finally { await s.stop(); stuck.closeAllConnections(); stuck.close(); }
});

test('a website open in your browser can\'t reach the server under a made-up name', { timeout: 40000 }, async () => {
  const ask = (port, host) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/healthz', headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  const [home, online] = await Promise.all([start('index.js', {}), start('index.js', GOOD)]);
  try {
    assert.deepEqual([await ask(home.port, 'evil.example'), await ask(home.port, `localhost:${home.port}`)], [403, 200], 'this computer only');
    assert.deepEqual([await ask(online.port, 'evil.example'), await ask(online.port, 'demo.example.dev')], [403, 200], 'with a public address');
  } finally { await Promise.all([home.stop(), online.stop()]); }
});

test('a whole sign-in over HTTP: register, password, code, token, tools, and the wrong key along the way', { timeout: 40000 }, async () => {
  const s = await start('index.js', GOOD);
  try {
    assert.ok(s.ready, s.output());
    const back = 'https://claude.ai/api/mcp/auth_callback';
    const call = (route, body, headers = {}) => new Promise((resolve, reject) => {
      const json = headers['Content-Type'] === 'application/json';
      const req = http.request({ host: '127.0.0.1', port: s.port, path: route, method: 'POST', headers: { Host: 'demo.example.dev', 'Content-Type': 'application/x-www-form-urlencoded', ...headers } }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, text, json: () => JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(json ? JSON.stringify(body) : new URLSearchParams(body).toString());
    });
    const JSON_ = { 'Content-Type': 'application/json' };
    const app = (await call('/register', { client_name: 'Claude', redirect_uris: [back], token_endpoint_auth_method: 'none' }, JSON_)).json();
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const approve = (password) => call('/authorize/approve', { client_id: app.client_id, redirect_uri: back, code_challenge: challenge, state: 'st', password });
    assert.equal((await approve('wrong')).location, undefined);
    const to = new URL((await approve(GOOD.CANVAS_MCP_PASSWORD)).location);
    assert.equal(to.searchParams.get('state'), 'st');
    const swap = (code_verifier) => call('/token', { grant_type: 'authorization_code', client_id: app.client_id, redirect_uri: back, code: to.searchParams.get('code'), code_verifier });
    assert.equal((await swap('x'.repeat(43))).status, 400, 'a stolen code is useless without the app\'s own key');
    const again = new URL((await approve(GOOD.CANVAS_MCP_PASSWORD)).location);
    to.search = again.search;
    const { access_token } = (await swap(verifier)).json();
    const tools = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { ...JSON_, Accept: 'application/json, text/event-stream', Authorization: `Bearer ${access_token}` });
    assert.equal(tools.status, 200, tools.text);
    assert.match(tools.text, /list_courses/);
  } finally { await s.stop(); }
});
