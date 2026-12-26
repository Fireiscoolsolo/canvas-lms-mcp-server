// What happens when the connection, the settings or the question isn't perfect: say what is wrong, quickly, and never
// give an old answer, a wrong list or the token itself. Made-up data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanvasClient, networkError } from '../../core/canvas-client.js';
import { readConfig, resolveToken } from '../../core/config.js';
import { connect, BASE } from './fake-canvas.js';

const text = (r) => r.content?.map((c) => c.text || '').join('\n') || '';

const client = (fetchImpl, more = {}) => new CanvasClient({ api: `${BASE}/api/v1`, base: BASE, token: 't', ttl: 60000, fetchImpl, ...more });
const json = (body) => new Response(JSON.stringify(body), { status: 200 });
const failure = (code, message = code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });
/** An answer whose connection drops after the first few characters. */
const cutOff = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[{"id":')); c.error(new TypeError('terminated')); } }), { status: 200 });

test('a read that was waiting when a change started never leaves the old answer behind', async () => {
  let grade = 'before';
  const c = client(async (_u, o) => { if (o.method === 'PUT') { grade = 'after'; return json({}); } return json({ grade }); });
  await Promise.all([c.get('/x'), c.put('/x', {})]);
  assert.equal((await c.get('/x')).grade, 'after');
});

test('a read Canvas never answers is not asked again, and does not hold up the others', async () => {
  let asked = 0;
  const c = client((u, o) => { if (!String(u).includes('slow')) return Promise.resolve(json({ ok: 1 })); asked++; return new Promise((_r, no) => { o.signal.addEventListener('abort', () => no(o.signal.reason)); }); }, { timeoutMs: 80 });
  const slow = c.get('/slow').catch((e) => e);
  assert.equal((await c.get('/fast')).ok, 1);
  assert.equal((await slow).code, 'TIMEOUT');
  assert.equal(asked, 1);
});

test('an answer that breaks off is asked for again, but a change is not repeated', async () => {
  let n = 0;
  const flaky = client(async () => (++n === 1 ? cutOff() : json([{ id: '1' }])));
  assert.deepEqual(await flaky.get('/x'), [{ id: '1' }]);
  let sent = 0;
  const e = await client(async () => { sent++; return cutOff(); }).post('/x', {}).catch((x) => x);
  assert.equal(sent, 1);
  assert.match(e.message, /may have gone through/i);
});

test('mistakes that waiting can\'t fix fail at once and say what to change', async () => {
  for (const [code, say] of [['ENOTFOUND', /address.*spelled|spelling/i], ['SELF_SIGNED_CERT_IN_CHAIN', /certificate/i], ['CERT_HAS_EXPIRED', /certificate/i]]) {
    let n = 0;
    const e = await client(async () => { n++; throw failure(code); }).get('/x').catch((x) => x);
    assert.equal(n, 1, code);
    assert.match(e.message, say, code);
  }
  assert.doesNotMatch(networkError(failure('ECONNRESET'), { url: `${BASE}/x`, base: BASE }).message, /certificate/);
});

test('a token with a line break, a space or an odd character is refused without showing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-token-'));
  const file = path.join(dir, 'token.txt');
  const secret = '1234~MADEUPTOKENMADEUPTOKEN';
  for (const bad of [`${secret}\nsecond line`, `“${secret}”`, `${secret}\u200b`]) {
    fs.writeFileSync(file, bad);
    for (const env of [{ CANVAS_API_TOKEN_FILE: file }, { CANVAS_API_TOKEN: bad }]) {
      const r = resolveToken(env);
      assert.equal(r.token, '');
      assert.match(r.tokenError, /copy it again/i);
      assert.ok(!r.tokenError.includes('MADEUP'));
    }
  }
  fs.writeFileSync(file, `\ufeff${secret}\r\n`);
  assert.equal(resolveToken({ CANVAS_API_TOKEN_FILE: file }).token, secret);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the token never shows up in an error', async () => {
  const { client: app, close } = await connect({ override: () => ({ error: new TypeError('Headers.append: "Bearer test-token-123456" is an invalid header value.') }) });
  const r = await app.callTool({ name: 'whoami', arguments: {} });
  assert.equal(r.isError, true);
  assert.ok(!JSON.stringify(r).includes('test-token-123456'));
  await close();
});

test('files that hold this server\'s token or other sign-ins are never uploaded, but a Keynote deck is', async () => {
  const calls = [];
  const override = (m, p) => (m === 'POST' && /\/files$/.test(p) ? { body: { upload_url: 'https://storage.example.net/up', upload_params: {} } } : null);
  const { client: app, dir, close } = await connect({ calls, override, env: (d) => ({ CANVAS_API_TOKEN: '', CANVAS_API_TOKEN_FILE: (fs.writeFileSync(path.join(d, 'my canvas.txt'), 'test-token-123456'), path.join(d, 'my canvas.txt')) }) });
  const upload = async (...rel) => {
    const f = path.join(dir, ...rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, 'pretend');
    return text(await app.callTool({ name: 'upload_to_my_files', arguments: { file_path: f, confirm: true } }));
  };
  for (const rel of [['my canvas.txt'], ['.claude.json'], ['.config', 'Code', 'User', 'mcp.json'], ['.copilot', 'mcp-config.json'], ['work', '.mcp.json'], ['.vscode', 'mcp.json'], ['.pypirc'],
    ['.config', 'gh', 'hosts.yml'], ['AppData', 'Roaming', 'GitHub CLI', 'hosts.yml'], ['AppData', 'Roaming', 'gcloud', 'x.db'], ['.config', 'gcloud', 'x.db'], ['.password-store', 'a.gpg'], ['.local', 'share', 'keyrings', 'login.keyring'],
    ['AppData', 'Roaming', 'Opera Software', 'Opera Stable', 'Login Data'], ['AppData', 'Roaming', 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine', 'ConsoleHost_history.txt'], ['AppData', 'Roaming', 'Windsurf', 'User', 'settings.json']]) {
    assert.match(await upload(...rel), /Refused/, rel.join('/'));
  }
  assert.doesNotMatch(await upload('talk.key'), /Refused/);
  await close();
});

test('the download folder understands ~, and a relative one stays next to the usual place', () => {
  const env = (v) => readConfig({ CANVAS_DOWNLOAD_DIR: v }, { defaultDownloadDir: path.join(os.homedir(), 'Downloads', 'Canvas') }).downloadDir;
  assert.equal(env('~/School/Canvas'), path.join(os.homedir(), 'School', 'Canvas'));
  assert.equal(env('~'), os.homedir());
  assert.equal(env('School'), path.join(os.homedir(), 'Downloads', 'School'));
});

test('an argument the tool doesn\'t have is named in the answer', async () => {
  const { client: app, close } = await connect();
  const r = text(await app.callTool({ name: 'list_assignments', arguments: { course_id: '1', status: 'missing', due_before: '2026-12-31' } }));
  assert.match(r, /list_assignments has no "status" or "due_before"/);
  assert.match(r, /ignored/);
  assert.doesNotMatch(text(await app.callTool({ name: 'list_assignments', arguments: { course_id: '1' } })), /ignored/);
  const { tools } = await app.listTools();
  assert.equal(tools.find((t) => t.name === 'list_assignments').inputSchema.properties.status, undefined);
  await close();
});

test('search_tools understands ordinary phrases', async () => {
  const { client: app, close } = await connect();
  const find = async (query) => JSON.parse(text(await app.callTool({ name: 'search_tools', arguments: { query } }))).tools.map((t) => t.name);
  for (const [phrase, tool] of [['submit assignment', 'submit_assignment_text'], ['upload file', 'upload_to_my_files'], ['send a message', 'send_message'], ['read pdf', 'read_course_file'], ['missing assignments', 'list_missing_submissions'],
    ['reply to discussion', 'reply_to_entry'], ['unread messages', 'get_unread_conversation_count'], ['turn in', 'submit_assignment_text'], ['group project', 'list_my_groups'], ['late work', 'list_missing_submissions'], ['teacher email', 'send_message']]) {
    const names = await find(phrase);
    assert.ok(names.slice(0, 12).includes(tool), `${phrase}: ${names.slice(0, 12).join(', ') || 'nothing'}`);
  }
  assert.deepEqual(await find('zzzz'), []);
  assert.equal((await find('whoami'))[0], 'whoami');
  await close();
});
