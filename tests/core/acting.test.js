// Everything that reaches other people: nothing goes out without a real yes, and the preview says who, what and what is wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { connect, confirmed } from './fake-canvas.js';
import { confirmMessage } from '../../core/registry.js';

const ASKS = { clientCapabilities: { elicitation: {} } };
const MESSAGE = { recipients: ['5'], subject: 'Hi', body: 'Hello' };
const person = (id, name) => ({ id, name });
/** People lookups the way Canvas answers them: by user_id, or the members of a context. */
const people = (m, p, u) => {
  if (p !== '/conversations/find_recipients') return undefined;
  const id = u.searchParams.get('user_id');
  if (id) return { body: id === '404' ? [] : [person(id, `Person ${id}`)] };
  if (u.searchParams.get('context') === 'course_1_teachers') return { body: [person('7', 'Prof. Lee'), person('8', 'Dr. Kim')] };
  return { body: [] };
};
const sent = (calls) => calls.filter((c) => c.method !== 'GET');
const text = (r) => r.content[0].text;

test('a question that fails or goes unanswered never lets the AI confirm by itself', async () => {
  const calls = [];
  const s = await connect({ ...ASKS, calls, override: people, onElicit: () => { throw new Error('window closed'); } });
  const r = await confirmed(s.client, 'send_message', MESSAGE);
  assert.equal(sent(calls).length, 0);
  assert.match(text(r), /No answer/);
  assert.doesNotMatch(text(r), /confirm_token="/);
  await s.close();
});

test('a yes that comes after Stop sends nothing', async () => {
  const calls = [];
  let answer;
  let asked;
  const shown = new Promise((r) => { asked = r; });
  const s = await connect({ ...ASKS, calls, override: people, onElicit: () => { asked(); return new Promise((r) => { answer = r; }); } });
  const stop = new AbortController();
  const call = s.client.callTool({ name: 'send_message', arguments: MESSAGE }, undefined, { signal: stop.signal }).catch(() => null);
  await shown;
  stop.abort();
  await new Promise((r) => { setTimeout(r, 20); });
  answer({ action: 'accept', content: { confirm: true } });
  await call;
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(sent(calls).length, 0);
  await s.close();
});

test('pressing Accept is the yes, with no box to tick', async () => {
  const calls = [];
  const s = await connect({ ...ASKS, calls, override: people, onElicit: (req) => { assert.deepEqual(req.params.requestedSchema.properties, {}); return { action: 'accept', content: {} }; } });
  await s.client.callTool({ name: 'send_message', arguments: MESSAGE });
  assert.equal(sent(calls).length, 1);
  await s.close();
});

test('the question shows the whole message, or says how much is missing and shows the end', () => {
  const long = `${'a'.repeat(1500)} LAST SENTENCE`;
  assert.match(confirmMessage('send_message', { action: 'SEND', body: long }), /LAST SENTENCE/);
  const huge = confirmMessage('send_message', { action: 'SEND', body: `${'a'.repeat(9000)} LAST SENTENCE` });
  assert.match(huge, /more characters not shown/);
  assert.match(huge, /LAST SENTENCE/);
});

test('a message preview names every person, explains groups, and refuses an unknown ID', async () => {
  const s = await connect({ override: people });
  const r = text(await s.client.callTool({ name: 'send_message', arguments: { ...MESSAGE, recipients: ['901', 'course_1_teachers'] } }));
  assert.match(r, /Person 901/);
  assert.match(r, /2 people: Prof\. Lee, Dr\. Kim/);
  assert.match(r, /see each other's replies/);
  const unknown = await s.client.callTool({ name: 'send_message', arguments: { ...MESSAGE, recipients: ['404'] } });
  assert.ok(unknown.isError);
  assert.match(text(unknown), /404/);
  await s.close();
});

test('approvals name the group, the people and the post, not just numbers', async () => {
  const override = (m, p, u) => people(m, p, u) || (m !== 'GET' ? undefined
    : p === '/groups/9' ? { body: { id: '9', name: 'Lab team 4', members_count: 3 } }
      : /entry_list$/.test(p) ? { body: [{ id: '3', user_name: 'Sam', message: '<p>Mitosis has four phases</p>' }] }
        : p === '/conversations/1' ? { body: { id: '1', subject: 'Field trip', participants: [person('5', 'Ana')] } } : undefined);
  const s = await connect({ override });
  const show = async (name, args) => text(await s.client.callTool({ name, arguments: args }));
  assert.match(await show('join_group', { group_id: '9' }), /Lab team 4/);
  assert.match(await show('leave_group', { group_id: '9' }), /Lab team 4/);
  assert.match(await show('add_recipients', { conversation_id: '1', recipients: ['901'] }), /Field trip[\s\S]*Person 901|Person 901[\s\S]*Field trip/);
  assert.match(await show('batch_update_conversations', { conversation_ids: ['1'], event: 'destroy' }), /DELETE[\s\S]*Field trip/);
  assert.match(await show('reply_to_entry', { course_id: '1', topic_id: '2', entry_id: '3', message: 'x' }), /Sam[\s\S]*Mitosis/);
  assert.match(await show('edit_my_entry', { course_id: '1', topic_id: '2', entry_id: '3', message: 'x' }), /Mitosis/);
  await s.close();
});

const assignment = (more = {}) => (m, p) => (m === 'GET' && p === '/courses/1/assignments/2'
  ? { body: { id: '2', name: 'Lab report', submission_types: ['online_upload', 'online_text_entry', 'online_url'], points_possible: 10, allowed_attempts: -1, submission: { attempt: 0 }, ...more } }
  : m === 'GET' && p === '/courses/1' ? { body: { id: '1', name: 'Biology' } } : undefined);
const WORK = { course_id: '1', assignment_id: '2' };

test('the note to the teacher is sent where Canvas reads it', async () => {
  const calls = [];
  const s = await connect({ calls, override: assignment() });
  for (const [name, args] of [['submit_assignment_text', { body: 'My report' }], ['submit_assignment_url', { url: 'https://x.example' }]]) {
    await confirmed(s.client, name, { ...WORK, ...args, comment: 'Sorry it is late' });
    const body = sent(calls).pop().body;
    assert.deepEqual(body.comment, { text_comment: 'Sorry it is late' }, name);
    assert.equal(body.submission.comment, undefined, name);
  }
  await s.close();
});

test('plain text keeps its paragraphs and signs, and HTML is left as it is', async () => {
  const calls = [];
  const s = await connect({ calls, override: assignment() });
  await confirmed(s.client, 'submit_assignment_text', { ...WORK, body: 'If x < 5\nthen y.\n\nSecond part.' });
  assert.equal(sent(calls).pop().body.submission.body, '<p>If x &lt; 5<br>then y.</p>\n<p>Second part.</p>');
  await confirmed(s.client, 'submit_assignment_text', { ...WORK, body: '<p>Done <em>here</em></p>' });
  assert.equal(sent(calls).pop().body.submission.body, '<p>Done <em>here</em></p>');
  await s.close();
});

test('handing in is refused before anything is uploaded when Canvas would not count it', async () => {
  const cases = [
    [{ locked_for_user: true, lock_at: '2026-01-05T04:59:00Z' }, 'submit_assignment_text', { body: 'x' }, /closed/i],
    [{ submission_types: ['online_upload'] }, 'submit_assignment_text', { body: 'x' }, /doesn't take text/i],
    [{ submission_types: ['online_upload'], allowed_extensions: ['pdf'] }, 'submit_assignment_file', { file: 'photo.heic' }, /only takes pdf/i],
    [{ allowed_attempts: 1, submission: { attempt: 1, submitted_at: '2026-01-01T00:00:00Z' } }, 'submit_assignment_url', { url: 'https://x.example' }, /no attempts left/i],
  ];
  for (const [more, name, { file, ...args }, why] of cases) {
    const calls = [];
    const s = await connect({ calls, override: assignment(more) });
    if (file) { args.file_path = path.join(s.dir, file); fs.writeFileSync(args.file_path, 'x'); }
    const r = await confirmed(s.client, name, { ...WORK, ...args });
    assert.ok(r.isError, name);
    assert.match(text(r), why);
    assert.equal(sent(calls).length, 0);
    await s.close();
  }
});

test('the preview before handing in has the course, the note and what to watch out for', async () => {
  const s = await connect({ override: assignment({ group_category_id: '4', due_at: '2026-01-01T00:00:00Z', submission: { attempt: 1, submitted_at: '2025-12-30T00:00:00Z' } }) });
  const r = text(await s.client.callTool({ name: 'submit_assignment_text', arguments: { ...WORK, body: 'three words here', comment: 'Hello' } }));
  for (const expected of [/Biology/, /whole group/, /late/i, /replaces/i, /"note_to_teacher":\s*"Hello"/, /"attempts":\s*"1 used, no limit"/, /"words":\s*3/]) assert.match(r, expected);
  await s.close();
});

test('several files go in as one submission, with files already in Canvas, and a receipt comes back', async () => {
  const calls = [];
  let done = false;
  const s = await connect({ calls, override: (m, p, u) => {
    if (m === 'POST' && p.endsWith('/submissions/self/files')) return { body: { upload_url: 'https://canvas.example.edu/upload', upload_params: {} } };
    if (p === '/upload' || u.pathname === '/upload') return { body: { id: `up${calls.length}` } };
    if (m === 'POST' && p.endsWith('/submissions')) { done = true; return { body: { id: '1', attempt: 2, submitted_at: '2026-01-02T00:00:00Z' } }; }
    if (done && p.endsWith('/submissions/self')) return { body: { id: '1', attempt: 2, submitted_at: '2026-01-02T00:00:00Z', late: false, attachments: [{ display_name: 'a.txt', size: 5 }, { display_name: 'b.txt', size: 5 }], submission_comments: [{ comment: 'Both files' }] } };
    if (p === '/files/77') return { body: { id: '77', display_name: 'c.txt', size: 5 } };
    return assignment()(m, p);
  } });
  const files = ['a.txt', 'b.txt'].map((n) => { const f = path.join(s.dir, n); fs.writeFileSync(f, n); return f; });
  const r = await confirmed(s.client, 'submit_assignment_file', { ...WORK, file_paths: files, file_ids: ['77'], comment: 'Both files' });
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/submissions')).length, 1);
  const body = calls.find((c) => c.method === 'POST' && c.path.endsWith('/submissions')).body;
  assert.equal(body.submission.file_ids.length, 3);
  assert.match(text(r), /"receipt"[\s\S]*a\.txt[\s\S]*b\.txt/);
  assert.match(text(r), /"note_to_teacher_arrived":\s*true/);
  assert.equal(calls.find((c) => c.path.endsWith('/submissions/self/files')).body.content_type, undefined);
  await s.close();
});

test('a post to a group discussion goes to the student\'s own group', async () => {
  const calls = [];
  const s = await connect({ calls, override: (m, p) => {
    if (m === 'GET' && p === '/courses/1/discussion_topics/2') return { body: { id: '2', title: 'Week 3', group_topic_children: [{ id: '21', group_id: '8' }, { id: '22', group_id: '9' }] } };
    if (p === '/users/self/groups') return { body: [{ id: '9', name: 'Team Blue' }] };
    return undefined;
  } });
  const args = { course_id: '1', topic_id: '2', message: 'Hi' };
  assert.match(text(await s.client.callTool({ name: 'post_entry', arguments: args })), /Team Blue/);
  await confirmed(s.client, 'post_entry', args);
  assert.equal(sent(calls).pop().path, '/groups/9/discussion_topics/22/entries');
  await s.close();
});

test('a thread shows the newest posts, counts what it leaves out, and says what you wrote', async () => {
  const seen = [];
  const reply = (id, user, parent) => ({ id, user_id: user, parent_id: parent, message: `<p>post ${id}</p>`, created_at: '2026-01-01T00:00:00Z' });
  const s = await connect({ override: (m, p, u) => {
    if (!p.endsWith('/view')) return undefined;
    seen.push(u.searchParams.get('include_new_entries'));
    return { body: { participants: [{ id: '1', display_name: 'Me' }, { id: '6', display_name: 'Ana' }], view: [{ ...reply('10', '6'), replies: [reply('11', '1', '10')] }, reply('12', '6')], new_entries: [reply('13', '1', null)] } };
  } });
  const show = async (args) => JSON.parse(text(await s.client.callTool({ name: 'get_full_topic_view', arguments: { course_id: '1', topic_id: '2', ...args } })).replace(/^[^{]*/, ''));
  const all = await show({});
  assert.deepEqual([seen[0], all.entries_returned, all.entries.length, all.your_posts, all.your_replies], ['1', 4, 3, 1, 1]);
  assert.deepEqual((({ entries_returned: n, not_shown: h }) => [n, h])(await show({ max_entries: 1 })), [1, 3]);
  await s.close();
});

test('"post first" and a closed assignment are explained as what they are', async () => {
  const s = await connect({ override: (m, p) => (p.endsWith('/view') ? { status: 403, body: { errors: [{ message: 'require_initial_post' }] } } : undefined) });
  assert.match(text(await s.client.callTool({ name: 'get_full_topic_view', arguments: { course_id: '1', topic_id: '2' } })), /post .*before you can read/i);
  await s.close();
});

test('peer reviews are the ones you owe, with the work, and the preview names the classmate', async () => {
  const s = await connect({ override: (m, p) => {
    if (p === '/planner/items') return { body: [{ plannable_type: 'assessment_request', plannable_id: '4', course_id: '1', context_name: 'Biology', html_url: '/courses/1/assignments/2/submissions/6', plannable: { title: 'Lab report', todo_date: '2027-01-02T00:00:00Z' }, submissions: false }] };
    if (p === '/courses/1/assignments/2/submissions/6') return { body: { id: '3', user_id: '6', user: { display_name: 'Ana' }, body: '<p>Her work</p>', attachments: [{ id: '55', display_name: 'ana.pdf' }] } };
    return assignment({ peer_reviews: true })(m, p);
  } });
  const list = text(await s.client.callTool({ name: 'list_my_peer_reviews', arguments: {} }));
  assert.match(list, /"student_id":\s*"6"/);
  assert.match(list, /ana\.pdf/);
  assert.match(text(await s.client.callTool({ name: 'submit_peer_review', arguments: { ...WORK, student_id: '6', comment: 'Nice' } })), /Ana[\s\S]*Lab report|Lab report[\s\S]*Ana/);
  await s.close();
});

test('an ordinary event cannot be cancelled as if it were an appointment', async () => {
  const calls = [];
  const s = await connect({ calls, override: (m, p) => (m === 'GET' && p === '/calendar_events/5' ? { body: { id: '5', title: 'Dentist' } } : undefined) });
  const r = await confirmed(s.client, 'cancel_reservation', { event_id: '5' });
  assert.ok(r.isError);
  assert.equal(sent(calls).length, 0);
  await s.close();
});

test('the brief tells the truth about hidden grades, paper work and the late policy', async () => {
  const brief = async (more) => {
    const s = await connect({ override: (m, p) => (/late_policy$/.test(p) ? { status: 401, body: { status: 'unauthorized' } } : assignment(more)(m, p)) });
    const r = text(await s.client.callTool({ name: 'assignment_brief', arguments: WORK }));
    await s.close();
    return r;
  };
  assert.match(await brief({ submission: { workflow_state: 'graded', score: null } }), /hasn't released the grade/);
  const paper = await brief({ submission_types: ['on_paper'] });
  assert.match(paper, /handed in outside Canvas/);
  assert.match(paper, /doesn't show the late policy to students/);
  assert.match(await brief({ submission: { workflow_state: 'graded', score: 4, redo_request: true } }), /asked you to redo/);
});

test('find_recipients keeps to its limit, and topic and assignment lists carry the date without the full text', async () => {
  const s = await connect({ override: (m, p) => (p === '/conversations/find_recipients' ? { body: Array.from({ length: 50 }, (_, i) => person(String(i), `P${i}`)) }
    : p === '/courses/1/discussion_topics' ? { body: [{ id: '2', title: 'Week 3', assignment: { due_at: '2027-02-01T04:59:00Z', points_possible: 5, description: 'LONG TEXT' } }] }
      : p === '/courses/1/assignments' ? { body: [{ id: '2', name: 'Essay', submission: { score: 5, body: 'MY WHOLE ESSAY' } }] } : undefined) });
  const show = async (name, args) => text(await s.client.callTool({ name, arguments: args }));
  assert.equal((await show('find_recipients', { search: 'P', limit: 3 })).match(/"P\d+"/g).length, 3);
  const topics = await show('list_topics', { course_id: '1' });
  assert.match(topics, /"due_at":\s*"2027-02-01/);
  assert.doesNotMatch(topics, /LONG TEXT/);
  const work = await show('list_assignments', { course_id: '1' });
  assert.match(work, /"score":\s*5/);
  assert.doesNotMatch(work, /MY WHOLE ESSAY/);
  await s.close();
});

test('a thread Canvas is still preparing is read the slower way', async () => {
  const s = await connect({ env: { CANVAS_MAX_RETRIES: '0' }, override: (m, p) => (p.endsWith('/view') ? { status: 503, body: {} }
    : p.endsWith('/entries') ? { body: [{ id: '10', user_id: '6', user_name: 'Ana', message: 'First', created_at: '2026-01-01T00:00:00Z', recent_replies: [{ id: '11', user_id: '7', user_name: 'Ben', message: 'Second', created_at: '2026-01-02T00:00:00Z' }] }] } : undefined) });
  const r = text(await s.client.callTool({ name: 'get_full_topic_view', arguments: { course_id: '1', topic_id: '2' } }));
  assert.match(r, /First[\s\S]*Ben[\s\S]*Second/);
  await s.close();
});

test('rubric scores in a peer review go through the rubric, or nothing is sent', async () => {
  for (const [associations, expected] of [[[{ id: '31', association_id: '2', association_type: 'Assignment' }], ['/courses/1/submissions', '/courses/1/rubric_associations/31/rubric_assessments']], [undefined, []]]) {
    const calls = [];
    const s = await connect({ calls, override: (m, p) => (p === '/courses/1/rubrics/8' ? { body: { id: '8', associations } } : assignment({ rubric_settings: { id: '8' } })(m, p)) });
    const r = await confirmed(s.client, 'submit_peer_review', { ...WORK, student_id: '6', comment: 'Nice', rubric_assessment: { _1: { points: 4 } } });
    const posted = sent(calls);
    assert.equal(posted.length, expected.length, text(r));
    if (expected.length) {
      const scores = posted.find((c) => c.path === expected[1]).body;
      assert.deepEqual(scores.rubric_assessment, { user_id: '6', assessment_type: 'peer_review', criterion__1: { points: 4 } });
      assert.equal(posted.find((c) => c.method === 'PUT').body.rubric_assessment, undefined);
    } else assert.match(text(r), /on the Canvas page/);
    await s.close();
  }
});
