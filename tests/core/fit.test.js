// How the server fits the app it runs in: it only names tools that are on, says why a tool is off, takes the arguments
// small models send, keeps its lists short, and doesn't ask Canvas the same thing twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, fakeFetch, BASE } from './fake-canvas.js';
import { createCanvasServer } from '../../core/index.js';
import { PROFILES } from '../../core/profiles.js';
import { CanvasClient } from '../../core/canvas-client.js';
import { createTokenWatch } from '../../core/token-watch.js';
import * as network from '../../core/network.js';
const trustSystemCertificates = (...a) => network.trustSystemCertificates(...a);

const text = (r) => r.content.map((c) => c.text || '').join('\n');
const json = (r) => { const t = text(r); return JSON.parse(t.slice(t.indexOf('{'))); };
const everyTool = (() => { const b = createCanvasServer({ env: {} }); return b.registry.map((t) => t.name); })();

test('in every profile, the instructions, tools and their parameters only name tools that are on', async () => {
  for (const p of PROFILES) {
    const { client, close } = await connect({ env: { CANVAS_PROFILE: p.id } });
    try {
      const { tools } = await client.listTools();
      const on = new Set(tools.map((t) => t.name));
      const off = everyTool.filter((n) => !on.has(n));
      const missing = (s) => off.filter((n) => new RegExp(`\\b${n}\\b`).test(s || ''));
      const wrong = [];
      for (const n of missing(client.getInstructions())) wrong.push(`instructions: ${n}`);
      for (const t of tools) {
        for (const n of missing(t.description)) wrong.push(`${t.name}: ${n}`);
        for (const [k, v] of Object.entries(t.inputSchema.properties || {})) {
          for (const n of missing(v.description)) wrong.push(`${t.name}.${k}: ${n}`);
          if (k !== 'max_items' && !(v.description?.length > 5)) wrong.push(`${t.name}.${k} says nothing`);
        }
        assert.ok(t.description.length > 20, `${t.name} still says what it does`);
      }
      assert.deepEqual(wrong, [], p.id);
    } finally { await close(); }
  }
});

test('a tool that is switched off says why, and how to turn it on', async () => {
  const { client, close } = await connect({ env: { CANVAS_PROFILE: 'essentials' } });
  try {
    const r = await client.callTool({ name: 'submit_assignment_text', arguments: {} });
    assert.equal(r.isError, true);
    assert.match(text(r), /submit_assignment_text is switched off/);
    assert.match(text(r), /CANVAS_PROFILE/);
    await assert.rejects(client.callTool({ name: 'no_such_tool', arguments: {} }).then((x) => { if (x.isError) throw new Error(text(x)); }), /not found/);
  } finally { await close(); }
});

test('IDs given as numbers and limits given as text work', async () => {
  const { client, calls, close } = await connect();
  try {
    const r = await client.callTool({ name: 'list_assignments', arguments: { course_id: 7, limit: '5' } });
    assert.ok(!r.isError, text(r));
    assert.ok(calls.some((c) => c.path === '/courses/7/assignments'));
    const big = await client.callTool({ name: 'get_course', arguments: { course_id: 12345678901234567890 } }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
    assert.equal(big.isError, true, 'a number too big to be exact is refused, not rounded to another course');
  } finally { await close(); }
});

test('raw_canvas_request is a reading tool where nothing may change', async () => {
  for (const env of [{ CANVAS_PROFILE: 'readonly' }, { CANVAS_ALLOW_WRITES: 'false' }]) {
    const { client, close } = await connect({ env });
    try {
      const raw = (await client.listTools()).tools.find((t) => t.name === 'raw_canvas_request');
      assert.equal(raw.annotations.readOnlyHint, true);
      assert.equal(raw.annotations.destructiveHint, false);
      assert.doesNotMatch(raw.description, /NEEDS CONFIRMATION/);
    } finally { await close(); }
  }
});

test('"personal" keeps the changes only you see and switches off the rest', async () => {
  const { client, close } = await connect({ env: { CANVAS_ALLOW_WRITES: 'personal' } });
  try {
    const { tools } = await client.listTools();
    const on = new Set(tools.map((t) => t.name));
    assert.ok(on.has('create_planner_note') && on.has('star_conversation'));
    for (const n of ['submit_assignment_text', 'send_message', 'post_entry', 'mark_module_item_done']) assert.ok(!on.has(n), n);
    assert.ok(!tools.some((t) => /NEEDS CONFIRMATION/.test(t.description)));
    const off = await client.callTool({ name: 'send_message', arguments: {} });
    assert.match(text(off), /CANVAS_ALLOW_WRITES/);
    const raw = await client.callTool({ name: 'raw_canvas_request', arguments: { method: 'POST', path: '/conversations', body: {} } });
    assert.equal(raw.isError, true);
  } finally { await close(); }
});

test('the start-up log says it connected, without the student\'s name or ID', async () => {
  const lines = [];
  const built = createCanvasServer({ env: { CANVAS_API_TOKEN: 'test-token-123456', CANVAS_BASE_URL: BASE }, fetchImpl: fakeFetch(), log: (l) => lines.push(l) });
  built.start();
  for (let i = 0; i < 100 && !lines.some((l) => /signed in/.test(l)); i++) await new Promise((r) => { setTimeout(r, 20); });
  built.tokenWatch.stop();
  assert.ok(lines.some((l) => /signed in to Canvas/.test(l)), lines.join('\n'));
  assert.doesNotMatch(lines.join('\n'), /\bid 1\b|connected as/);
});

test('starting up asks who you are once', async () => {
  const calls = [];
  const built = createCanvasServer({ env: { CANVAS_API_TOKEN: 'test-token-123456', CANVAS_BASE_URL: BASE }, fetchImpl: fakeFetch({ calls }) });
  built.start();
  for (let i = 0; i < 100 && !calls.some((c) => /user_generated_tokens/.test(c.path)); i++) await new Promise((r) => { setTimeout(r, 20); });
  built.tokenWatch.stop();
  assert.equal(calls.filter((c) => c.path === '/users/self').length, 1);
});

test('search_tools without a question lists the groups, and a search shows the best 15 in short', async () => {
  const { client, close } = await connect();
  try {
    const all = await client.callTool({ name: 'search_tools', arguments: {} });
    assert.ok(text(all).length < 3000, `${text(all).length} characters`);
    assert.ok(json(all).groups.some((g) => g.group === 'grades' && g.tools > 5));
    const some = json(await client.callTool({ name: 'search_tools', arguments: { query: 'grade' } }));
    assert.equal(some.tools.length, 15);
    assert.ok(some.matches > 15);
    assert.ok(JSON.stringify(some).length < 5000, `${JSON.stringify(some).length} characters`);
    const group = json(await client.callTool({ name: 'search_tools', arguments: { group: 'grades' } }));
    assert.equal(group.tools.length, group.matches, 'a group you name is listed whole');
  } finally { await close(); }
});

test('asking the same thing again a moment later comes from memory', async () => {
  const { client, calls, close } = await connect();
  try {
    for (const name of ['get_week_ahead', 'list_upcoming_assignments', 'deadline_conflict_check', 'semester_snapshot', 'study_priority_ranking', 'get_workload_forecast', 'list_announcements', 'find_exams', 'semester_wrap_up', 'recent_feedback']) {
      await client.callTool({ name, arguments: {} });
      const before = calls.length;
      await new Promise((r) => { setTimeout(r, 5); });
      await client.callTool({ name, arguments: {} });
      assert.equal(calls.length, before, name);
    }
  } finally { await close(); }
});

test('answers that are too old to use don\'t stay in memory', async () => {
  const c = new CanvasClient({ api: `${BASE}/api/v1`, token: 't', ttl: 5, base: BASE, fetchImpl: fakeFetch() });
  for (let i = 1; i <= 5; i++) await c.get(`/courses/${i}`);
  await new Promise((r) => { setTimeout(r, 10); });
  await c.get('/courses/6');
  assert.equal(c.cache.size, 1);
});

test('up to three reads run at once while Canvas allows plenty, and a change always runs alone', async () => {
  let now = 0;
  let most = 0;
  const log = [];
  let left = '650';
  const fetchImpl = async (url, { method }) => {
    now++; most = Math.max(most, now); log.push(`${method} ${now}`);
    await new Promise((r) => { setTimeout(r, 15); });
    now--;
    return new Response('{}', { status: 200, headers: { 'x-rate-limit-remaining': left } });
  };
  const c = new CanvasClient({ api: `${BASE}/api/v1`, token: 't', ttl: 0, base: BASE, fetchImpl });
  await c.get('/courses/1'); // before the first answer nobody knows how much is left
  const read = (n) => c.get(`/courses/${n}`);
  await Promise.all([read(2), read(3), read(4), read(5), c.put('/courses/1', {}), read(6), read(7)]);
  assert.equal(most, 3);
  assert.equal(log.find((l) => l.startsWith('PUT')), 'PUT 1', 'nothing else was running');
  left = '200';
  await read(8);
  most = 0;
  await Promise.all([read(9), read(10), read(11)]);
  assert.equal(most, 1, 'one at a time once the allowance runs low');
});

test('the token heads-up shows once a day, not on every answer', () => {
  let now = Date.parse('2026-12-01T12:00:00Z');
  const canvas = { get: async () => ({ id: 1 }), paginate: async () => [{ id: 1, token_hint: 'abcde', expires_at: '2026-12-04T12:00:00Z' }] };
  const w = createTokenWatch({ canvas, token: 'abcdefgh', base: BASE, now: () => now });
  return w.check().then(() => {
    assert.match(w.notice(), /expires in 3 days/);
    assert.equal(w.notice(), null);
    now += 25 * 3600000;
    assert.match(w.notice(), /expires in 2 days/);
  });
});

test('attaching something before setup says what is missing', async () => {
  const { client, close } = await connect({ env: { CANVAS_API_TOKEN: '', CANVAS_BASE_URL: '' } });
  try {
    await assert.rejects(client.readResource({ uri: 'canvas://courses/1/syllabus' }), /CANVAS_API_TOKEN is not set/);
  } finally { await close(); }
});

test('attaching a syllabus or assignment suggests your courses', async () => {
  const { client, close } = await connect();
  try {
    const r = await client.complete({ ref: { type: 'ref/resource', uri: 'canvas://courses/{course_id}/syllabus' }, argument: { name: 'course_id', value: '' } });
    assert.ok(r.completion.values.length);
  } finally { await close(); }
});

test('the server gives apps its name and website', async () => {
  const { client, close } = await connect();
  try {
    const v = client.getServerVersion();
    assert.equal(v.title, 'Canvas LMS');
    assert.match(v.websiteUrl, /^https:\/\/fireiscoolsolo\.github\.io\//);
  } finally { await close(); }
});

test('the tool list carries nothing that says nothing', async () => {
  const { client, close } = await connect();
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.every((t) => !('execution' in t) && !('$schema' in t.inputSchema)));
  } finally { await close(); }
});

// The whole list is sent to the AI at the start of every chat in many apps. If it grows on purpose, raise the number.
const MOST = { essentials: 23000, core: 48000, study: 38000, grades: 30000, readonly: 143000, full: 217000 };
test('the tool list of each profile stays about as long as it is', async () => {
  const over = [];
  for (const p of PROFILES) {
    const { client, close } = await connect({ env: { CANVAS_PROFILE: p.id } });
    try {
      const size = JSON.stringify((await client.listTools()).tools).length;
      if (size > MOST[p.id]) over.push(`${p.id}: ${size}, limit ${MOST[p.id]}`);
    } finally { await close(); }
  }
  assert.deepEqual(over, []);
});

test('the certificates this computer trusts are added to Node\'s own, where Node can', () => {
  let set = null;
  const tls = { getCACertificates: (kind) => (kind === 'system' ? ['school', 'shared'] : ['shared', 'public']), setDefaultCACertificates: (c) => { set = c; } };
  trustSystemCertificates(tls);
  assert.deepEqual(set, ['shared', 'public', 'school']);
  trustSystemCertificates({}); // an older Node
  trustSystemCertificates({ ...tls, getCACertificates: () => { throw new Error('no store'); } });
});

test('questions about every course ask about three courses at once, and answer in the order of the courses', async () => {
  let now = 0;
  let most = 0;
  const wrapFetch = (base) => async (url, opts) => { now++; most = Math.max(most, now); await new Promise((r) => { setTimeout(r, 3); }); now--; return base(url, opts); };
  const { client, close } = await connect({ wrapFetch, override: (_m, p) => (p === '/courses' ? { headers: { 'x-rate-limit-remaining': '650' }, body: [1, 2, 3, 4].map((n) => ({ id: String(n), name: `Course ${n}`, enrollments: [{ type: 'student', enrollment_state: 'active' }] })) } : undefined) });
  try {
    for (const name of ['grep_all_courses', 'find_exams', 'next_module_items', 'get_all_unread', 'get_unposted_grades']) {
      most = 0;
      const r = await client.callTool({ name, arguments: name === 'grep_all_courses' ? { query: 'zzz' } : {} });
      assert.ok(!r.isError, text(r));
      assert.equal(most, 3, name);
      if (name !== 'next_module_items' && name !== 'grep_all_courses') continue;
      const order = [...text(r).matchAll(/"course_id":"(\d)"/g)].map((m) => m[1]);
      assert.deepEqual(order, [...order].sort(), name);
    }
  } finally { await close(); }
});
