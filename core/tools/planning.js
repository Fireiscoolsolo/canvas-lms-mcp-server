// Synthetic planning tools: no single Canvas endpoint, they merge several. Registered by core/index.js.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { gradeShares, isWeighted } from '../grade-calculators.js';
import { safeFileName } from '../shared.js';

export default function register(ctx) {
  const { folderLink, tool, canvas, ok, omitEmpty, fence, fenceProse, html2text, localize, relativeDue, iso, daysFromNow, sleep, COURSE, TOKEN, TZ, DOWNLOAD_DIR, activeCourses, me, parts, lettersOnly, dueWork, calendarEvents, announcements, dayKey, addDays, state, BASE, saveDownload, downloadFolder, courseFiles, checkpointDates, fail, friendly } = ctx;

  const N = 'planning';
  const today = () => dayKey(Date.now());
  const missingWork = (max = 100) => canvas.paginate('/users/self/missing_submissions', { include: ['course'], filter: ['submittable'] }, { max, ttl: 60000 });
  const unreadCount = () => canvas.get('/conversations/unread_count', null, { ttl: 30000 });
  const NO_GUESS = 'could_not_check names what Canvas refused: say so, and never report those as zero.';
  /** Unread announcements of the last two weeks, with the name of each course. */
  const unreadAnnouncements = async (courses) => {
    const names = new Map(courses.map((c) => [`course_${c.id}`, c.name]));
    const { rows, refused } = await announcements(courses, { from: addDays(today(), -14), to: today(), max: 100 });
    return { refused, rows: rows.filter((r) => r.read_state !== 'read').map((r) => ({ id: r.id, title: r.title, course: names.get(r.context_code), posted: friendly(r.posted_at) })) };
  };
  const refusedPart = (refused) => refused.map((name) => `announcements in ${name}`);

  tool({
    name: 'get_week_ahead', group: N,
    schema: { days: z.number().int().positive().optional().describe('Default 7') },
    handler: async (a) => {
      const days = a.days || 7;
      const part = parts();
      const due = await part.read('what is due', () => dueWork({ days }));
      const missing = await part.read('missing work', () => missingWork(50));
      const events = await part.read('calendar events', () => calendarEvents({ from: today(), to: addDays(today(), days) }));
      const news = await part.read('announcements', async () => unreadAnnouncements(await activeCourses()));
      const unread = await part.read('inbox', unreadCount);
      const byDay = {};
      for (const d of due || []) { const k = new Date(d.due_at).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' }); (byDay[k] ||= []).push(d.title); }
      return ok(omitEmpty({
        window_days: days, timezone: TZ,
        could_not_check: [...(part.list() || []), ...refusedPart(news?.refused || [])],
        total_due: due?.length,
        total_points_at_stake: due?.reduce((s, x) => s + Number(x.points || 0), 0),
        by_day: byDay,
        due_items: due?.map((i) => ({ type: i.type, title: i.title, course: i.course, due_at: i.due_at, points: i.points, teacher_asked_to_redo: i.redo || undefined, html_url: i.url, due_local: localize(i.due_at), due_in: relativeDue(i.due_at) })),
        already_missing: missing?.map((m) => ({ name: m.name, course: m.course?.name, due_at: m.due_at, overdue_by: relativeDue(m.due_at), points: m.points_possible })),
        events: events?.filter((e) => Date.parse(e.end_at || e.start_at) >= Date.now()).slice(0, 40).map((e) => ({ title: e.title, course: e.context_name, when: e.all_day ? `${e.all_day_date || dayKey(e.start_at)}, all day` : friendly(e.start_at), where: e.location_name })),
        unread_announcements: news?.rows,
        unread_inbox_messages: unread?.unread_count ?? null,
      }));
    },
  });

  // What list_open_work calls each piece of work, in the order the list shows them. The rest is done, or out of your hands.
  const OPEN = ['redo asked for', 'missing', 'overdue', 'not handed in yet', 'to do outside Canvas', 'missing, and closed', 'overdue, and closed'];
  function statusOf(asg, due, now) {
    const s = asg.submission || {};
    const past = due && Date.parse(due) < now;
    const closed = (asg.lock_at && Date.parse(asg.lock_at) < now) ? ', and closed' : '';
    if (s.excused) return 'excused';
    if (s.redo_request) return 'redo asked for';
    if (s.missing) return `missing${closed}`;
    if (s.workflow_state === 'graded' && (s.score ?? s.grade ?? null) !== null) return 'graded';
    if (s.submitted_at || s.workflow_state === 'graded') return s.late ? 'handed in late, waiting for a grade' : 'handed in, waiting for a grade';
    if ((asg.submission_types || []).length && asg.submission_types.every((t) => t === 'on_paper' || t === 'none')) return past ? 'outside Canvas, not graded yet' : 'to do outside Canvas';
    return past ? `overdue${closed}` : closed ? 'overdue, and closed' : 'not handed in yet';
  }

  tool({
    name: 'list_open_work', group: N,
    schema: { course_id: COURSE.optional().describe('Only this course. Leave empty for every active course.'), include_done: z.boolean().optional().describe('True to also list work that is handed in, graded or excused.') },
    handler: async (a, { progress }) => {
      const now = Date.now();
      const part = parts();
      const courses = a.course_id ? [await canvas.get(`/courses/${a.course_id}`, null, { ttl: 300000 })] : await activeCourses();
      const marks = await part.read('what you ticked off', () => canvas.paginate('/planner/overrides', null, { max: 1000, ttl: 30000 }), []);
      const ticked = new Set(marks.filter((o) => o.marked_complete).map((o) => String(o.assignment_id || (o.plannable_type === 'assignment' ? o.plannable_id : ''))));
      const rows = [];
      const counts = {};
      let hidden = 0;
      let started = 0;
      await Promise.all(courses.map(async (c) => {
        progress(started++, courses.length, `Reading the work in ${c.name || c.id}`);
        for (const asg of await part.read(`assignments in ${c.name || c.id}`, () => canvas.paginate(`/courses/${c.id}/assignments`, { include: ['submission', 'checkpoints'], per_page: 100 }, { max: 500, ttl: 30000 }), [])) {
          if (asg.submission_types?.includes('not_graded')) continue;
          const dates = checkpointDates(asg);
          const due = asg.due_at || dates.map((d) => d.due_at).sort().find((d, i, all) => Date.parse(d) >= now || i === all.length - 1);
          const status = statusOf(asg, due, now);
          const open = OPEN.includes(status);
          if (open && ticked.has(String(asg.id))) { hidden++; continue; }
          counts[status] = (counts[status] || 0) + 1;
          if (!open && !a.include_done) continue;
          rows.push({ title: asg.name, status, course: c.name, course_id: c.id, assignment_id: asg.id, due: friendly(due), due_at: due, due_dates: dates.length ? dates : undefined, opens: Date.parse(asg.unlock_at || 0) > now ? friendly(asg.unlock_at) : undefined, points: asg.points_possible, url: asg.html_url });
        }
      }));
      progress(courses.length, courses.length);
      const place = (r) => (OPEN.indexOf(r.status) + 1 || 99);
      rows.sort((x, y) => place(x) - place(y) || Date.parse(x.due_at || '9999-01-01') - Date.parse(y.due_at || '9999-01-01'));
      return ok(omitEmpty({ counts, ticked_off_by_you: hidden || undefined, could_not_check: part.list(), work: rows.slice(0, 100) }),
        rows.length > 100 ? `Showing the first 100 of ${rows.length}. Name a course to see the rest.` : rows.length ? null : part.list() ? null : 'Nothing is open.');
    },
  });

  tool({
    name: 'get_workload_forecast', group: N,
    schema: { weeks: z.number().int().positive().optional().describe('Default 6') },
    handler: async (a) => {
      const weeks = a.weeks || 6;
      const buckets = new Map();
      for (const i of await dueWork({ days: weeks * 7 - 1, max: 400, ttl: 60000 })) {
        const wk = Math.floor((Date.parse(dayKey(i.due_at)) - Date.parse(today())) / (7 * 86400000));
        const b = buckets.get(wk) || { week_offset: wk, starting: addDays(today(), wk * 7), items: 0, points: 0, titles: [] };
        b.items++; b.points += Number(i.points || 0);
        b.titles.push(i.title);
        buckets.set(wk, b);
      }
      const rows = [...buckets.values()].sort((x, y) => x.week_offset - y.week_offset);
      const peak = rows.reduce((m, r) => (r.points > (m?.points || 0) ? r : m), null);
      return ok({ weeks, forecast: rows, heaviest_week: peak ? { starting: peak.starting, points: peak.points, items: peak.items } : null });
    },
  });

  tool({
    name: 'get_all_unread', group: N,
    handler: async () => {
      const part = parts();
      const courses = await activeCourses();
      const summary = await part.read('activity stream', () => canvas.get('/users/self/activity_stream/summary', null, { ttl: 30000 }));
      const inbox = await part.read('inbox', unreadCount);
      const convos = await part.read('inbox', () => canvas.paginate('/conversations', { scope: 'unread' }, { max: 20, ttl: 30000 }));
      const news = await part.read('announcements', () => unreadAnnouncements(courses));
      const unreadTopics = (await Promise.all(courses.map(async (c) => {
        const tops = await part.read(`discussions in ${c.name}`, () => canvas.paginate(`/courses/${c.id}/discussion_topics`, { filter_by: 'unread' }, { max: 40 }), []);
        return tops.filter((t) => t.unread_count > 0 || t.read_state === 'unread').map((t) => ({ course: c.name, course_id: c.id, topic_id: t.id, title: t.title, unread: t.unread_count, last_reply_at: t.last_reply_at }));
      }))).flat();
      return ok(omitEmpty({
        could_not_check: [...(part.list() || []), ...refusedPart(news?.refused || [])],
        unread_inbox_count: inbox?.unread_count ?? null,
        unread_conversations: convos?.map((c) => ({ id: c.id, subject: c.subject, from: c.participants?.map((p) => p.name), last_message_at: c.last_message_at, context: c.context_name })),
        unread_announcements: news?.rows,
        unread_discussions: unreadTopics,
        activity_stream_summary: fenceProse(summary, 'activity stream'),
        nothing_unread: !part.list() && !Number(inbox?.unread_count) && !news?.rows.length && !unreadTopics.length ? true : undefined,
      }));
    },
  });

  tool({
    name: 'course_health_check', group: N,
    schema: { course_id: COURSE },
    handler: async (a) => {
      const course = await canvas.get(`/courses/${a.course_id}`, { include: ['total_scores', 'term'] });
      const subs = await canvas.paginate(`/courses/${a.course_id}/students/submissions`, { student_ids: ['self'], include: ['assignment'], per_page: 100 }, { max: 500 });
      const e = (course.enrollments || []).find((x) => x.type === 'student') || (course.enrollments || [])[0] || {};
      const now = Date.now();
      const part = parts();
      const missing = [], ungraded = [], upcoming = [], graded = [], excused = [], outside = [];
      for (const s of subs) {
        const asg = s.assignment; if (!asg) continue;
        const row = { assignment_id: asg.id, name: asg.name, points_possible: asg.points_possible, due_at: asg.due_at, due_in: relativeDue(asg.due_at), score: s.score, grade: s.grade, submission_id: s.id };
        // Canvas decides what is missing: work done on paper, or with a grade that isn't out yet, is not.
        if (s.excused) excused.push(row);
        else if (s.missing) missing.push({ ...row, can_still_submit: !asg.lock_at || Date.parse(asg.lock_at) > now });
        else if (s.workflow_state === 'graded' && (s.score ?? s.grade ?? null) !== null) graded.push(row);
        else if (s.submitted_at) ungraded.push(row);
        else if (!asg.due_at || new Date(asg.due_at) >= now) upcoming.push(row);
        else outside.push(row);
      }
      const topics = await part.read('discussions', () => canvas.paginate(`/courses/${a.course_id}/discussion_topics`, { filter_by: 'unread' }, { max: 50 }));
      return ok(omitEmpty({
        course: course.name, course_id: course.id, term: course.term?.name,
        current_grade: { score: e.computed_current_score, letter: e.computed_current_grade },
        grade_if_nothing_more_is_handed_in: { score: e.computed_final_score, letter: e.computed_final_grade },
        counts: { graded: graded.length, missing: missing.length, submitted_awaiting_grade: ungraded.length, upcoming: upcoming.length, excused: excused.length, not_handed_in_online_and_not_graded_yet: outside.length },
        letters_only: lettersOnly(subs),
        points_lost_to_missing: missing.reduce((s, m) => s + Number(m.points_possible || 0), 0),
        missing, submitted_awaiting_grade: ungraded,
        upcoming: upcoming.sort((x, y) => new Date(x.due_at || 8e15) - new Date(y.due_at || 8e15)).slice(0, 10),
        paper_or_in_class: outside.map((r) => r.name),
        unread_discussion_replies: topics?.reduce((t, x) => t + (x.unread_count || 0), 0),
        could_not_check: part.list(),
      }));
    },
  });

  tool({
    name: 'semester_snapshot', group: N,
    handler: async (_a, { progress }) => {
      progress(0, 4, 'Reading your courses');
      const courses = await activeCourses();
      const part = parts();
      const group = (rows, key) => { const m = new Map(); for (const r of rows || []) m.set(String(r[key]), [...(m.get(String(r[key])) || []), r]); return m; };
      progress(1, 4, 'Checking missing work');
      const missing = await part.read('missing work', () => missingWork());
      const missingIn = group(missing, 'course_id');
      progress(2, 4, 'Checking what is due');
      const due = await part.read('what is due', () => dueWork({ days: 14 }));
      const dueIn = group(due, 'course_id');
      progress(3, 4, 'Checking your inbox');
      const inbox = await part.read('inbox', unreadCount);
      const rows = courses.map((c) => {
        const e = (c.enrollments || []).find((x) => x.type === 'student') || (c.enrollments || [])[0] || {};
        const gone = missingIn.get(String(c.id)) || [];
        return omitEmpty({
          course_id: c.id, course: c.name, code: c.course_code, term: c.term?.name,
          current_score: e.computed_current_score, current_grade: e.computed_current_grade,
          missing_count: missing ? gone.length : undefined,
          missing: gone.map((m) => ({ name: m.name, due_at: m.due_at, points: m.points_possible })),
          upcoming_14d: (dueIn.get(String(c.id)) || []).map((i) => ({ title: i.title, due_at: i.due_at, points: i.points })),
        });
      });
      const soon = rows.length ? [] : await notStarted();
      return ok(omitEmpty({
        generated_at: localize(new Date()), timezone: TZ, active_courses: rows.length, unread_inbox: inbox?.unread_count,
        total_missing: missing?.length, could_not_check: part.list(), courses: rows, not_started_yet: soon,
      }));
    },
  });

  /** Courses that begin later and invitations, for the weeks before term when nothing is active yet. */
  async function notStarted() {
    const rows = await canvas.paginate('/courses', { enrollment_state: 'invited_or_pending', include: ['term'] }, { max: 40, ttl: 300000 }).catch(() => []);
    return rows.map((c) => omitEmpty({ course: c.name, course_id: c.id, starts: friendly(c.start_at || c.term?.start_at), invitation: (c.enrollments || []).some((e) => e.enrollment_state === 'invited') ? 'You have an invitation to accept in Canvas.' : undefined }));
  }

  /** What makes up an assignment for a student. Only a fingerprint of the text is kept, without the parts of links that differ on every request. */
  const asSeen = (x) => ({ due: x.due_at || null, points: x.points_possible ?? null, text: crypto.createHash('sha256').update(html2text(x.description || '').replace(/\?[^\s)\]]*/g, '')).digest('hex').slice(0, 12) });

  /** Teachers move dates and edit instructions without a notice, so upcoming work is compared with the last look. */
  async function changedAssignments(key, part) {
    const before = state.get(key);
    const now = {};
    const changed = [];
    const ahead = (t) => !t || Date.parse(t) > Date.now();
    await Promise.all((await activeCourses()).map(async (c) => {
      for (const x of await part.read(`assignments in ${c.name || c.id}`, () => canvas.paginate(`/courses/${c.id}/assignments`, { per_page: 100 }, { max: 500, ttl: 30000 }), [])) {
        const is = asSeen(x);
        now[x.id] = is;
        const was = before?.[x.id];
        if (!was || !(ahead(is.due) || ahead(was.due))) continue;
        const changes = [
          was.due !== is.due && `due date: ${friendly(was.due) || 'none'} → ${friendly(is.due) || 'none'}`,
          was.points !== is.points && `points: ${was.points ?? 'none'} → ${is.points ?? 'none'}`,
          was.text !== is.text && 'the instructions were edited: read them again with assignment_brief',
        ].filter(Boolean);
        if (changes.length) changed.push({ assignment: x.name, course: c.name, course_id: c.id, assignment_id: x.id, changes });
      }
    }));
    return { changed, now: { ...before, ...now } };
  }

  tool({
    name: 'diff_since_last_check', group: N,
    schema: { since: z.string().optional().describe('ISO 8601 timestamp, e.g. 2026-09-01T00:00:00Z. Omit to use the last time this was checked (or 3 days ago the first time).') },
    handler: async (a) => {
      const key = `${BASE}|${(await me()).id}|diff_since_last_check`;
      const remembered = state.get(key) || state.get(`${BASE}|diff_since_last_check`); // the second is where version 1.4 kept it
      const sinceIso = a.since || remembered || iso(daysFromNow(-3));
      const since = new Date(sinceIso);
      if (Number.isNaN(since.getTime())) return fail(`"${a.since}" is not a date. Use ISO 8601, e.g. 2026-09-01T00:00:00Z.`);
      const started = new Date().toISOString();
      const changed = (s) => new Date(s.updated_at || s.created_at);
      const stream = await canvas.paginate('/users/self/activity_stream', { only_active_courses: true }, { max: 1000, ttl: 0, until: (s) => changed(s) <= since });
      const fresh = stream.filter((s) => changed(s) > since);
      const grouped = {};
      for (const s of fresh) {
        const k = s.type || 'Other';
        (grouped[k] ||= []).push(omitEmpty({
          title: s.title, course_id: s.course_id, at: s.updated_at || s.created_at, at_local: localize(s.updated_at || s.created_at),
          url: s.html_url, message: s.message ? fence(html2text(s.message).slice(0, 400), `activity: ${k}`) : undefined,
          grade: s.grade, score: s.score,
        }));
      }
      const part = parts();
      const work = a.since ? null : await changedAssignments(`${key}|assignments`, part);
      if (!a.since) { state.set(key, started); state.set(`${key}|assignments`, work.now); } // only a look at everything new moves the mark, and only once it worked
      return ok({ since: sinceIso, since_local: localize(sinceIso), since_source: a.since ? 'given' : remembered ? 'last check' : 'first check: 3 days ago', changed_items: fresh.length, changed_assignments: work?.changed.length ? work.changed : undefined, could_not_check: part.list(), by_type: grouped });
    },
  });

  tool({
    name: 'syllabus_digest', group: N,
    schema: { course_id: COURSE },
    handler: async (a) => {
      const c = await canvas.get(`/courses/${a.course_id}`, { include: ['syllabus_body'] });
      if (!c.syllabus_body) return ok({ course: c.name, note: 'No syllabus body. Check list_course_files for an uploaded PDF syllabus.' });
      const text = html2text(c.syllabus_body);
      const MONTH = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';
      const DATE = new RegExp(`\\b(?:(?:${MONTH}|${MONTH.toUpperCase().replaceAll('(?:', '(?:')})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?)\\b`, 'g');
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      const dates = lines.flatMap((l) => (l.match(DATE) || []).map((date) => ({ date, line: l.slice(0, 200) }))).slice(0, 40);
      const weights = [...new Set(lines.flatMap((l) => l.split(/(?<=[.!?])\s+/)).filter((l) => /\b\d{1,3}\s?%/.test(l)))].slice(0, 25);
      const policies = text.split(/(?<=[.!?])\s+/).filter((s) => /\b(late|attendance|academic integrity|plagiaris|makeup|make-up|extension|drop|absent|grading scale|office hours)\b/i.test(s)).slice(0, 25);
      const quote = (t, what) => fence(t.trim(), `syllabus ${what}`);
      return ok({
        course: c.name, dates_found: dates.length ? quote(dates.map((d) => `${d.date}: ${d.line}`).join('\n'), 'dates') : 'none',
        weight_statements: weights.map((w) => quote(w, 'weights')), policy_sentences: policies.map((p) => quote(p, 'policy')), full_text_chars: text.length,
      });
    },
  });

  tool({
    name: 'deadline_conflict_check', group: N,
    schema: { days: z.number().int().positive().optional().describe('Default 30'), min_items: z.number().int().positive().optional().describe('Default 2') },
    handler: async (a) => {
      const byDay = new Map();
      for (const i of await dueWork({ days: a.days || 30 })) {
        const k = new Date(i.due_at).toLocaleDateString('en-US', { timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric' });
        const b = byDay.get(k) || { date: k, items: [], total_points: 0 };
        b.items.push({ title: i.title, course: i.course, course_id: i.course_id, points: i.points, due_local: localize(i.due_at) });
        b.total_points += Number(i.points || 0);
        byDay.set(k, b);
      }
      const conflicts = [...byDay.values()].filter((b) => b.items.length >= (a.min_items || 2)).sort((x, y) => y.total_points - x.total_points);
      return ok({ window_days: a.days || 30, conflict_days: conflicts.length, conflicts });
    },
  });

  tool({
    name: 'study_priority_ranking', group: N,
    schema: { days: z.number().int().positive().optional().describe('Default 14') },
    handler: async (a) => {
      const days = a.days || 14;
      const courses = new Map((await activeCourses()).map((c) => [String(c.id), c]));
      const part = parts();
      const shares = new Map();
      const rows = [];
      for (const i of await dueWork({ days })) {
        const c = courses.get(i.course_id);
        if (c && !shares.has(i.course_id)) {
          shares.set(i.course_id, await part.read(`grade weights in ${c.name}`, async () => gradeShares(await canvas.paginate(`/courses/${c.id}/assignment_groups`, { include: ['assignments'] }, { max: 50, ttl: 300000 }), c), new Map()));
        }
        const grade = ((c?.enrollments || []).find((x) => x.type === 'student') || c?.enrollments?.[0])?.computed_current_score ?? null;
        const share = shares.get(i.course_id)?.get(String(i.raw.plannable?.assignment_id || i.id));
        const hoursLeft = Math.max(1, (new Date(i.due_at) - Date.now()) / 3600000);
        const weakness = Math.max(0.1, (85 - Number(grade ?? 75)) / 85 + 0.2);
        const urgency = Math.min(3, 72 / hoursLeft);
        const impact = share ?? Math.min(10, Number(i.points || 10) / 10);
        rows.push({ title: i.title, type: i.type, course: c?.name || i.course, course_current_grade: grade, points: i.points ?? null, percent_of_grade: share === undefined ? undefined : Number(share.toFixed(1)), due_at: i.due_at, due_local: localize(i.due_at), due_in: relativeDue(i.due_at), priority_score: Number((impact * urgency * weakness).toFixed(1)), html_url: i.url });
      }
      rows.sort((x, y) => y.priority_score - x.priority_score);
      return ok({ window_days: days, formula: 'percent of the course grade (or points / 10 when unknown) * urgency min(3, 72 / hours left) * weakness ((85 - your grade) / 85 + 0.2, at least 0.1; a course without a grade counts as 75)', could_not_check: part.list(), ranked: rows });
    },
  });

  // Names that usually mean an exam. "Final" on its own counts, but not a final project, paper or presentation.
  const EXAM_WORDS = /\b(exams?|examination|mid-?terms?|mid term|prelims?|tests?)\b/i;
  const FINAL_EXAM = /\bfinals?\b(?!\s+(project|paper|essay|presentation|report|draft|portfolio|reflection|video|lab))/i;
  const examWord = (text) => (EXAM_WORDS.exec(String(text || '')) || FINAL_EXAM.exec(String(text || '')))?.[0] || null;
  const sum = (xs) => xs.reduce((s, x) => s + Number(x || 0), 0);
  const round = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);

  tool({
    name: 'find_exams', group: N,
    schema: {
      course_id: COURSE.optional().describe('Only this course. Leave empty for your active courses.'),
      days: z.number().int().positive().max(180).optional().describe('How many days ahead to look. Default 60.'),
    },
    handler: async (a, { progress }) => {
      const days = a.days || 60;
      const now = Date.now();
      const end = now + days * 86400000;
      const ahead = (t) => Boolean(t) && Date.parse(t) >= now && Date.parse(t) <= end;
      const wanted = a.course_id ? [await canvas.get(`/courses/${a.course_id}`, null, { ttl: 300000 })] : await activeCourses();
      const courses = wanted.slice(0, 20);
      const skipped = wanted.slice(20).map((c) => c.name);
      const part = parts();
      const noDate = [];
      const names = new Map(courses.map((c) => [String(c.id), c.name]));
      const seenIn = new Map(); // course id -> titles and days already listed, so a calendar copy isn't listed twice
      const exams = [];
      let started = 0;
      await Promise.all(courses.map(async (c) => {
        progress(started++, courses.length + 1, `Looking for exams in ${c.name || c.id}`);
        const all = await part.read(`assignments in ${c.name}`, () => canvas.paginate(`/courses/${c.id}/assignments`, { per_page: 100 }, { max: 400, ttl: 300000 }), []);
        const groups = await part.read(`grade weights in ${c.name}`, () => canvas.paginate(`/courses/${c.id}/assignment_groups`, null, { max: 50, ttl: 300000 }), []);
        const quizzes = await canvas.paginate(`/courses/${c.id}/quizzes`, null, { max: 100, ttl: 300000 }).catch(() => []);
        const byGroup = new Map(groups.map((g) => [String(g.id), g]));
        const byId = new Map(groups.map((g) => [String(g.id), { ...g, assignments: [] }]));
        for (const x of all) byId.get(String(x.assignment_group_id))?.assignments.push(x);
        const shares = gradeShares([...byId.values()], c);
        const share = (x) => {
          const pct = shares.get(String(x.id));
          const g = byGroup.get(String(x.assignment_group_id));
          if (pct === undefined) return undefined;
          return isWeighted(groups, c) ? `about ${round(pct)}% of your grade (the ${g.name} group is ${round(g.group_weight)}%)` : `about ${round(pct)}% of your points`;
        };
        const seen = new Set();
        seenIn.set(String(c.id), seen);
        for (const x of all) {
          if (x.due_at && !ahead(x.due_at)) continue;
          const g = byGroup.get(String(x.assignment_group_id));
          const why = [];
          const word = examWord(x.name);
          if (word) why.push(`its name says "${word}"`);
          if (g && examWord(g.name)) why.push(`it's in the "${g.name}" group`);
          if (!why.length) continue;
          if (!x.due_at) { if (x.published !== false) noDate.push(`${x.name} (${c.name})`); continue; }
          seen.add(`${String(x.name).toLowerCase()}|${x.due_at.slice(0, 10)}`);
          if (x.quiz_id) seen.add(`quiz:${x.quiz_id}`);
          exams.push(omitEmpty({ course: c.name, course_id: c.id, title: x.name, kind: 'assignment', when: localize(x.due_at), due_at: x.due_at, in: relativeDue(x.due_at), points_possible: x.points_possible, share_of_grade: share(x), why, assignment_id: x.id, url: x.html_url }));
        }
        for (const q of quizzes) {
          const word = examWord(q.title);
          if (!word || !ahead(q.due_at) || seen.has(`quiz:${q.id}`) || (q.assignment_id && all.some((x) => String(x.id) === String(q.assignment_id)))) continue;
          seen.add(`${String(q.title).toLowerCase()}|${q.due_at.slice(0, 10)}`);
          exams.push(omitEmpty({ course: c.name, course_id: c.id, title: q.title, kind: 'quiz', when: localize(q.due_at), due_at: q.due_at, in: relativeDue(q.due_at), points_possible: q.points_possible, time_limit_minutes: q.time_limit, why: [`its quiz name says "${word}"`], url: q.html_url }));
        }
      }));
      progress(courses.length, courses.length + 1, 'Checking course calendars');
      const events = await part.read('course calendars', () => calendarEvents({ from: today(), to: addDays(today(), days), courseIds: courses.map((c) => c.id), ttl: 300000 }), []);
      for (const e of events) {
        const word = examWord(e.title);
        const id = String(e.context_code || '').replace(/^course_/, '');
        const seen = seenIn.get(id);
        if (!word || !ahead(e.start_at) || !seen || seen.has(`${String(e.title).toLowerCase()}|${e.start_at.slice(0, 10)}`)) continue;
        exams.push(omitEmpty({ course: names.get(id), course_id: id, title: e.title, kind: 'calendar event', when: localize(e.start_at), due_at: e.start_at, in: relativeDue(e.start_at), where: e.location_name, why: [`a course calendar event is called "${e.title}"`], url: e.html_url }));
      }
      progress(courses.length + 1, courses.length + 1);
      exams.sort((x, y) => Date.parse(x.due_at) - Date.parse(y.due_at));
      return ok(fenceProse({
        looked_ahead_days: days, courses_checked: courses.length, courses_not_checked: skipped.length ? skipped : undefined, could_not_check: part.list(),
        found: exams.length, exams, no_date_yet: noDate.length ? noDate : undefined,
        note: 'This is a best guess from names, assignment groups and course calendars, so it can miss an exam or include something that isn\'t one. Check your syllabus for the real dates, above all for anything under no_date_yet.',
      }, 'exam search'));
    },
  });

  const asHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  /**
   * A course as one page to keep after it closes: syllabus, assignments with your work and the comments, and pages.
   * Only their text, so nothing in the saved page can run or load from anywhere. Files you handed in go next to it.
   */
  async function saveCoursework(course, dir, progress) {
    const part = parts();
    const read = (what, p, params) => part.read(what, () => canvas.paginate(`/courses/${course.id}/${p}`, { per_page: 100, ...params }, { max: 500 }), []);
    const [{ syllabus_body: syllabus }, work, subs, list] = await Promise.all([
      part.read('the syllabus', () => canvas.get(`/courses/${course.id}`, { include: ['syllabus_body'] }), {}),
      read('the assignments', 'assignments', { order_by: 'due_at' }),
      read('your work', 'students/submissions', { student_ids: ['self'], include: ['submission_comments'] }),
      read('the pages', 'pages', { sort: 'title' }),
    ]);
    const mine = new Map(subs.map((s) => [String(s.assignment_id), s]));
    const out = [];
    const add = (level, title, ...texts) => out.push(`<h${level}>${asHtml(title)}</h${level}>`, ...texts.filter(Boolean).map((t) => `<p>${asHtml(t)}</p>`));
    if (syllabus) add(2, 'Syllabus', html2text(syllabus));
    const files = [];
    if (work.length) add(2, 'Assignments');
    for (const x of work) {
      const s = mine.get(String(x.id)) || {};
      add(3, x.name, [x.due_at && `Due ${localize(x.due_at)}`, s.score != null ? `${s.score} of ${x.points_possible} points` : x.points_possible != null && `${x.points_possible} points`].filter(Boolean).join(' · '), html2text(x.description || ''));
      if (s.body || s.url || s.attachments?.length) add(4, 'Your work', html2text(s.body || ''), s.url);
      for (const f of s.attachments || []) {
        const name = f.display_name || `file-${f.id}`;
        const there = path.join(dir, 'Your work', safeFileName(name));
        const saved = fs.statSync(there, { throwIfNoEntry: false })?.size === f.size ? { saved_to: there } : await part.read(`your file ${name}`, () => saveDownload({ url: f.url, dir: path.dirname(there), name, contentType: f['content-type'] }));
        if (saved) { files.push(path.relative(dir, saved.saved_to)); out.push(`<p>File: ${asHtml(files.at(-1))}</p>`); }
      }
      if (s.submission_comments?.length) add(4, 'Comments', ...s.submission_comments.map((c) => `${c.author_name || 'Someone'}: ${c.comment}`));
    }
    if (list.length) add(2, 'Pages');
    for (const [i, p] of list.entries()) {
      progress(i, list.length, `Saving ${p.title}`);
      const page = await part.read(`page ${p.title}`, () => canvas.get(`/courses/${course.id}/pages/${encodeURIComponent(p.url)}`));
      if (page) add(3, page.title, html2text(page.body || ''));
    }
    const text = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${asHtml(course.name)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}p{white-space:pre-wrap}</style></head><body>\n<h1>${asHtml(course.name)}</h1>\n<p>Saved from Canvas on ${today()}.</p>\n${out.join('\n')}\n</body></html>\n`;
    const saved = await saveDownload({ text, dir, name: `${course.name} ${today()}.html`, contentType: 'text/html' });
    return { link: saved.link, coursework: omitEmpty({ file: saved.saved_to, assignments: work.length, pages: list.length, your_files: files, could_not_read: part.list() }) };
  }

  tool({
    name: 'download_all_course_files', group: N, local: true,
    schema: { course_id: COURSE, dest_dir: z.string().optional(), max_files: z.number().int().positive().optional().describe('Default 50'), content_types: z.array(z.string()).optional(), include_coursework: z.boolean().optional() },
    handler: async (a, { progress }) => {
      const { rows: files, note } = await courseFiles(a.course_id, { content_types: a.content_types }, a.max_files || 50);
      const course = await canvas.get(`/courses/${a.course_id}`);
      const dir = downloadFolder(a.dest_dir || path.join(DOWNLOAD_DIR, String(course.course_code || course.id).replace(/[^\w.-]/g, '_')));
      // The course's own folders, so "Week 1/notes.pdf" and "Week 2/notes.pdf" don't end up side by side.
      const folders = new Map((await canvas.paginate(`/courses/${a.course_id}/folders`, null, { max: 500 }).catch(() => []))
        .map((f) => [String(f.id), String(f.full_name || '').split('/').slice(1).filter((x) => /[^.\s]/.test(x)).map((x) => safeFileName(x))]));
      const saved = [], failed = [];
      let there = 0;
      for (const [i, f] of files.entries()) {
        progress(i, files.length, `Downloading ${f.display_name || f.filename}`);
        try {
          const name = f.display_name || f.filename || `file-${f.id}`;
          const into = path.join(dir, ...(folders.get(String(f.folder_id)) || []));
          const old = fs.statSync(path.join(into, safeFileName(name)), { throwIfNoEntry: false });
          if (old && old.size === f.size && old.mtimeMs >= Date.parse(f.updated_at || 0)) { there += 1; continue; }
          const r = await saveDownload({ url: f.url, dir: into, name, contentType: f['content-type'] });
          saved.push({ file: path.relative(dir, r.saved_to), bytes: r.bytes });
        } catch (e) { failed.push({ file: f.display_name, error: e.message }); }
      }
      const kept = a.include_coursework ? await saveCoursework(course, dir, progress) : null;
      progress(files.length, files.length, 'Done');
      return ok({ course: course.name, note: note || undefined, coursework: kept?.coursework, directory: dir, downloaded: saved.length, already_there: there || undefined, failed: failed.length, files: saved, failures: failed }, null, { links: [saved.length && folderLink(dir, `${course.name} files`), kept?.link].filter(Boolean) });
    },
  });

  tool({
    name: 'export_course_archive', group: N, write: true, confirm: true,
    preview: async (a) => ({ action: 'Ask Canvas to package this course, then download the archive', course_id: a.course_id, save_in: downloadFolder(a.dest_dir) }),
    schema: { course_id: COURSE, dest_dir: z.string().optional(), timeout_seconds: z.number().int().positive().optional().describe('How long to wait before handing back the export ID. Default 45, because some AI apps give up on longer calls.') },
    handler: async (a, { progress }) => {
      const dir = downloadFolder(a.dest_dir);
      const started = await canvas.post(`/courses/${a.course_id}/content_exports`, { export_type: 'zip', skip_notifications: true });
      const timeout = (a.timeout_seconds || 45) * 1000;
      const deadline = Date.now() + timeout;
      let exp = started;
      while (Date.now() < deadline) {
        await sleep(5000);
        exp = await canvas.get(`/courses/${a.course_id}/content_exports/${started.id}`, null, { ttl: 0 });
        progress(Math.min(95, exp.progress ?? Math.round((1 - (deadline - Date.now()) / timeout) * 90)), 100, `Canvas is packaging the course (${exp.workflow_state})`);
        if (exp.workflow_state === 'exported' || exp.workflow_state === 'failed') break;
      }
      if (exp.workflow_state !== 'exported') return ok({ export_id: started.id, state: exp.workflow_state, note: 'Still processing. Re-check later with get_content_export.' });
      const url = exp.attachment?.url;
      if (!url) return ok({ export_id: started.id, state: exp.workflow_state, note: 'Export finished but no attachment URL was returned.' });
      progress(96, 100, 'Downloading the archive');
      const saved = await saveDownload({ url, dir, name: exp.attachment.filename || `course-${a.course_id}.zip`, contentType: 'application/zip' });
      progress(100, 100, 'Done');
      return ok({ saved_to: saved.saved_to, bytes: saved.bytes, export_id: started.id }, null, { links: [saved.link] });
    },
  });

  tool({
    name: 'semester_wrap_up', group: N,
    description: 'End-of-term checklist for every active course: current and final grades, missing work, anything still due before the course ends, and how many days until the course (and your access to its files) may close. Read-only; use export_all_courses to save copies.',
    handler: async (_a, { progress }) => {
      const courses = await activeCourses();
      const part = parts();
      progress(1, 3, 'Checking missing work');
      const missing = await part.read('missing work', () => missingWork(200));
      progress(2, 3, 'Checking what is still due');
      const due = await part.read('what is due', () => dueWork({ days: 60 }));
      const now = Date.now();
      const rows = courses.map((c) => {
        const e = (c.enrollments || []).find((x) => x.type === 'student') || (c.enrollments || [])[0] || {};
        const end = c.end_at || c.term?.end_at || null;
        const daysLeft = end ? Math.ceil((new Date(end) - now) / 86400000) : null;
        const stillDue = due?.filter((i) => i.course_id === String(c.id) && (!end || new Date(i.due_at) <= new Date(end)));
        const miss = missing?.filter((m) => String(m.course_id) === String(c.id));
        return omitEmpty({
          course: c.name, course_id: c.id, term: c.term?.name,
          current_grade: e.computed_current_grade ?? e.computed_current_score, grade_if_nothing_more_is_handed_in: e.computed_final_grade ?? e.computed_final_score,
          course_ends: end ? friendly(end) : 'no end date set', days_until_end: daysLeft,
          missing_count: miss?.length, missing: miss?.slice(0, 5).map((m) => m.name),
          still_due_count: stillDue?.length, still_due: stillDue?.slice(0, 5).map((i) => `${i.title} (${friendly(i.due_at)})`),
        });
      });
      rows.sort((x, y) => (x.days_until_end ?? 9999) - (y.days_until_end ?? 9999));
      progress(3, 3, 'Done');
      return ok({
        could_not_check: part.list(),
        courses: rows,
        checklist: [
          'Finish or ask about anything still due or missing (missing work often counts as zero once grades are final).',
          'Save copies of notes, slides and your own submissions before courses close: export_all_courses packages every course, or download_all_course_files with include_coursework saves one course\'s files, instructions, comments and your own work in a form you can read without Canvas.',
          'Check grades with get_course_grade_breakdown and message a teacher (send_message) about anything that looks wrong before final grades post.',
        ],
      });
    },
  });

  const exportAll = async (a, { progress }) => {
    const courses = a.course_ids?.length ? a.course_ids.map((id) => ({ id })) : await activeCourses(40);
    const queued = [], failed = [];
    for (const [i, c] of courses.entries()) {
      progress(i, courses.length, `Queuing course ${c.name || c.id}`);
      try {
        const r = await canvas.post(`/courses/${c.id}/content_exports`, { export_type: 'zip', skip_notifications: true });
        queued.push({ course: c.name || c.id, course_id: c.id, export_id: r.id, state: r.workflow_state });
      } catch (e) { failed.push({ course: c.name || c.id, course_id: c.id, error: e.message }); }
    }
    return ok(omitEmpty({ queued, failed, next: 'Canvas packages each course in the background (a few minutes each). Check one with get_content_export (course_id, export_id) and download it from the link it gives, or run export_course_archive for a course to wait and download in one step.' }), `Queued ${queued.length} course export${queued.length === 1 ? '' : 's'}.`);
  };
  exportAll.preview = async (a) => {
    const courses = a.course_ids?.length ? a.course_ids : (await activeCourses(40)).map((c) => `${c.name} (${c.id})`);
    return { action: `Ask Canvas to package ${courses.length} course${courses.length === 1 ? '' : 's'} as archive files`, courses, note: 'Nothing in the courses changes and nobody else is notified; it just creates export files you can download.' };
  };
  tool({ name: 'export_all_courses', group: N, write: true, confirm: true, description: 'Ask Canvas to package every active course (or the ones you pick) as a downloadable .zip archive, in one step. Nothing in the courses changes. Use before the term ends.', schema: { course_ids: z.array(z.string()).optional().describe('Course IDs; omit for all active courses.') }, handler: exportAll });
}
