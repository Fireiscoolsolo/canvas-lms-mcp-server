// "What is due?" must be right in the evening, on a clock-change day, in another time zone, and when Canvas refuses a part.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from './fake-canvas.js';
import { makeDates, relativeTime } from '../../core/format.js';
import { parseClock, planStudyBlocks } from '../../core/study-plan.js';
import { buildIcs, deadlineEvent } from '../../core/ics.js';

const item = (id, due, more = {}) => ({ plannable_type: 'assignment', plannable_id: id, course_id: '1', html_url: `/courses/1/assignments/${id}`, context_name: 'Biology', plannable: { title: `Work ${id}`, due_at: due, points_possible: 10 }, plannable_date: due, submissions: { submitted: false, excused: false, graded: false }, ...more });
const COURSES = [{ id: '1', name: 'Biology', enrollments: [{ type: 'student', computed_current_score: 41 }] }];

/** Canvas's rules for /planner/items: a bare date is the START of that day, and incomplete_items keeps excused and graded work. */
function canvas({ items = [], refuse = [], answers = {}, seen = [] } = {}) {
  const at = (v) => (/^\d{4}-\d\d-\d\d$/.test(v) ? Date.parse(`${v}T05:00:00Z`) : Date.parse(v));
  return (method, p, u) => {
    seen.push({ method, p, q: u.searchParams });
    if (refuse === 'token') return { status: 401, body: { errors: [{ message: 'Invalid access token.' }] } };
    if (refuse.some((r) => r.test(p))) return { status: 403, body: { status: 'unauthorized', errors: [{ message: 'user not authorized to perform that action' }] } };
    for (const [path, body] of Object.entries(answers)) if (p === path) return { body: typeof body === 'function' ? body(u) : body };
    if (p === '/planner/items') return { body: items.filter((i) => { const t = Date.parse(i.plannable_date); return t >= at(u.searchParams.get('start_date')) && t <= at(u.searchParams.get('end_date')); }) };
    if (p === '/courses') return { body: COURSES.map((c) => (u.searchParams.getAll('include[]').includes('total_scores') ? c : { id: c.id, name: c.name })) };
    if (/missing_submissions|calendar_events|activity_stream|discussion_topics|announcements|conversations$|\/planner\/overrides/.test(p)) return { body: [] };
    if (/unread_count$/.test(p)) return { body: { unread_count: '0' } };
    return undefined;
  };
}
async function at(now, opts, run, env = {}) {
  mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const s = await connect({ env, override: canvas(opts) });
  try {
    await run(async (name, args = {}) => {
      const r = await s.client.callTool({ name, arguments: args });
      const text = r.content[0].text;
      const start = text.search(/^\s*[[{]/m);
      let data; try { data = JSON.parse(text.slice(start)); } catch { /* an error message */ }
      return { text, data, error: r.isError };
    });
  } finally { await s.close(); mock.timers.reset(); }
}
const MORNING = '2026-11-10T14:00:00Z'; // 9:00 AM in New York

test('today and tomorrow are whole days, up to 11:59 PM', async () => {
  const items = [item('1', '2026-11-11T04:59:00Z'), item('2', '2026-11-12T04:59:00Z')];
  await at(MORNING, { items }, async (call) => {
    const { data } = await call('daily_briefing');
    assert.deepEqual([data.due_today.map((x) => x.title), data.due_tomorrow.map((x) => x.title)], [['Work 1'], ['Work 2']]);
    const day = await call('list_planner_items', { start_date: '2026-11-10', end_date: '2026-11-10' });
    assert.deepEqual(day.data.items.map((x) => x.title), ['Work 1']);
  });
});

test('on the night the clocks go back, tomorrow is the next calendar day', async () => {
  await at('2026-11-01T04:30:00Z', { items: [item('1', '2026-11-02T04:59:00Z'), item('2', '2026-11-03T04:59:00Z')] }, async (call) => {
    const { data } = await call('daily_briefing');
    assert.deepEqual([data.due_today.length, data.due_tomorrow.map((x) => x.title)], [1, ['Work 2']]);
  });
});

test('announcements and lectures are not "due"', async () => {
  const items = [item('5', '2026-11-10T20:00:00Z', { plannable_type: 'announcement', plannable: { title: 'Welcome back everyone!' } }),
    item('6', '2026-11-10T20:00:00Z', { plannable_type: 'calendar_event', plannable: { title: 'Lecture', start_at: '2026-11-10T20:00:00Z' } })];
  await at(MORNING, { items }, async (call) => {
    assert.deepEqual((await call('daily_briefing')).data.due_today, []);
    assert.doesNotMatch((await call('study_plan')).text, /Welcome back|Lecture/);
    const list = (await call('list_planner_items')).data.items;
    assert.deepEqual(list.map((x) => [x.due_at, x.posted_at, x.starts_at]), [[undefined, '2026-11-10T20:00:00Z', undefined], [undefined, undefined, '2026-11-10T20:00:00Z']]);
  });
});

test('excused, graded and checked-off work is not planned, ranked or counted', async () => {
  const due = '2026-11-14T04:59:00Z';
  const items = [item('1', due, { submissions: { excused: true } }), item('2', due, { submissions: { graded: true } }), item('3', due, { planner_override: { marked_complete: true } }), item('4', due)];
  await at(MORNING, { items }, async (call) => {
    assert.equal((await call('get_week_ahead')).data.total_points_at_stake, 10);
    assert.deepEqual((await call('study_priority_ranking')).data.ranked.map((x) => x.title), ['Work 4']);
    assert.deepEqual((await call('study_plan')).data.per_item.map((x) => x.title), ['Work 4']);
    assert.equal((await call('get_workload_forecast')).data.forecast[0].items, 1);
    assert.deepEqual((await call('list_upcoming_assignments')).data.map((x) => [x.title, x.course]), [['Work 4', 'Biology']]);
  });
});

test('a rejected token is an error in every overview, never "nothing due"', async () => {
  await at(MORNING, { refuse: 'token' }, async (call) => {
    for (const name of ['daily_briefing', 'get_week_ahead', 'get_all_unread', 'semester_snapshot', 'semester_wrap_up', 'diff_since_last_check', 'study_plan', 'list_overdue_assignments', 'recent_feedback']) {
      const r = await call(name);
      assert.ok(r.error, `${name} answered: ${r.text.slice(0, 120)}`);
      assert.match(r.text, /token was rejected/, name);
    }
  });
});

test('a part Canvas refuses is named, and its number is left out', async () => {
  await at(MORNING, { refuse: [/planner\/items/] }, async (call) => {
    const week = (await call('get_week_ahead')).data;
    assert.deepEqual([week.could_not_check, week.total_due], [['what is due'], undefined]);
    assert.deepEqual((await call('daily_briefing')).data.could_not_check, ['what is due']);
  });
  await at(MORNING, { refuse: [/missing_submissions/] }, async (call) => {
    for (const name of ['semester_snapshot', 'semester_wrap_up', 'daily_briefing']) {
      const { data } = await call(name);
      assert.deepEqual(data.could_not_check, ['missing work'], name);
      assert.ok(!data.total_missing && !data.missing_count, name);
    }
  });
});

test('refused permission is not called a rejected token, whatever language the account uses', async () => {
  const answers = {};
  const s = await connect({ override: (m, p) => (/^\/courses\/1$/.test(p) ? { status: 401, body: { status: 'unauthorized', errors: [{ message: 'el usuario no tiene permiso' }] } } : undefined) });
  const r = await s.client.callTool({ name: 'get_course', arguments: { course_id: '1' } });
  assert.match(r.content[0].text, /isn't allowed/, String(answers));
  await s.close();
});

test('"what is new?" only moves its mark after a successful look without a date', async () => {
  let down = true;
  const stream = [{ id: '1', type: 'Submission', title: 'Quiz 1', updated_at: '2026-11-09T12:00:00Z', score: 9 }];
  const s = await connect({ override: (m, p) => (/activity_stream$/.test(p) ? (down ? { status: 403, body: {} } : { body: stream }) : undefined) });
  mock.timers.enable({ apis: ['Date'], now: new Date(MORNING) });
  const call = (args = {}) => s.client.callTool({ name: 'diff_since_last_check', arguments: args });
  try {
    assert.ok((await call()).isError);
    down = false;
    await call({ since: '2026-11-10T00:00:00Z' });
    assert.match((await call()).content[0].text, /"changed_items":\s*1/);
    assert.match((await call()).content[0].text, /"changed_items":\s*0/);
  } finally { mock.timers.reset(); await s.close(); }
});

test('"what is new?" reads on until the last check and says when it had to stop', async () => {
  const page = (n) => Array.from({ length: 100 }, (_, i) => ({ id: `${n}-${i}`, type: 'Message', title: 'x', updated_at: new Date(Date.parse(MORNING) - (n * 100 + i) * 60000).toISOString() }));
  const answers = { '/users/self/activity_stream': (u) => page(Number(u.searchParams.get('page') || 1)) };
  const s = await connect({ override: (m, p, u) => (p === '/users/self/activity_stream' ? { body: answers[p](u), headers: { link: `<https://canvas.example.edu/api/v1/users/self/activity_stream?page=${Number(u.searchParams.get('page') || 1) + 1}>; rel="next"` } } : undefined) });
  mock.timers.enable({ apis: ['Date'], now: new Date(MORNING) });
  try {
    const r = await s.client.callTool({ name: 'diff_since_last_check', arguments: { since: new Date(Date.parse(MORNING) - 250 * 60000).toISOString() } });
    assert.match(r.content[0].text, /"changed_items":\s*150/);
  } finally { mock.timers.reset(); await s.close(); }
});

test('course_health_check trusts Canvas about what is missing', async () => {
  const past = '2026-10-01T00:00:00Z';
  const row = (id, sub, asg = {}) => ({ id, assignment: { id, name: `A${id}`, points_possible: 50, due_at: past, ...asg }, score: null, workflow_state: 'unsubmitted', ...sub });
  const subs = [row('1', { excused: true }), row('2', {}, { submission_types: ['on_paper'] }), row('3', { score: 0, workflow_state: 'graded', missing: true }), row('4', { score: 45, workflow_state: 'graded' })];
  await at(MORNING, { answers: { '/courses/1/students/submissions': subs, '/courses/1': { id: '1', name: 'Bio', enrollments: [] } } }, async (call) => {
    const { data } = await call('course_health_check', { course_id: '1' });
    assert.deepEqual([data.counts.missing, data.counts.graded, data.counts.excused, data.points_lost_to_missing], [1, 1, 1, 50]);
    assert.equal(data.missing[0].name, 'A3');
  });
});

test('overviews know the grade in each course, and a weak course ranks first', async () => {
  const courses = [{ id: '1', name: 'Failing', enrollments: [{ type: 'student', computed_current_score: 41 }] }, { id: '2', name: 'New', enrollments: [{ type: 'student' }] }];
  const items = [item('1', '2026-11-13T04:59:00Z'), item('2', '2026-11-13T04:59:00Z', { course_id: '2' })];
  await at(MORNING, { items, answers: { '/courses': (u) => (u.searchParams.getAll('include[]').includes('total_scores') ? courses : courses.map(({ id, name }) => ({ id, name }))) } }, async (call) => {
    assert.equal((await call('semester_snapshot')).data.courses[0].current_score, 41);
    assert.deepEqual((await call('study_priority_ranking')).data.ranked.map((x) => x.course), ['Failing', 'New']);
  });
});

test('calendars cover every course, ten at a time', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: String(i + 1), name: `C${i + 1}` }));
  for (const name of ['daily_briefing', 'study_plan', 'list_calendar_events', 'get_week_ahead']) {
    const seen = [];
    await at(MORNING, { seen, answers: { '/courses': many } }, async (call) => {
      await call(name);
      const asked = seen.filter((x) => x.p === '/calendar_events').map((x) => x.q.getAll('context_codes[]'));
      assert.ok(asked.length && asked.every((c) => c.length <= 10), name);
      assert.equal(new Set(asked.flat().filter((c) => c.startsWith('course_'))).size, 12, name);
    });
  }
});

test('in the evening, today is still today', async () => {
  const seen = [];
  await at('2026-11-11T02:00:00Z', { seen }, async (call) => { // 9 PM on Nov 10 in New York
    await call('list_calendar_events');
    const q = seen.find((x) => x.p === '/calendar_events').q;
    assert.ok(Date.parse(q.get('start_date')) <= Date.parse('2026-11-11T02:00:00Z'), q.get('start_date'));
  });
});

test('study hours are in the student\'s zone, take am/pm, and may pass midnight', async () => {
  await at(MORNING, { items: [item('1', '2026-11-13T04:59:00Z')] }, async (call) => {
    const { data } = await call('study_plan', { day_start: '6pm', day_end: '9pm' });
    assert.equal(data.blocks[0].start, '2026-11-11T09:00:00.000Z'); // 6 PM in Tokyo
    assert.match((await call('study_plan', { day_start: 'after dinner' })).text, /isn't a time/);
  }, { CANVAS_TIMEZONE: 'Asia/Tokyo' });
  assert.deepEqual([parseClock('6pm'), parseClock('6:30 PM'), parseClock('12am'), parseClock('16:00'), parseClock('4'), parseClock('25:00')], [1080, 1110, 0, 960, 240, undefined]);
  const late = planStudyBlocks([{ title: 'x', due_at: '2026-11-14T00:00:00Z', hours: 5 }], { now: '2026-11-10T12:00:00Z', tz: 'UTC', dayStart: '20:00', dayEnd: '01:00', maxHoursPerDay: 5 });
  assert.equal(late.blocks.length, 5);
});

test('a study plan makes time for missing work that can still be handed in', async () => {
  const missing = [{ id: '9', name: 'Old essay', course_id: '1', points_possible: 20, due_at: '2026-11-01T04:59:00Z', course: { name: 'Biology' } }];
  await at(MORNING, { answers: { '/users/self/missing_submissions': missing } }, async (call) => {
    const { data } = await call('study_plan');
    assert.ok(data.blocks.some((b) => /Old essay/.test(b.title)));
    assert.match(JSON.stringify(data.per_item), /as soon as possible/);
  });
});

test('calendar files: exact reminders, all-day events, and no alarms for classes', () => {
  const due = deadlineEvent({ id: '1', title: 'Essay', due: '2026-11-13T04:59:00Z' });
  const text = buildIcs([due, { uid: 'e1', title: 'No school', start: '2026-11-11T05:00:00Z', end: '2026-11-11T05:00:00Z', allDay: '2026-11-11' }], { remindMinutes: 60 });
  assert.match(text, /TRIGGER;RELATED=END:-PT60M/);
  assert.match(text, /DTSTART;VALUE=DATE:20261111\r\nDTEND;VALUE=DATE:20261112/);
  assert.equal(text.match(/BEGIN:VALARM/g).length, 1);
});

test('time left is never rounded up, and dates near New Year keep their year', () => {
  const now = Date.parse('2026-11-13T13:00:00Z');
  assert.equal(relativeTime('2026-11-16T04:59:00Z', now), 'in 2 days');
  const { friendly, dayRange } = makeDates('America/New_York');
  assert.match(friendly('2027-01-02T04:59:00Z', Date.parse('2027-01-01T03:00:00Z')), /2027/); // still Dec 31, 2026 there
  assert.deepEqual(dayRange('2026-11-01', '2026-11-01'), { start_date: '2026-11-01T04:00:00.000Z', end_date: '2026-11-02T04:59:59.000Z' });
});

test('week ahead and unread lists include announcements and calendar events, as promised', async () => {
  const announcements = [{ id: '4', title: 'Class moved to room 12', read_state: 'unread', posted_at: '2026-11-10T10:00:00Z', context_code: 'course_1' }];
  const events = [{ id: '8', title: 'Field trip', start_at: '2026-11-12T15:00:00Z', context_name: 'Biology' }];
  await at(MORNING, { answers: { '/announcements': announcements, '/calendar_events': events } }, async (call) => {
    const week = (await call('get_week_ahead')).text;
    assert.match(week, /Class moved to room 12/);
    assert.match(week, /Field trip/);
    assert.match((await call('get_all_unread')).text, /Class moved to room 12/);
  });
});

test('one course that hides announcements does not hide the others', async () => {
  const two = [{ id: '1', name: 'Biology' }, { id: '2', name: 'Closed' }];
  const ann = (u) => { const codes = u.searchParams.getAll('context_codes[]'); return codes.includes('course_2') ? null : [{ id: '4', title: 'Hello', posted_at: MORNING, context_code: 'course_1' }]; };
  const s = await connect({ override: (m, p, u) => {
    if (p === '/courses') return { body: two };
    if (p === '/announcements') { const b = ann(u); return b ? { body: b } : { status: 403, body: { status: 'unauthorized' } }; }
    return undefined;
  } });
  const r = await s.client.callTool({ name: 'list_announcements', arguments: {} });
  assert.match(r.content[0].text, /Hello/);
  assert.match(r.content[0].text, /Closed/);
  await s.close();
});

test('exams without a date are still mentioned', async () => {
  await at(MORNING, { answers: { '/courses/1/assignments': [{ id: '3', name: 'Final exam', points_possible: 100 }], '/courses/1/assignment_groups': [], '/courses/1/quizzes': [] } }, async (call) => {
    const { data } = await call('find_exams');
    assert.deepEqual(data.no_date_yet, ['Final exam (Biology)']);
  });
});

test('an unknown time zone falls back to the computer\'s, and test_connection says so', async () => {
  const s = await connect({ env: { CANVAS_TIMEZONE: 'Eastern Time' } });
  assert.ok(new Intl.DateTimeFormat('en-US', { timeZone: s.built.cfg.tz }));
  assert.match((await s.client.callTool({ name: 'test_connection', arguments: {} })).content[0].text, /Eastern Time/);
  await s.close();
});
