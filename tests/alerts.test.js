import test from 'node:test';
import assert from 'node:assert/strict';
import { alertSettings, alertsEnabled, buildDigest, collectAlerts, courseAllowed, deliver, digestDue, sendTestAlert } from '../alerts.js';

const now = new Date('2026-10-28T12:00:00Z');
const settings = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 'canvas-test-topic' });
const courseNames = { 1: 'Biology', 2: 'Calculus I' };
const later = (h) => new Date(now.getTime() + h * 3600000).toISOString();
const earlier = (h) => new Date(now.getTime() - h * 3600000).toISOString();

test('alertSettings reads .env values, with sensible defaults', () => {
  assert.equal(alertsEnabled(alertSettings({})), false, 'off until a channel is set');
  assert.equal(alertsEnabled(settings), true);
  assert.deepEqual([...settings.types], ['grades', 'announcements', 'due', 'token', 'security']);
  assert.equal(settings.intervalMinutes, 15);
  assert.equal(settings.dueHours, 24);
  assert.equal(settings.ntfyServer, 'https://ntfy.sh');
  const custom = alertSettings({ CANVAS_ALERTS_DISCORD_WEBHOOK: 'https://discord.example/hook', CANVAS_ALERTS: 'grades, due, nonsense', CANVAS_ALERTS_INTERVAL_MINUTES: '1', CANVAS_ALERTS_NTFY_SERVER: 'https://ntfy.example.com/' });
  assert.deepEqual([...custom.types], ['grades', 'due']);
  assert.equal(custom.intervalMinutes, 5, 'never more often than every 5 minutes');
  assert.equal(custom.ntfyServer, 'https://ntfy.example.com');
});

test('the first run only records a starting point', () => {
  const stream = [{ type: 'Submission', course_id: 1, updated_at: earlier(1), score: 9, assignment: { name: 'Lab 1', points_possible: 10 } }];
  const r = collectAlerts({ stream, courseNames, now, settings, state: {} });
  assert.deepEqual(r.alerts, []);
  assert.equal(r.state.last_check, now.toISOString());
});

test('new grades and announcements since the last check', () => {
  const stream = [
    { type: 'Submission', course_id: 1, updated_at: earlier(1), score: 9, grade: 'A-', assignment: { name: 'Lab 1', points_possible: 10 }, html_url: '/courses/1/assignments/5' },
    { type: 'Submission', course_id: 2, updated_at: earlier(30), score: 5, assignment: { name: 'Old quiz' } },
    { type: 'Submission', course_id: 2, updated_at: earlier(1), score: null, grade: null, assignment: { name: 'Ungraded' } },
    { type: 'Announcement', course_id: 2, updated_at: earlier(2), title: 'Exam moved', message: '<p>The exam is now on <b>Friday</b>.</p>', html_url: 'https://s.instructure.com/courses/2/discussion_topics/9' },
  ];
  const r = collectAlerts({ stream, courseNames, now, settings, state: { last_check: earlier(24) }, baseUrl: 'https://s.instructure.com' });
  assert.deepEqual(r.alerts, [
    { type: 'grades', title: 'New grade in Biology', message: 'Lab 1: 9/10 (A-)', url: 'https://s.instructure.com/courses/1/assignments/5' },
    { type: 'announcements', title: 'Announcement in Calculus I', message: 'Exam moved: The exam is now on Friday .', url: 'https://s.instructure.com/courses/2/discussion_topics/9' },
  ]);
});

test('many grades at once become one summary', () => {
  const stream = [1, 2, 3, 4, 5].map((n) => ({ type: 'Submission', course_id: 1, updated_at: earlier(1), score: n, assignment: { name: `HW ${n}`, points_possible: 5 } }));
  const r = collectAlerts({ stream, courseNames, now, settings, state: { last_check: earlier(2) }, baseUrl: 'https://s.instructure.com' });
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].title, '5 new grades posted');
  assert.match(r.alerts[0].message, /Biology: HW 1: 1\/5\nBiology: HW 2/);
});

test('work due soon is announced once, and skipped once submitted', () => {
  const planner = [
    { plannable_id: 11, plannable: { title: 'Essay', due_at: later(5) }, context_name: 'English', html_url: '/courses/3/assignments/11', submissions: { submitted: false } },
    { plannable_id: 12, plannable: { title: 'Done already', due_at: later(3) }, submissions: { submitted: true } },
    { plannable_id: 13, plannable: { title: 'Next week', due_at: later(100) } },
    { plannable_id: 14, plannable: { title: 'Ticked off', due_at: later(2) }, planner_override: { marked_complete: true } },
  ];
  const first = collectAlerts({ planner, courseNames, now, settings, state: { last_check: earlier(1) }, baseUrl: 'https://s.instructure.com' });
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0].title, 'Due in 5 hours: Essay');
  assert.match(first.alerts[0].message, /^English, due .*Not submitted yet\.$/);
  assert.equal(first.alerts[0].url, 'https://s.instructure.com/courses/3/assignments/11');
  const second = collectAlerts({ planner, courseNames, now, settings, state: first.state });
  assert.deepEqual(second.alerts, [], 'not repeated on the next check');
  const moved = [{ ...planner[0], plannable: { title: 'Essay', due_at: later(6) } }];
  assert.equal(collectAlerts({ planner: moved, courseNames, now, settings, state: first.state }).alerts.length, 1, 'announced again if the due date changes');
  const old = collectAlerts({ planner: [], now: new Date(now.getTime() + 9 * 86400000), settings, state: first.state });
  assert.deepEqual(old.state.due_alerted, {}, 'forgets assignments due over a week ago');
});

test('an expiring token is announced once a day', () => {
  const tokens = [
    { expires_at: new Date(now.getTime() + 3 * 86400000).toISOString(), workflow_state: 'active' },
    { expires_at: new Date(now.getTime() + 40 * 86400000).toISOString() },
    { expires_at: null },
  ];
  const r = collectAlerts({ tokens, now, settings, state: { last_check: earlier(1) }, baseUrl: 'https://s.instructure.com' });
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].message, /expires in 3 days/);
  assert.equal(r.alerts[0].url, 'https://s.instructure.com/profile/settings');
  assert.equal(collectAlerts({ tokens, now, settings, state: r.state }).alerts.length, 0, 'once per day');
});

test('disabled alert types are skipped', () => {
  const only = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_ALERTS: 'token' });
  const stream = [{ type: 'Submission', course_id: 1, updated_at: earlier(1), score: 1, assignment: { name: 'x' } }];
  const planner = [{ plannable_id: 1, plannable: { title: 'x', due_at: later(1) } }];
  assert.deepEqual(collectAlerts({ stream, planner, now, settings: only, state: { last_check: earlier(2) } }).alerts, []);
});

test('deliver sends to ntfy and Discord and reports failures', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: !url.includes('discord'), status: 500 }; };
  const both = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 'my-topic', CANVAS_ALERTS_DISCORD_WEBHOOK: 'https://discord.example/hook' });
  const failed = await deliver({ type: 'due', title: 'Due in 2 hours: Essay', message: 'English', url: 'https://x/1' }, both, fetchImpl);
  assert.deepEqual(calls[0], { url: 'https://ntfy.sh/', body: { topic: 'my-topic', title: 'Due in 2 hours: Essay', message: 'English', click: 'https://x/1', tags: ['alarm_clock'], priority: 4 } });
  assert.deepEqual(calls[1].body, { content: '**Due in 2 hours: Essay**\nEnglish\n<https://x/1>', allowed_mentions: { parse: [] } });
  assert.deepEqual(failed, ['Discord: HTTP 500']);
  await assert.rejects(deliver({ type: 'grades', title: 't', message: 'm' }, alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't' }), async () => { throw new Error('offline'); }), /Alert not delivered \(ntfy: offline\)/);
});

test('sendTestAlert needs a channel', async () => {
  await assert.rejects(sendTestAlert({}), /No alert channel is set/);
  const sent = await sendTestAlert({ CANVAS_ALERTS_NTFY_TOPIC: 't' }, async () => ({ ok: true }));
  assert.deepEqual(sent, { channels: ['ntfy'], failed: [], problems: [] });
});

const only = (type, env = {}) => alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_ALERTS: type, CANVAS_TIMEZONE: 'UTC', ...env });

test('settings written the way people write them work, and the rest is said out loud', () => {
  const s = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 'https://ntfy.example/my-topic', CANVAS_ALERTS: 'Grade, announcement, messages, grade drop', CANVAS_ALERTS_QUIET: '10pm-7am', CANVAS_ALERTS_DIGEST: '7:30am', CANVAS_ALERTS_DUE_HOURS: '12h', CANVAS_ALERTS_GRADE_BELOW: '80%' });
  assert.deepEqual([...s.types], ['grades', 'announcements', 'inbox', 'grade_drop']);
  assert.deepEqual(s.quiet, { start: '22:00', end: '07:00' });
  assert.deepEqual([s.digest, s.dueHours, s.gradeBelow, s.ntfyServer, s.ntfyTopic], ['07:30', 12, 80, 'https://ntfy.example', 'my-topic']);
  assert.deepEqual(s.problems, []);
  assert.equal(alertSettings({ CANVAS_ALERTS_DIGEST: '12am' }).digest, '00:00');
  assert.equal(alertSettings({ CANVAS_ALERTS_DIGEST: '12:15 PM' }).digest, '12:15');

  const bad = alertSettings({ CANVAS_ALERTS_NTFY_TOPIC: 't', CANVAS_ALERTS: 'homework', CANVAS_ALERTS_QUIET: 'at night', CANVAS_ALERTS_DIGEST: 'morning', CANVAS_ALERTS_DUE_HOURS: 'soon', CANVAS_ALERTS_MODE: 'sometimes' });
  assert.equal(bad.problems.length, 5);
  for (const [i, key] of ['CANVAS_ALERTS', 'QUIET', 'DIGEST', 'DUE_HOURS', 'MODE'].entries()) assert.ok(bad.problems.some((p) => p.includes(key)), `${i} ${key}`);
  assert.ok(alertsEnabled(bad), 'a typo never turns the alerts off');
  assert.equal(alertsEnabled(only('none')), false, 'but "none" does');
});

test('a two-letter course name is matched as a word', () => {
  const s = alertSettings({ CANVAS_ALERTS_COURSES: 'AP, 12' });
  assert.deepEqual([courseAllowed(1, 'AP Biology', s), courseAllowed(2, 'Rap Music', s), courseAllowed(12, 'Chemistry', s), courseAllowed(3, 'Math 12', s)], [true, false, true, false]);
});

test('only work is "due": events, notes and announcements are not', () => {
  const item = (plannable_type, id, title, more = {}) => ({ plannable_type, plannable_id: id, plannable_date: later(3), plannable: { title, ...more }, context_name: 'Bio' });
  const planner = [item('calendar_event', 1, 'Office hours'), item('planner_note', 2, 'Call mum'), item('announcement', 3, 'Welcome'), item('discussion_topic', 4, 'Just chat', { todo_date: later(3) }), item('assignment', 5, 'Essay', { due_at: later(3) }), item('quiz', 5, 'Quiz', { due_at: later(3) })];
  const r = collectAlerts({ planner, now, settings: only('due'), state: {} });
  assert.deepEqual(r.alerts.map((a) => a.title), ['Due in 3 hours: Essay', 'Due in 3 hours: Quiz'], 'a quiz with the same number as an assignment is its own thing');
  assert.deepEqual(collectAlerts({ planner, now, settings: only('due'), state: { due_alerted: { 5: later(3) } } }).alerts, [], 'what an older version announced isn\'t announced again');
  const d = buildDigest({ planner, now, settings: only('due', { CANVAS_ALERTS_DIGEST: '7:00' }) });
  assert.match(d.title, /2 due today/);
  assert.match(d.message, /Due today: Essay[^\n]*Quiz/);
  assert.match(d.message, /Also today: Office hours[^\n]*Call mum/);
  assert.doesNotMatch(d.message, /Welcome/);
});

test('many alerts of any kind at once become one', () => {
  const stream = Array.from({ length: 6 }, (_, i) => ({ type: 'Announcement', course_id: 1, updated_at: earlier(1), title: `News ${i}`, message: 'x'.repeat(290) }));
  const upcoming = Array.from({ length: 40 }, (_, i) => ({ plannable_type: 'assignment', plannable_id: i, context_name: 'Biology', plannable: { title: `HW ${i}, with a name of the usual length` } }));
  const planner = Array.from({ length: 5 }, (_, i) => ({ plannable_type: 'assignment', plannable_id: i, context_name: 'Biology', plannable: { title: `HW ${i}`, due_at: later(4) } }));
  const r = collectAlerts({ stream, upcoming, planner, courseNames, now, settings: only('announcements,assignments,due'), state: { last_check: earlier(2), known_items: [] } });
  assert.deepEqual(r.alerts.map((a) => a.title).sort(), ['40 new assignments', '5 things due soon', '6 new announcements']);
  for (const a of r.alerts) assert.ok(a.message.length <= 1000);
  assert.match(r.alerts.find((a) => /40/.test(a.title)).message, /and \d+ more/);
  assert.equal(r.alerts.find((a) => /due soon/.test(a.title)).due_keys.length, 5);
});

test('the digest gets tomorrow right when the clocks go back, and isn\'t sent hours late', () => {
  const settings = alertSettings({ CANVAS_ALERTS_DIGEST: '0:15', CANVAS_TIMEZONE: 'America/New_York' });
  const at = new Date('2026-11-01T04:20:00Z'); // 00:20, and this day has 25 hours
  const planner = [{ plannable_type: 'assignment', plannable: { title: 'Essay', due_at: '2026-11-02T04:30:00Z' } }, { plannable_type: 'quiz', plannable: { title: 'Quiz', due_at: '2026-11-02T18:00:00Z' } }];
  const { message } = buildDigest({ planner, settings, now: at });
  assert.match(message, /Due today: Essay[^\n]*\nDue tomorrow: Quiz/);
  assert.equal(message.match(/Essay/g).length, 1);
  const seven = alertSettings({ CANVAS_ALERTS_DIGEST: '7:00', CANVAS_TIMEZONE: 'UTC' });
  assert.deepEqual(['06:59', '07:01', '12:30', '23:50'].map((t) => digestDue(new Date(`2026-10-28T${t}:00Z`), seven, {})), [false, true, true, false]);
});
