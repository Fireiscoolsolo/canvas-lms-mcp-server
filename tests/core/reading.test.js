// Reading course material: files, pages, search, modules and quizzes say what is there, and what they couldn't look at.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, BASE } from './fake-canvas.js';

const text = (r) => r.content[0].text;
const run = async (override, name, args, look = () => {}) => {
  const c = await connect({ override });
  try { const r = await c.client.callTool({ name, arguments: args }); await look(c, r); return r; } finally { await c.close(); }
};
const file = (body, extra = {}) => (method, p) => (/\/files\/\d+$/.test(p) ? { body: { id: '7', display_name: 'notes.txt', 'content-type': 'text/plain', size: 9, updated_at: '2026-10-01T00:00:00Z', url: `${BASE}/files/7/download`, ...extra } }
  : /download$/.test(p) ? { body } : null);

test('files in any alphabet are read, not called scans', async () => {
  for (const words of ['光合作用', 'Фотосинтез']) assert.match(text(await run(file(words), 'read_course_file', { file_id: '7' })), new RegExp(words));
  assert.match(text(await run(file(' . . '), 'read_course_file', { file_id: '7' })), /scanned document/);
});

test('a locked file or page says why, without blaming the connection', async () => {
  const locked = { locked_for_user: true, url: '', lock_explanation: '<p>This is locked until <b>Jan 5</b></p>' };
  for (const name of ['read_course_file', 'download_file']) {
    await run(file('x', locked), name, { file_id: '7' }, (c, r) => {
      assert.equal(r.isError, true);
      assert.match(text(r), /notes\.txt.*locked.*Jan 5/s);
      assert.equal(c.calls.filter((x) => /download/.test(x.path)).length, 0);
    });
  }
  const page = await run((m, p) => (/\/pages\//.test(p) ? { body: { title: 'Week 1', locked_for_user: true, lock_explanation: 'Opens Jan 5' } } : null), 'get_page_content', { course_id: '1', page_url: 'week-1' });
  assert.match(text(page), /Opens Jan 5/);
});

test('a long file is downloaded once, and again when the teacher changes it', async () => {
  let updated = '2026-10-01T00:00:00Z';
  const c = await connect({ override: (m, p) => file('word '.repeat(50), { updated_at: updated })(m, p) });
  try {
    const part = (offset) => c.client.callTool({ name: 'read_course_file', arguments: { file_id: '7', offset, max_chars: 100 } });
    const downloads = () => c.calls.filter((x) => /download/.test(x.path)).length;
    await part(0); await part(100);
    assert.equal(downloads(), 1);
    updated = '2026-10-02T00:00:00Z';
    await part(200);
    assert.equal(downloads(), 2);
  } finally { await c.close(); }
});

const refused = { status: 403, body: { errors: [{ message: 'unauthorized' }] } };

test('search says what it could not read, and finds words in any order, the syllabus and modules', async () => {
  const all = await run((m, p) => (/\/courses\/1\//.test(p) || p === '/courses/1' ? refused : null), 'search_course_content', { course_id: '1', query: 'late' });
  for (const what of ['assignments', 'pages', 'files', 'discussions', 'syllabus', 'modules']) assert.match(text(all), new RegExp(`could_not_check[^\\]]*${what}`, 's'));

  const r = await run((m, p, u) => {
    if (p === '/courses/1') return { body: { id: '1', name: 'Bio', syllabus_body: '<p>The policy on homework that is late</p>' } };
    if (/\/modules$/.test(p)) return { body: [{ id: '4', name: 'Homework policy', items: [{ id: '5', title: 'Late work', html_url: 'x' }] }] };
    if (/\/assignments$/.test(p)) return { body: [{ id: '2', name: 'Homework that is late', description: '' }, { id: '3', name: 'Essay', description: 'About whales' }] };
    if (/\/pages$/.test(p)) return { body: [{ page_id: '6', url: 'a', title: 'Rules', body: 'late homework policy' }, { page_id: '8', url: 'b', title: 'Welcome', body: 'Hi' }] };
    if (/discussion_topics|\/files$/.test(p)) return { body: [] };
    return null;
  }, 'search_course_content', { course_id: '1', query: 'late homework policy' }, (c) => {
    assert.equal(c.calls.filter((x) => /\/pages\//.test(x.path)).length, 0, 'page bodies come with the list');
  });
  const out = JSON.parse(text(r));
  assert.deepEqual(out.hits.map((h) => h.type), ['page', 'syllabus', 'module', 'assignment']);
  assert.equal(out.could_not_check, undefined);
});

test('on an older Canvas that leaves page text out of the list, each page is opened', async () => {
  const r = await run((m, p) => (/\/pages$/.test(p) ? { body: [{ page_id: '6', url: 'a', title: 'Rules' }] } : /\/pages\/a$/.test(p) ? { body: { page_id: '6', title: 'Rules', body: 'late homework' } } : null), 'search_course_content', { course_id: '1', query: 'late homework' });
  assert.match(text(r), /"page"/);
});

test('smart_search falls back to the keyword search', async () => {
  const r = await run((m, p) => (/smartsearch/.test(p) ? { status: 404, body: {} } : null), 'smart_search', { course_id: '1', query: 'reading' });
  assert.match(text(r), /hit_count/);
  assert.match(text(r), /assignment/);
});

test('searching every course goes on past a closed tab and names it', async () => {
  const r = await run((m, p) => (/\/courses\/1\/assignments$/.test(p) ? refused : null), 'grep_all_courses', { query: 'x' });
  const out = JSON.parse(text(r));
  assert.ok(out.hits.some((h) => h.course_id === '1' && h.type === 'file'));
  assert.match(out.could_not_check.join(), /assignments in Sample 1/);
});

test('a peer review whose work could not be opened says so', async () => {
  const r = await run((m, p) => (p === '/planner/items' ? { body: [{ plannable_type: 'assessment_request', course_id: '1', html_url: '/courses/1/assignments/2/submissions/9', plannable: { title: 'Essay', workflow_state: 'assigned' } }] } : /submissions\/9$/.test(p) ? refused : null), 'list_my_peer_reviews', {});
  assert.match(text(r), /couldn't open/i);
});

test('modules: one item can be enough, and a percentage is put in words', async () => {
  const items = [{ id: '1', title: 'A', completion_requirement: { type: 'min_percentage', min_percentage: 70 } }, { id: '2', title: 'B', completion_requirement: { type: 'must_view' } }];
  const r = await run((m, p) => (/\/modules$/.test(p) ? { body: [{ id: '4', name: 'M', state: 'started', requirement_type: 'one', items }] } : null), 'next_module_items', { course_id: '1' });
  assert.match(text(r), /Score at least 70%/);
  assert.match(text(r), /any one of these/i);
});

test('quizzes: extra time comes from your own attempt, and New Quizzes from the assignment list', async () => {
  const quiz = (m, p) => (/quizzes\/3\/submission$/.test(p) ? { body: { quiz_submissions: [{ extra_time: 30, extra_attempts: 1 }] } } : /quizzes\/3$/.test(p) ? { body: { id: '3', title: 'Quiz', time_limit: 60, allowed_attempts: 1 } } : null);
  const extra = JSON.parse(text(await run(quiz, 'get_quiz_extensions', { course_id: '1', quiz_id: '3' })));
  assert.equal(extra.extra_minutes, 30);
  assert.equal(extra.your_time_limit_minutes, 90);
  assert.equal(extra.your_attempts, 2);
  const none = await run((m, p) => (/submission$/.test(p) ? { status: 404, body: {} } : quiz(m, p)), 'get_quiz_extensions', { course_id: '1', quiz_id: '3' });
  assert.match(text(none), /ask your teacher/i);

  const list = (m, p) => (/\/assignments$/.test(p) ? { body: [{ id: '2', name: 'Essay' }, { id: '5', name: 'Unit test', is_quiz_lti_assignment: true }] } : null);
  await run(list, 'list_new_quizzes', { course_id: '1' }, (c, r) => {
    assert.match(text(r), /Unit test/);
    assert.doesNotMatch(text(r), /Essay/);
  });
  await run(null, 'get_new_quiz', { course_id: '1', quiz_id: '5' }, (c) => assert.ok(c.calls.some((x) => x.path === '/courses/1/assignments/5')));
  const items = await run(null, 'get_new_quiz_items', { course_id: '1', quiz_id: '5' }, (c) => assert.ok(!c.calls.some((x) => /items/.test(x.path))));
  assert.match(text(items), /doesn't share/);
});

test('the profile leaves out the private calendar link', async () => {
  const r = await run((m, p) => (/\/profile$/.test(p) ? { body: { id: '1', name: 'Alex', primary_email: 'a@example.edu', calendar: { ics: `${BASE}/feeds/secret.ics` } } } : null), 'get_my_profile', {});
  assert.match(text(r), /Alex/);
  assert.doesNotMatch(text(r), /secret/);
});

test('the letter scale says which one the course uses, in words', async () => {
  const r = await run((m, p) => (p === '/courses/1' ? { body: { id: '1', name: 'Bio', grading_standard_id: 12 } } : /grading_standards$/.test(p) ? { body: [{ id: 11, title: 'Old', grading_scheme: [{ name: 'P', value: 0.5 }] }, { id: 12, title: 'Bio scale', grading_scheme: [{ name: 'A-', value: 0.9 }, { name: 'F', value: 0 }] }] } : null), 'get_grading_standard', { course_id: '1' });
  const out = JSON.parse(text(r));
  assert.deepEqual(out.in_use, { title: 'Bio scale', letters: ['A- from 90%', 'F from 0%'] });
  assert.deepEqual(out.other_scales, ['Old']);
});

test('get_unposted_grades lists turned-in work that has no grade to see yet', async () => {
  const r = await run((m, p) => (/students\/submissions$/.test(p) ? { body: [
    { submitted_at: '2026-10-01T00:00:00Z', score: null, assignment: { id: '1', name: 'Waiting' } },
    { submitted_at: '2026-10-01T00:00:00Z', score: 9, assignment: { id: '2', name: 'Graded' } },
    { submitted_at: null, score: null, assignment: { id: '3', name: 'Not turned in' } }] } : null), 'get_unposted_grades', { course_id: '1' });
  assert.match(text(r), /Waiting/);
  assert.doesNotMatch(text(r), /"Graded"|Not turned in/);
});

test('answers are not padded with indentation', async () => {
  assert.doesNotMatch(text(await run(null, 'list_courses', {})), /\n {2}/);
});

test('ticking off a module item asks first and names it, because the teacher sees it', async () => {
  for (const name of ['mark_module_item_done', 'mark_module_item_read']) {
    await run((m, p) => (/items\/3$/.test(p) ? { body: { id: '3', title: 'Read chapter 2' } } : null), name, { course_id: '1', module_id: '2', item_id: '3' }, (c, r) => {
      assert.match(text(r), /Read chapter 2/);
      assert.match(text(r), /teacher/i);
      assert.deepEqual(c.calls.filter((x) => x.method !== 'GET'), []);
    });
  }
});

test('a course download keeps the course\'s folders and skips what is already there', async () => {
  const files = [{ id: '1', folder_id: '11', display_name: 'notes.txt', size: 5, url: `${BASE}/files/1/download` }, { id: '2', folder_id: '12', display_name: 'notes.txt', size: 5, url: `${BASE}/files/2/download` }, { id: '3', folder_id: '10', display_name: 'top.txt', size: 5, url: `${BASE}/files/3/download` }];
  const folders = [{ id: '10', full_name: 'course files' }, { id: '11', full_name: 'course files/Week 1' }, { id: '12', full_name: 'course files/../Week 2' }];
  const c = await connect({ override: (m, p) => (/\/folders$/.test(p) ? { body: folders } : /courses\/1\/files$/.test(p) ? { body: files } : /download$/.test(p) ? { body: 'hello' } : null) });
  try {
    const go = async () => JSON.parse(text(await c.client.callTool({ name: 'download_all_course_files', arguments: { course_id: '1' } })));
    const first = await go();
    assert.deepEqual(first.files.map((f) => f.file.replaceAll('\\', '/')), ['Week 1/notes.txt', 'Week 2/notes.txt', 'top.txt']);
    const before = c.calls.filter((x) => /download/.test(x.path)).length;
    const again = await go();
    assert.equal(again.already_there, 3);
    assert.equal(c.calls.filter((x) => /download/.test(x.path)).length, before);
  } finally { await c.close(); }
});

test('list_courses mentions courses that have not started and invitations', async () => {
  const r = await run((m, p, u) => (p === '/courses' && /invited_or_pending/.test(u.search) ? { body: [{ id: '7', name: 'Chem 2', start_at: '2027-01-12T15:00:00Z', enrollments: [{ enrollment_state: 'active' }] }, { id: '8', name: 'Art', enrollments: [{ enrollment_state: 'invited' }] }] } : p === '/courses' ? { body: [] } : null), 'list_courses', {});
  assert.match(text(r), /Chem 2 \(starts .*Jan 12/);
  assert.match(text(r), /Art \(.*invitation/);
});
