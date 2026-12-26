// What a student meets every day: calling a course by its name, courses that only show letters, discussions with two
// due dates, and answers that say what Canvas really did.
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { BASE, connect, confirmed, sample } from './fake-canvas.js';
import { explainStatus } from '../../core/canvas-client.js';
import { findByName } from '../../core/text.js';

const text = (r) => r.content[0].text;
const json = (r) => JSON.parse(text(r).slice(text(r).search(/^[[{]/m)));
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const COURSES = [
  { ...sample('11'), name: 'Biology 101', course_code: 'BIO-101' },
  { ...sample('12'), name: 'Biology Lab', course_code: 'BIO-101L' },
  { ...sample('13'), name: 'Histoire de l\'été', course_code: 'FR 6' },
  { ...sample('14'), name: 'Week 16 Seminar', course_code: 'SEM' },
];
const courses = (m, p) => (m === 'GET' && p === '/courses' ? { body: COURSES } : null);
const run = async (override, name, args, { look = () => {}, ...options } = {}) => {
  const c = await connect({ override, ...options });
  try { const r = await c.client.callTool({ name, arguments: args }); await look(c, r); return r; } finally { await c.close(); }
};

test('names are matched whole first, then word by word, then by how they start', () => {
  const rows = COURSES.map((c) => ({ id: c.id, names: [c.name, c.course_code] }));
  const ids = (said) => findByName(rows, said, (r) => r.names).map((r) => r.id);
  assert.deepEqual(ids('biology 101'), ['11']);
  assert.deepEqual(ids('BIO101'), ['11']);
  assert.deepEqual(ids('lab biology'), ['12']);
  assert.deepEqual(ids('ete'), ['13'], 'accents don\'t matter');
  assert.deepEqual(ids('biol'), ['11', '12'], 'several are all given back');
  assert.deepEqual(ids('sem 1'), [], 'a number is never matched by its first digit');
  assert.deepEqual(ids('chemistry'), []);
  assert.deepEqual(ids('!!'), []);
});

test('a course can be named instead of numbered, and the answer says which one was used', async () => {
  await run(courses, 'list_assignments', { course_id: 'Bio 101' }, {
    look: (c, r) => {
      assert.ok(c.calls.some((x) => x.path === '/courses/11/assignments'));
      assert.match(text(r), /^"Bio 101" is Biology 101 \(course_id 11\)\./);
    },
  });
});

test('a course name that fits several courses, or none, stops and lists them', async () => {
  const none = (c) => assert.ok(!c.calls.some((x) => /\/assignments/.test(x.path)));
  const several = await run(courses, 'list_assignments', { course_id: 'biology' }, { look: none });
  assert.equal(several.isError, true);
  assert.match(text(several), /Biology 101.*11.*Biology Lab.*12/s);
  const nothing = await run(courses, 'list_assignments', { course_id: 'chemistry' }, { look: none });
  assert.match(text(nothing), /No active course.*chemistry.*Biology 101/s);
});

test('course IDs in every form Canvas knows are left alone', async () => {
  for (const id of ['1', '1234~5678', 'sis_course_id:BIO-101']) {
    await run(courses, 'list_assignments', { course_id: id }, { look: (c) => assert.ok(!c.calls.some((x) => x.path === '/courses'), id) });
  }
});

test('a list of courses can be named too, and a change shows the course before it is sent', async () => {
  await run(courses, 'export_all_courses', { course_ids: ['Biology Lab', '11'] }, {
    look: (c, r) => assert.match(text(r), /"courses":\["12","11"\]/),
  });
  const asked = [];
  await run(courses, 'create_content_export', { course_id: 'biology lab' }, {
    clientCapabilities: { elicitation: {} }, onElicit: (req) => { asked.push(req.params.message); return { action: 'accept', content: {} }; },
    look: (c) => assert.ok(c.calls.some((x) => x.method === 'POST' && x.path === '/courses/12/content_exports')),
  });
  assert.match(asked[0], /Biology Lab/);
});

test('a page from a school filter is not called a Canvas refusal', () => {
  const page = explainStatus(403, 'https://c.edu/api/v1/courses', '<!DOCTYPE html><html><body>Blocked by policy</body></html>');
  assert.match(page, /network|firewall|VPN/);
  assert.doesNotMatch(page, /account isn't allowed/);
  assert.match(explainStatus(403, 'https://c.edu/api/v1/courses', '{"message":"no"}'), /account isn't allowed/);
});

test('Claude Code is told that long reading tools may answer at length', async () => {
  const c = await connect({ env: { CANVAS_MAX_RESPONSE_CHARS: '90000' } });
  try {
    const { tools } = await c.client.listTools();
    const marked = tools.filter((t) => t._meta?.['anthropic/maxResultSizeChars']);
    for (const name of ['read_course_file', 'get_page_content', 'assignment_brief', 'get_media_captions', 'get_full_topic_view']) assert.ok(marked.some((t) => t.name === name), name);
    assert.ok(marked.every((t) => t._meta['anthropic/maxResultSizeChars'] === 90000));
    assert.ok(marked.length < 15, 'only the ones that need it');
  } finally { await c.close(); }
});

test('descriptions warn about what a student could not know', async () => {
  const c = await connect();
  try {
    const about = Object.fromEntries((await c.client.listTools()).tools.map((t) => [t.name, t.description]));
    assert.match(about.list_upcoming_events, /7 days|a week/);
    for (const n of ['get_my_quiz_submission', 'list_my_quiz_submissions']) assert.match(about[n], /time (has )?r[ua]n out/);
    assert.match(about.get_calendar_feed_url, /private/i);
    for (const n of ['list_eportfolios', 'get_eportfolio_pages']) assert.match(about[n], /December 30, 2026/);
  } finally { await c.close(); }
  const link = await run(null, 'get_calendar_feed_url', {});
  assert.match(text(link), /new token/);
});

const graded = (extra) => ({ id: '1', workflow_state: 'graded', submitted_at: inDays(-3), score: null, grade: 'A', graded_at: inDays(-1), assignment: { id: '5', name: 'Essay', points_possible: 10, due_at: inDays(-4) }, ...extra });
const letters = (m, p) => (/students\/submissions$/.test(p) ? { body: [graded()] } : null);

test('a letter without a number counts as graded, and the answer says the numbers are hidden', async () => {
  const health = json(await run(letters, 'course_health_check', { course_id: '1' }));
  assert.equal(health.counts.graded, 1);
  assert.equal(health.counts.submitted_awaiting_grade, 0);
  assert.match(health.letters_only, /letters/);
  const trend = json(await run(letters, 'get_grade_trend', { course_id: '1' }));
  assert.match(trend.letters_only, /letters/);
  const normal = json(await run((m, p) => (/students\/submissions$/.test(p) ? { body: [graded({ score: 9 })] } : null), 'course_health_check', { course_id: '1' }));
  assert.equal(normal.letters_only, undefined);
});

const checkpoints = [{ tag: 'reply_to_topic', due_at: inDays(2), points_possible: 5 }, { tag: 'reply_to_entry', due_at: inDays(5), points_possible: 5 }];

test('both dates of a discussion with two parts are shown', async () => {
  const brief = await run((m, p) => (/assignments\/9$/.test(p) ? { body: { id: '9', name: 'Debate', due_at: null, submission_types: ['discussion_topic'], checkpoints } } : null), 'assignment_brief', { course_id: '1', assignment_id: '9' }, {
    look: (c) => assert.ok(c.calls.some((x) => /assignments\/9$/.test(x.path) && decodeURIComponent(x.query).includes('include[]=checkpoints'))),
  });
  const said = json(brief);
  assert.deepEqual(said.due_dates.map((d) => d.part), ['first post', 'replies to classmates']);
  assert.match(said.due, /two|due_dates/);
  const items = checkpoints.map((c, i) => ({ plannable_type: 'sub_assignment', plannable_id: `${i}`, course_id: '1', submissions: false, plannable: { title: 'Debate', due_at: c.due_at, sub_assignment_tag: c.tag } }));
  const up = json(await run((m, p) => (p === '/planner/items' ? { body: items } : null), 'list_upcoming_assignments', { days: 7 }));
  assert.deepEqual(up.map((i) => i.title), ['Debate (first post)', 'Debate (replies to classmates)']);
});

test('"marked done" is read back from Canvas', async () => {
  const args = { course_id: '1', module_id: '2', item_id: '3' };
  const item = (requirement) => (m, p) => (m === 'GET' && /items\/3$/.test(p) ? { body: { id: '3', title: 'Read chapter 4', type: 'Page', completion_requirement: requirement } } : null);
  const mark = async (requirement, name = 'mark_module_item_done') => {
    const c = await connect({ override: item(requirement) });
    try { return text(await confirmed(c.client, name, args)); } finally { await c.close(); }
  };
  assert.match(await mark({ type: 'must_mark_done', completed: true }), /shows it as done/);
  assert.match(await mark({ type: 'must_mark_done', completed: false }), /still.*not done/);
  assert.match(await mark(undefined), /doesn't ask/);
  assert.match(await mark({ type: 'must_submit', completed: false }, 'mark_module_item_read'), /still.*not done.*turn it in/is);
});

test('the teacher\'s own words about AI are quoted in the brief', async () => {
  const syllabus = '<p>Welcome. You may use ChatGPT for ideas, but cite it. Claude Monet is on the exam.</p>';
  const override = (body) => (m, p) => (p === '/courses/1' ? { body: { id: '1', name: 'Art', syllabus_body: body } } : null);
  const brief = json(await run(override(syllabus), 'assignment_brief', { course_id: '1', assignment_id: '9' }));
  assert.match(brief.about_ai_use, /CANVAS_CONTENT[\s\S]*ChatGPT for ideas/);
  assert.doesNotMatch(brief.about_ai_use, /Monet/);
  assert.equal(json(await run(override('<p>Welcome aboard.</p>'), 'assignment_brief', { course_id: '1', assignment_id: '9' })).about_ai_use, undefined);
});

test('feedback you haven\'t opened yet can be asked for on its own', async () => {
  const rows = [graded({ score: 9, read_status: 'read' }), graded({ id: '2', score: 7, read_status: 'unread', assignment: { id: '6', name: 'Lab', points_possible: 10 } })];
  const r = await run((m, p) => (/students\/submissions$/.test(p) ? { body: rows } : null), 'recent_feedback', { course_id: '1', only_unread: true }, {
    look: (c) => assert.ok(c.calls.some((x) => decodeURIComponent(x.query).includes('include[]=read_status'))),
  });
  assert.deepEqual(json(r).items.map((f) => [f.assignment, f.not_opened_yet]), [['Lab', true]]);
});

const work = (id, name, extra = {}, submission = {}) => ({ id, name, points_possible: 10, submission_types: ['online_upload'], due_at: inDays(3), html_url: `https://c/${id}`, ...extra, submission: { workflow_state: 'unsubmitted', ...submission } });
const WORK = [
  work('1', 'To write'), work('2', 'Forgotten', { due_at: inDays(-2) }, { missing: true }), work('3', 'Closed', { due_at: inDays(-9), lock_at: inDays(-8) }, { missing: true }),
  work('4', 'Again', { due_at: inDays(-5) }, { workflow_state: 'graded', score: 3, redo_request: true }), work('5', 'Waiting', { due_at: inDays(-1) }, { workflow_state: 'submitted', submitted_at: inDays(-1), late: true }),
  work('6', 'Marked', { due_at: inDays(-7) }, { workflow_state: 'graded', score: 9 }), work('7', 'Let off', {}, { excused: true }),
  work('8', 'On paper', { due_at: inDays(-1), submission_types: ['on_paper'] }), work('9', 'Ticked', { due_at: inDays(1) }),
  work('10', 'Past due', { due_at: inDays(-1) }), work('11', 'Reading', { submission_types: ['not_graded'] }), work('12', 'Letter', { due_at: inDays(-7) }, { workflow_state: 'graded', grade: 'B', score: null }),
];
const owed = (m, p) => {
  if (p === '/courses') return { body: [COURSES[0], COURSES[1]] };
  if (p === '/courses/11') return { body: COURSES[0] };
  if (p === '/courses/11/assignments') return { body: WORK };
  if (p === '/courses/12/assignments') return { status: 403, body: { status: 'unauthorized', errors: [{ message: 'no' }] } };
  if (p === '/planner/overrides') return { body: [{ plannable_type: 'assignment', plannable_id: '9', marked_complete: true }] };
  return null;
};

test('one list says what you still owe, with one status for each piece of work', async () => {
  const r = json(await run(owed, 'list_open_work', {}));
  assert.deepEqual(r.work.map((w) => [w.title, w.status]), [
    ['Again', 'redo asked for'], ['Forgotten', 'missing'], ['Past due', 'overdue'], ['To write', 'not handed in yet'], ['Closed', 'missing, and closed'],
  ]);
  assert.deepEqual(r.counts, { 'redo asked for': 1, missing: 1, overdue: 1, 'not handed in yet': 1, 'missing, and closed': 1, 'handed in late, waiting for a grade': 1, graded: 2, excused: 1, 'outside Canvas, not graded yet': 1 });
  assert.equal(r.ticked_off_by_you, 1);
  assert.deepEqual(r.could_not_check, ['assignments in Biology Lab']);
  const all = json(await run(owed, 'list_open_work', { course_id: '11', include_done: true }));
  assert.equal(all.work.length, 10);
});

test('work far ahead is counted, not lost', async () => {
  const many = Array.from({ length: 130 }, (_, i) => work(`5${i}`, `Task ${i}`, { due_at: inDays(i + 1) }));
  const r = await run((m, p) => (p === '/courses/11/assignments' ? { body: many } : owed(m, p)), 'list_open_work', { course_id: '11' });
  assert.equal(json(r).work.length, 100);
  assert.equal(json(r).counts['not handed in yet'], 130);
  assert.match(text(r), /first 100 of 130/);
});

const MODULES = [
  { id: '61', name: 'Week 6: Cells', position: 6, items: [
    { id: '1', type: 'SubHeader', title: 'Before class' }, { id: '2', type: 'Page', title: 'What is a cell', page_url: 'what-is-a-cell' }, { id: '3', type: 'File', title: 'Slides', content_id: '71' },
    { id: '4', type: 'Assignment', title: 'Cell drawing', content_id: '81' }, { id: '5', type: 'Discussion', title: 'Say hello', content_id: '91' }, { id: '6', type: 'ExternalUrl', title: 'A video', external_url: 'https://example.org/v' },
    { id: '7', type: 'File', title: 'Scan', content_id: '72' }, { id: '8', type: 'Quiz', title: 'Quiz 6', content_id: '65' }] },
  { id: '161', name: 'Week 16: Review', position: 16, items: [] },
];
const moduleCanvas = (m, p) => {
  if (p === '/courses/1/modules') return { body: MODULES };
  if (p === '/courses/1/pages/what-is-a-cell') return { body: { title: 'What is a cell', body: '<p>Cells are small.</p>' } };
  if (p === '/files/71') return { body: { id: '71', display_name: 'slides.txt', 'content-type': 'text/plain', size: 20, url: 'https://canvas.example.edu/files/71/download' } };
  if (p === '/files/71/download') return { body: 'Mitochondria make energy.' };
  if (p === '/files/72') return { status: 403, body: { status: 'unauthorized' } };
  if (p === '/courses/1/assignments/81') return { body: { id: '81', description: '<p>Draw one.</p>' } };
  if (p === '/courses/1/discussion_topics/91') return { body: { id: '91', message: '<p>Introduce yourself.</p>' } };
  if (p === '/courses/1/quizzes/65') return { body: { id: '65', description: '<p>Ten questions.</p>' } };
  return null;
};

test('a whole module is read in one go, by part of its name', async () => {
  await run(moduleCanvas, 'read_module', { course_id: '1', module: 'week 6' }, {
    look: (c, r) => {
      const said = json(r);
      assert.equal(said.module, 'Week 6: Cells');
      for (const part of ['Before class', 'Cells are small', 'Mitochondria', 'Draw one', 'Introduce yourself', 'https://example.org/v', 'Ten questions']) assert.ok(said.text.includes(part), part);
      assert.match(said.text, /^<<<CANVAS_CONTENT/);
      assert.deepEqual(said.not_read.map((x) => x.title), ['Scan']);
    },
  });
  assert.match(text(await run(moduleCanvas, 'read_module', { course_id: '1', module: 'week' })), /Week 6: Cells.*61.*Week 16/s);
  assert.match(text(await run(moduleCanvas, 'read_module', { course_id: '1', module: 'Unit 9' })), /No module.*Unit 9.*Week 6: Cells/s);
});

test('a long module comes in parts, and its files are fetched once', async () => {
  const c = await connect({ override: moduleCanvas });
  try {
    const part = async (offset) => json(await c.client.callTool({ name: 'read_module', arguments: { course_id: '1', module: '61', offset, max_chars: 100 } }));
    const first = await part(0);
    assert.equal(first.next_offset, 100);
    assert.equal((await part(100)).offset, 100);
    assert.equal(c.calls.filter((x) => /download/.test(x.path)).length, 1);
  } finally { await c.close(); }
});

const refused = { status: 403, body: { status: 'unauthorized', errors: [{ message: 'user not authorized' }] } };
const hidden = (m, p, u) => {
  if (/^\/courses\/1\/(files|folders)$/.test(p)) return refused;
  if (p === '/courses/1/modules') return { body: MODULES };
  if (p === '/courses/1/assignments') return { body: [{ id: '1', name: 'HW', description: '<a href="/courses/1/files/73?wrap=1">sheet</a>' }] };
  if (p === '/courses/1/pages') return { body: [{ page_id: '1', title: 'P', body: u.searchParams.getAll('include[]').includes('body') ? '<a href="/files/71">slides</a>' : undefined }] };
  if (p === '/courses/1') return { body: { id: '1', name: 'Biology', course_code: 'BIO', syllabus_body: '<a href="/files/74/download">plan</a>' } };
  if (p === '/files/72') return refused;
  const one = /^\/files\/(7[134])$/.exec(p)?.[1];
  if (one) return { body: { id: one, display_name: { 71: 'slides.pdf', 73: 'sheet.txt', 74: 'plan.txt' }[one], 'content-type': one === '71' ? 'application/pdf' : 'text/plain', size: 5, updated_at: inDays(-1), url: `https://canvas.example.edu/files/${one}/download` } };
  return null;
};

test('when the teacher hid the Files page, files are found through modules, pages and assignments', async () => {
  const list = await run(hidden, 'list_course_files', { course_id: '1' });
  assert.deepEqual(json(list).map((f) => f.display_name).sort(), ['plan.txt', 'sheet.txt', 'slides.pdf']);
  assert.match(text(list), /Files page.*modules/is);
  assert.deepEqual(json(await run(hidden, 'list_course_files', { course_id: '1', search_term: 'SHEET' })).map((f) => f.id), ['73']);
  assert.deepEqual(json(await run(hidden, 'list_course_files', { course_id: '1', content_types: ['application/pdf'] })).map((f) => f.id), ['71']);
  assert.match(text(await run(hidden, 'get_folder_tree', { course_id: '1' })), /Files page[\s\S]*sheet\.txt/i);
  const saved = json(await run(hidden, 'download_all_course_files', { course_id: '1' }));
  assert.equal(saved.downloaded, 3);
  assert.match(saved.note, /Files page/);
});

test('a rejected token is still a rejected token, and an open Files page is asked only once', async () => {
  const bad = await run((m, p) => (/files$/.test(p) ? { status: 401, body: { errors: [{ message: 'Invalid access token.' }] } } : null), 'list_course_files', { course_id: '1' });
  assert.match(text(bad), /token was rejected/);
  await run(null, 'list_course_files', { course_id: '1' }, { look: (c) => assert.ok(!c.calls.some((x) => /modules|pages/.test(x.path))) });
});

test('a discussion shows what the teacher asks for next to what you wrote', async () => {
  const thread = (m, p) => (/discussion_topics\/7$/.test(p) ? { body: { id: '7', title: 'Debate', message: '<p>Is it fair? Post once and reply to two classmates by Friday. Be kind.</p>', assignment_id: '9', assignment: { id: '9' } } }
    : /assignments\/9$/.test(p) ? { body: { id: '9', checkpoints } }
      : /\/view$/.test(p) ? { body: { view: [{ id: '1', user_id: '1', message: 'Mine' }], participants: [], unread_entries: [] } } : null);
  const r = json(await run(thread, 'get_full_topic_view', { course_id: '1', topic_id: '7' }));
  assert.match(r.asked_for, /Post once and reply to two classmates/);
  assert.doesNotMatch(r.asked_for, /Be kind/);
  assert.equal(r.your_posts, 1);
  assert.equal(r.your_replies, 0);
  assert.equal(r.due_dates.length, 2);
});

test('the next free office-hour slots come with the ID that books them', async () => {
  const slots = [{ id: '31', start_at: inDays(4), available_slots: 1 }, { id: '30', start_at: inDays(2), available_slots: 1 }, { id: '29', start_at: inDays(1), available_slots: 0 }, { id: '28', start_at: inDays(-1), available_slots: 1 }];
  const r = json(await run((m, p) => (p === '/appointment_groups' ? { body: [{ id: '3', title: 'Office hours', appointments: slots }] } : null), 'course_contacts', { course_id: '1' }));
  assert.deepEqual(r.sign_up_slots[0].next_slots.map((s) => s.appointment_id), ['30', '31']);
  assert.match(r.how_to_reach_them, /reserve_appointment_slot/);
});

test('what\'s new says when a teacher changed a due date, the points or the instructions', async () => {
  let asg = { id: '5', name: 'Essay', due_at: inDays(5), points_possible: 10, description: '<p>Two pages.</p>' };
  const c = await connect({ override: (m, p) => (p === '/courses' ? { body: [COURSES[0]] } : p === '/courses/11/assignments' ? { body: [asg] } : /activity_stream$/.test(p) ? { body: [] } : null) });
  try {
    const check = async (args = {}) => { c.built.canvas.cache.clear(); return json(await c.client.callTool({ name: 'diff_since_last_check', arguments: args })); };
    assert.equal((await check()).changed_assignments, undefined, 'nothing to compare with the first time');
    assert.equal((await check()).changed_assignments, undefined);
    asg = { ...asg, due_at: inDays(2), points_possible: 20, description: '<p>Three pages.</p>' };
    const [changed] = (await check()).changed_assignments;
    assert.equal(changed.assignment, 'Essay');
    assert.equal(changed.changes.length, 3);
    assert.match(changed.changes.join(' '), /due.*→.*points.*10.*20.*instructions/s);
    assert.equal((await check()).changed_assignments, undefined, 'told once');
  } finally { await c.close(); }
});

test('a course can be kept as one page: instructions, your own work, comments and pages', async () => {
  const course = (m, p) => {
    if (/\/courses\/1$/.test(p)) return { body: { id: '1', name: 'Bio <101>', course_code: 'BIO', syllabus_body: '<p>Be on time</p>' } };
    if (/\/courses\/1\/files$/.test(p)) return { status: 403, body: {} };
    if (/\/courses\/1\/assignments$/.test(p)) return { body: [{ id: '4', name: 'Essay', due_at: '2026-10-01T12:00:00Z', points_possible: 20, description: '<p>Write <b>two</b> pages</p><script>alert(1)</script>' }] };
    if (/\/students\/submissions$/.test(p)) return { body: [{ assignment_id: '4', score: 18, submission_type: 'online_text_entry', body: '<p>My essay about cells</p>', submission_comments: [{ author_name: 'Dr. Lee', comment: 'Nice <work>' }], attachments: [{ id: '70', display_name: 'essay.txt', size: 17, url: `${BASE}/files/70/download` }] }] };
    if (/\/courses\/1\/pages$/.test(p)) return { body: [{ url: 'week-1', title: 'Week 1' }, { url: 'closed', title: 'Closed page' }] };
    if (/\/pages\/week-1$/.test(p)) return { body: { title: 'Week 1', body: '<p>Cells divide</p>' } };
    if (/\/pages\/closed$/.test(p)) return { status: 403, body: {} };
    return null;
  };
  let page;
  let yours;
  const r = json(await run(course, 'download_all_course_files', { course_id: '1', include_coursework: true }, { look: async (c, first) => {
    const { directory, coursework } = json(first);
    page = fs.readFileSync(coursework.file, 'utf8');
    await c.client.callTool({ name: 'download_all_course_files', arguments: { course_id: '1', include_coursework: true } });
    yours = fs.readdirSync(path.join(directory, 'Your work'));
  } }));
  assert.match(r.coursework.file, /Bio.*\.html$/);
  for (const words of ['Bio &lt;101&gt;', 'Be on time', 'Write **two** pages', '18 of 20', 'My essay about cells', 'Dr. Lee', 'Nice &lt;work&gt;', 'Cells divide']) assert.ok(page.includes(words), words);
  assert.doesNotMatch(page, /<script/i);
  assert.deepEqual(r.coursework.could_not_read, ['page Closed page']);
  assert.deepEqual(r.coursework.your_files, [path.join('Your work', 'essay.txt')]);
  assert.deepEqual(yours, ['essay.txt'], 'doing it again makes no second copy');
  assert.equal(json(await run(course, 'download_all_course_files', { course_id: '1' })).coursework, undefined);
});
