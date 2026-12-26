// Planner: your own Canvas to-do notes, checking items off, the calendar feed, deadline export, a daily briefing
// and study plans. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';
import { buildIcs, deadlineEvent } from '../ics.js';
import { parseClock, planStudyBlocks } from '../study-plan.js';

const PLANNABLE = ['assignment', 'quiz', 'discussion_topic', 'wiki_page', 'planner_note', 'calendar_event', 'announcement', 'assessment_request', 'sub_assignment'];

export default function register(ctx) {
  const { tool, get, canvas, ok, fail, omitEmpty, friendly, localize, dayKey, dayRange, addDays, activeCourses, me, parts, plannerItem, dueWork, calendarEvents, saveDownload, CanvasError, ID, LIMIT, BASE, TZ } = ctx;

  const P = 'planner';
  const today = () => dayKey(Date.now());

  function plannerRow(i, names) {
    const { type, id, title, course, course_id: courseId, due_at: due, points, url, redo } = plannerItem(i);
    const s = i.submissions || {};
    return omitEmpty({
      type, plannable_id: id, title, course: names.get(courseId) || course, course_id: courseId,
      due_at: due, due_local: friendly(due),
      // An announcement or a class meeting has a time, but nothing is due then.
      posted_at: due || type !== 'announcement' ? undefined : i.plannable_date,
      starts_at: due || type !== 'calendar_event' ? undefined : i.plannable?.start_at || i.plannable_date,
      points,
      submitted: s.submitted || undefined, graded: s.graded || undefined, excused: s.excused || undefined,
      missing: s.missing || undefined, late: s.late || undefined, teacher_asked_to_redo: redo || undefined,
      done: i.planner_override?.marked_complete || undefined, dismissed: i.planner_override?.dismissed || undefined,
      url,
    });
  }

  // ---- Seeing what is on your plate ----------------------------------------

  tool({
    name: 'list_planner_items', group: P,
    description: 'List your Canvas To Do list (the Planner) for a date range, across every course: assignments, quizzes, discussions, pages and your own notes, sorted by due date, with the plannable IDs that mark_planner_item_done needs. Use it for a dated view of what is coming up; set incomplete_only to hide work you already finished. For only your own notes use list_planner_notes, and for work that is already late use list_missing_submissions.',
    schema: {
      start_date: z.string().optional().describe('Start of the range, YYYY-MM-DD. Default today.'),
      end_date: z.string().optional().describe('End of the range, YYYY-MM-DD. Default 14 days from now.'),
      incomplete_only: z.boolean().optional().describe('If true, leave out items you have already submitted or marked done.'),
      course_id: z.string().optional().describe('Only this course (numeric ID from list_courses).'),
      limit: LIMIT,
    },
    handler: async (a) => {
      const items = await canvas.paginate('/planner/items', {
        ...dayRange(a.start_date || today(), a.end_date || addDays((a.start_date || today()).slice(0, 10), 14)),
        filter: a.incomplete_only ? 'incomplete_items' : undefined,
        context_codes: a.course_id ? [`course_${a.course_id}`] : undefined,
      }, { max: a.limit || 200, ttl: 30000 });
      const names = new Map((await activeCourses().catch(() => [])).map((c) => [String(c.id), c.name]));
      const when = (r) => Date.parse(r.due_at || r.starts_at || r.posted_at || 0);
      const rows = items.filter((i) => !a.incomplete_only || plannerItem(i).open).map((i) => plannerRow(i, names)).sort((x, y) => when(x) - when(y));
      return ok({ count: rows.length, timezone: TZ, items: rows });
    },
  });

  // ---- Your own to-do notes ------------------------------------------------

  get({
    name: 'list_planner_notes', group: P,
    description: 'List your own to-do notes in the Canvas planner (the ones made with create_planner_note), with each note\'s ID, title, details, to-do date and linked course. Only you can see these notes. Use it to find a note to change with update_planner_note or remove with delete_planner_note. For everything on your plate, assignments and quizzes included, use list_planner_items instead. The date filters match the note\'s to-do date; leave them out to get all your notes (up to 200).',
    path: '/planner_notes',
    schema: {
      start_date: z.string().optional().describe('Only notes on or after this date, YYYY-MM-DD.'),
      end_date: z.string().optional().describe('Only notes on or before this date, YYYY-MM-DD.'),
      course_id: z.string().optional().describe('Only notes linked to this course.'),
    },
    params: (a) => ({ start_date: a.start_date, end_date: a.end_date, context_codes: a.course_id ? [`course_${a.course_id}`] : undefined }),
    paginate: true, max: 200,
    fields: ['id', 'title', 'details', 'todo_date', 'course_id', 'workflow_state', 'linked_object_type', 'linked_object_html_url'],
  });

  tool({
    name: 'create_planner_note', group: P, write: true,
    description: 'Add a reminder or to-do note to your Canvas planner, e.g. "Email Prof. Lee about the extension". It shows on your Canvas To Do list and calendar. Only you see it.',
    schema: {
      title: z.string().describe('What to do, e.g. "Start the lab report".'),
      todo_date: z.string().describe('When, as an ISO 8601 date or date-time, e.g. "2026-11-07" or "2026-11-07T18:00:00".'),
      details: z.string().optional().describe('Optional longer notes.'),
      course_id: z.string().optional().describe('Optional course to file it under (numeric ID from list_courses).'),
    },
    handler: async (a) => {
      const r = await canvas.post('/planner_notes', omitEmpty({ title: a.title, details: a.details, todo_date: a.todo_date, course_id: a.course_id }));
      return ok(omitEmpty({ id: r.id, title: r.title, todo_date: r.todo_date, todo_local: friendly(r.todo_date), course_id: r.course_id }), 'Added to your Canvas planner.');
    },
  });

  tool({
    name: 'update_planner_note', group: P, write: true, confirm: true,
    preview: async (a) => ({ action: 'CHANGE this planner note', ...a }),
    description: 'Change one of your Canvas planner notes: its title, details, date or course.',
    schema: {
      note_id: ID.describe('Planner note ID, from list_planner_notes or list_planner_items (plannable_id of a planner_note).'),
      title: z.string().optional().describe('New title.'),
      details: z.string().optional().describe('New details.'),
      todo_date: z.string().optional().describe('New date, ISO 8601.'),
      course_id: z.string().optional().describe('Course to file it under.'),
    },
    handler: async (a) => {
      const r = await canvas.put(`/planner_notes/${a.note_id}`, omitEmpty({ title: a.title, details: a.details, todo_date: a.todo_date, course_id: a.course_id }));
      return ok(omitEmpty({ id: r.id, title: r.title, todo_date: r.todo_date, todo_local: friendly(r.todo_date), course_id: r.course_id }), 'Updated.');
    },
  });

  tool({
    name: 'delete_planner_note', group: P, write: true, confirm: true,
    preview: async (a) => { const n = await canvas.get(`/planner_notes/${a.note_id}`); return { action: 'DELETE this planner note', title: n.title, todo_date: n.todo_date, updated_at: n.updated_at }; },
    description: 'Delete one of your Canvas planner notes. This only affects your own notes.',
    schema: { note_id: ID.describe('Planner note ID, from list_planner_notes.') },
    handler: async (a) => { await canvas.del(`/planner_notes/${a.note_id}`); return ok({ deleted: a.note_id }, 'Deleted.'); },
  });

  // ---- Checking things off -------------------------------------------------

  async function setOverride(a, fields) {
    const overrides = await canvas.paginate('/planner/overrides', null, { max: 2000, ttl: 0 });
    const existing = overrides.find((o) => o.plannable_type === a.plannable_type && String(o.plannable_id) === String(a.plannable_id));
    return existing
      ? canvas.put(`/planner/overrides/${existing.id}`, fields)
      : canvas.post('/planner/overrides', { plannable_type: a.plannable_type, plannable_id: a.plannable_id, ...fields });
  }
  const itemSchema = {
    plannable_type: z.enum(PLANNABLE).describe('The item type, from list_planner_items: assignment, quiz, discussion_topic, wiki_page, planner_note, calendar_event, announcement, assessment_request or sub_assignment.'),
    plannable_id: ID.describe('The item\'s plannable_id from list_planner_items.'),
  };

  tool({
    name: 'mark_planner_item_done', group: P, write: true,
    description: 'Check an item off (or back on) your Canvas To Do list. This only changes your own list; it does not submit anything.',
    schema: { ...itemSchema, done: z.boolean().optional().describe('true (default) to mark it done, false to mark it not done again.') },
    handler: async (a) => {
      const r = await setOverride(a, { marked_complete: a.done !== false });
      return ok({ plannable_type: a.plannable_type, plannable_id: a.plannable_id, marked_complete: r?.marked_complete ?? a.done !== false }, a.done === false ? 'Marked not done.' : 'Marked done.');
    },
  });

  tool({
    name: 'dismiss_planner_item', group: P, write: true,
    description: 'Hide an item from your Canvas To Do list and its "new activity" badge, without marking it done. This only changes your own list.',
    schema: itemSchema,
    handler: async (a) => {
      await setOverride(a, { dismissed: true });
      return ok({ plannable_type: a.plannable_type, plannable_id: a.plannable_id, dismissed: true }, 'Dismissed from your To Do list.');
    },
  });

  // ---- Getting deadlines into other calendars --------------------------------

  tool({
    name: 'get_calendar_feed_url', group: P,
    description: 'Your personal Canvas calendar feed link and how to subscribe to it in Google Calendar, Apple Calendar or Outlook, so Canvas deadlines show up there and stay updated. The link is private: whoever has it can see your calendar.',
    handler: async () => {
      const profile = await canvas.get('/users/self/profile', null, { ttl: 3600000 });
      const feed = profile?.calendar?.ics;
      if (!feed) return fail('Canvas did not return a calendar feed link for your account. Your school may have turned the feed off.');
      return ok({
        feed_url: feed,
        keep_private: 'Anyone with this link can see your Canvas calendar, so do not share it. It keeps working after you make a new token or delete the old one.',
        how_to_subscribe: {
          google_calendar: 'calendar.google.com > Other calendars (+) > From URL > paste the link > Add calendar. Google refreshes it every few hours.',
          apple_calendar: 'Calendar app > File > New Calendar Subscription > paste the link. On iPhone: Settings > Calendar > Accounts > Add Account > Other > Add Subscribed Calendar.',
          outlook: 'outlook.com calendar > Add calendar > Subscribe from web > paste the link.',
        },
        one_time_file: 'For a one-time file instead of a live feed, use export_deadlines_ics.',
      });
    },
  });

  tool({
    name: 'export_deadlines_ics', group: P, local: true,
    description: 'Save your upcoming Canvas deadlines as an .ics calendar file you can import into Google Calendar, Apple Calendar or Outlook, with a reminder before each one. Nothing changes in Canvas.',
    schema: {
      days: z.number().int().positive().max(365).optional().describe('How many days ahead to include. Default 60.'),
      include_completed: z.boolean().optional().describe('If true, also include work you have already submitted.'),
      include_events: z.boolean().optional().describe('If true, also include calendar events such as class meetings, not just deadlines.'),
      remind_minutes_before: z.number().int().min(0).max(20160).optional().describe('Reminder this many minutes before each deadline. Default 1440 (one day). 0 for no reminder.'),
    },
    handler: async (a) => {
      const days = a.days || 60;
      const host = BASE ? new URL(BASE).hostname : 'canvas';
      const part = parts();
      const events = (await dueWork({ days, all: a.include_completed, max: 1000, ttl: 0 })).filter((i) => i.type !== 'calendar_event')
        .map((i) => deadlineEvent({ id: i.id, type: i.type, title: i.title, course: i.course, due: i.due_at, url: i.url, points: i.points }, host));
      if (a.include_events) {
        const cal = await part.read('calendar events', () => calendarEvents({ from: today(), to: addDays(today(), days), ttl: 0 }), []);
        for (const e of cal) events.push({ uid: `event-${e.id}@${host}`, title: e.title, start: e.start_at, end: e.end_at, allDay: e.all_day ? e.all_day_date || dayKey(e.start_at) : undefined, location: e.location_name, url: e.html_url, description: e.context_name });
      }
      if (!events.length) return ok({ events: 0, note: `Nothing with a date in the next ${days} days.` });
      const text = buildIcs(events, { name: 'Canvas deadlines', remindMinutes: a.remind_minutes_before ?? 1440 });
      const saved = await saveDownload({ text, name: 'canvas-deadlines.ics', contentType: 'text/calendar' });
      return ok({
        saved_to: saved.saved_to, events: events.length, days_ahead: days, could_not_check: part.list(),
        how_to_import: 'Google Calendar: Settings > Import & export > Import. Apple Calendar: File > Import. Outlook: Add calendar > Upload from file. Importing again later adds the new deadlines without duplicating old ones.',
        live_feed_instead: 'For a calendar that updates itself, use get_calendar_feed_url.',
      }, `Saved ${events.length} items to an .ics file.`, { links: [saved.link] });
    },
  });

  // ---- Daily briefing --------------------------------------------------------

  /** The Zoom, Teams or Meet address in an event, so an online class can be opened straight from the briefing. */
  const meetingLink = (e) => /https:\/\/(?:[\w-]+\.)*(?:zoom\.us|teams\.microsoft\.com|teams\.live\.com|meet\.google\.com)\/[^\s"'<>]+/i.exec(`${e.location_name || ''} ${e.location_address || ''} ${e.description || ''}`)?.[0].replaceAll('&amp;', '&');

  const Item = z.object({
    title: z.string(), course: z.string().optional(), type: z.string().optional(),
    due_at: z.string().optional(), due_local: z.string().optional(), points: z.number().optional(), url: z.string().optional(),
  });
  tool({
    name: 'daily_briefing', group: P,
    description: 'Today at a glance: today\'s classes and events, what is due today and tomorrow, missing work, grades posted in the last day, unread announcements and your unread inbox count, in one call. could_not_check names anything Canvas refused; those numbers are left out.',
    output: {
      date: z.string(), timezone: z.string(),
      events_today: z.array(z.object({ title: z.string(), start_local: z.string().optional(), end_local: z.string().optional(), location: z.string().optional(), course: z.string().optional(), join_link: z.string().optional() })).optional(),
      due_today: z.array(Item).optional(), due_tomorrow: z.array(Item).optional(),
      missing_count: z.number().optional(), missing: z.array(Item).optional(),
      new_grades: z.array(z.object({ assignment: z.string(), course: z.string().optional(), score: z.number().optional(), grade: z.string().optional(), points_possible: z.number().optional() })).optional(),
      unread_announcements: z.array(z.object({ title: z.string(), course: z.string().optional(), posted_local: z.string().optional() })).optional(),
      unread_inbox: z.number().nullable(),
      could_not_check: z.array(z.string()).optional(),
    },
    handler: async () => {
      const now = Date.now();
      const day = today();
      const tomorrow = addDays(day, 1);
      const part = parts();
      const due = await part.read('what is due', () => dueWork({ days: 1, wholeToday: true }));
      const events = await part.read('calendar events', () => calendarEvents({ from: day, to: day }));
      const missing = await part.read('missing work', () => canvas.paginate('/users/self/missing_submissions', { include: ['course'], filter: ['submittable'] }, { max: 100, ttl: 60000 }));
      const stream = await part.read('new grades and announcements', () => canvas.paginate('/users/self/activity_stream', { only_active_courses: true }, { max: 300, ttl: 30000, quiet: true, until: (s) => new Date(s.updated_at || s.created_at).getTime() < now - 7 * 86400000 }));
      const unread = await part.read('inbox', () => canvas.get('/conversations/unread_count', null, { ttl: 30000 }));
      const names = new Map((await activeCourses().catch(() => [])).map((c) => [String(c.id), c.name]));
      const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));
      const item = (i) => omitEmpty({ title: i.redo ? `${i.title} (your teacher asked you to redo this)` : i.title, course: i.course, type: i.type, due_at: i.due_at, due_local: friendly(i.due_at), points: num(i.points), url: i.url });
      const since = (days) => (s) => new Date(s.updated_at || s.created_at).getTime() > now - days * 86400000;
      const data = {
        date: new Date(now).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }), timezone: TZ,
        events_today: events?.map((e) => omitEmpty({ title: String(e.title || '(untitled)'), start_local: e.all_day ? 'all day' : localize(e.start_at), end_local: e.all_day ? undefined : localize(e.end_at), location: e.location_name, course: e.context_name, join_link: meetingLink(e) })),
        due_today: due?.filter((i) => dayKey(i.due_at) === day).map(item),
        due_tomorrow: due?.filter((i) => dayKey(i.due_at) === tomorrow).map(item),
        missing_count: missing?.length,
        missing: missing?.slice(0, 8).map((m) => omitEmpty({ title: String(m.name || '(untitled)'), course: m.course?.name, due_at: m.due_at, due_local: friendly(m.due_at), points: num(m.points_possible), url: m.html_url })),
        new_grades: stream?.filter((s) => s.type === 'Submission' && (s.score != null || s.grade) && since(1)(s))
          .map((s) => omitEmpty({ assignment: String(s.assignment?.name || s.title || 'An assignment'), course: names.get(String(s.course_id)), score: num(s.score), grade: s.grade != null ? String(s.grade) : undefined, points_possible: num(s.assignment?.points_possible) })),
        unread_announcements: stream?.filter((s) => s.type === 'Announcement' && s.read_state === false && since(7)(s))
          .map((s) => omitEmpty({ title: String(s.title || '(untitled)'), course: names.get(String(s.course_id)), posted_local: friendly(s.created_at) })),
        unread_inbox: num(unread?.unread_count) ?? null,
        could_not_check: part.list(),
      };
      return ok(data, null, { structured: JSON.parse(JSON.stringify(data)) });
    },
  });

  // ---- Study plans -----------------------------------------------------------

  tool({
    name: 'study_plan', group: P,
    description: 'Propose study blocks for everything due in the next N days: estimates the hours each item needs, then spreads them over the days before each deadline inside your study hours, around your Canvas calendar. Read-only; use schedule_study_plan to put the blocks on your calendar.',
    schema: {
      days: z.number().int().positive().max(60).optional().describe('How many days ahead to plan. Default 14.'),
      day_start: z.string().optional().describe('Earliest study time each day, such as "16:00" or "4pm". Default "16:00".'),
      day_end: z.string().optional().describe('Latest study time each day, such as "21:00" or "9pm"; a time after midnight is fine. Default "21:00".'),
      max_hours_per_day: z.number().positive().max(12).optional().describe('Most study hours per day. Default 3.'),
      block_minutes: z.number().int().min(15).max(240).optional().describe('Length of each study block in minutes. Default 60.'),
      skip_weekends: z.boolean().optional().describe('If true, plan nothing on Saturdays and Sundays.'),
      course_id: z.string().optional().describe('Only plan for this course.'),
    },
    handler: async (a) => {
      const days = a.days || 14;
      for (const t of [a.day_start, a.day_end]) if (t && parseClock(t) === undefined) return fail(`"${t}" isn't a time I can read. Use one like "16:00" or "4pm".`);
      const part = parts();
      const due = await dueWork({ days, course_id: a.course_id });
      const missing = await part.read('missing work', () => canvas.paginate('/users/self/missing_submissions', { include: ['course'], filter: ['submittable'] }, { max: 100, ttl: 60000 }), []);
      const busy = (await part.read('your calendar, so blocks may overlap a class', () => calendarEvents({ from: today(), to: addDays(today(), days) }), []))
        .filter((e) => !e.all_day).map((e) => ({ start: e.start_at, end: e.end_at }));
      const work = [
        ...missing.filter((m) => !a.course_id || String(m.course_id) === String(a.course_id))
          .map((m) => ({ title: m.name || 'Missing work', type: 'assignment', points: m.points_possible, due_at: m.due_at, course: m.course?.name, course_id: String(m.course_id), overdue: true })),
        ...due.map((i) => ({ title: i.title, type: i.type, points: i.points, due_at: i.due_at, course: i.course, course_id: i.course_id })),
      ];
      const plan = planStudyBlocks(work, { tz: TZ, dayStart: a.day_start, dayEnd: a.day_end, maxHoursPerDay: a.max_hours_per_day, blockMinutes: a.block_minutes, skipWeekends: a.skip_weekends, busy });
      const short = plan.items.filter((i) => i.unscheduled_hours > 0);
      return ok(omitEmpty({
        window_days: days, timezone: TZ,
        total_study_hours: Number(plan.blocks.reduce((t, b) => t + (new Date(b.end) - new Date(b.start)) / 3600000, 0).toFixed(1)),
        blocks: plan.blocks.map((b) => omitEmpty({ title: b.title, when: friendly(b.start), start: b.start, end: b.end, course: b.course, course_id: b.course_id, due: friendly(b.due_at) })),
        per_item: plan.items,
        could_not_check: part.list(),
        could_not_fit: short.length ? short.map((i) => `${i.title}: ${i.unscheduled_hours}h more than fits before it is due. Start earlier, raise max_hours_per_day or widen the study hours.`) : undefined,
        how_estimates_work: 'Exams 6h, projects and papers 4-10h, quizzes 1.5h, discussions 1h, other work 1-5h by points. These are rough; adjust them with the user.',
        next_step: 'To put these on the Canvas calendar (or as planner notes), call schedule_study_plan with the blocks the user wants.',
      }));
    },
  });

  const MARK = 'Study block planned with your AI assistant.';
  /** Study blocks from today on that this tool made earlier. Anything the student wrote is never in here. */
  async function plannedBefore() {
    const events = await calendarEvents({ from: today(), to: addDays(today(), 180), ttl: 0 });
    const notes = await canvas.paginate('/planner_notes', { start_date: dayRange(today(), today()).start_date }, { max: 500, ttl: 0 });
    return [
      ...events.filter((e) => String(e.description || '').includes(MARK)).map((e) => ({ path: `/calendar_events/${e.id}`, title: `${e.title}, ${friendly(e.start_at)}` })),
      ...notes.filter((n) => /^Study block until /.test(n.details || '')).map((n) => ({ path: `/planner_notes/${n.id}`, title: `${n.title}, ${friendly(n.todo_date)}` })),
    ];
  }

  const scheduleBlocks = async (a) => {
    const user = await me();
    const before = a.replace ? await plannedBefore() : [];
    const created = [];
    const failed = [];
    for (const b of a.blocks) {
      try {
        if (a.add_to === 'planner') {
          const r = await canvas.post('/planner_notes', omitEmpty({ title: b.title, todo_date: b.start, details: `Study block until ${localize(b.end)}.`, course_id: b.course_id }));
          created.push({ id: r.id, title: r.title, when: friendly(b.start) });
        } else {
          const r = await canvas.post('/calendar_events', { calendar_event: { context_code: `user_${user.id}`, title: b.title, start_at: b.start, end_at: b.end, description: MARK } });
          created.push({ id: r.id, title: r.title, when: friendly(b.start) });
        }
      } catch (e) { failed.push({ title: b.title, error: e.message }); }
    }
    // The old plan only goes once the whole new one is in.
    let removed = 0;
    if (!failed.length) for (const b of before) try { await canvas.del(b.path); removed += 1; } catch (e) { failed.push({ title: b.title, error: e.message }); }
    return ok(omitEmpty({ added_to: a.add_to === 'planner' ? 'Canvas planner notes' : 'your Canvas calendar', created: created.length, items: created, removed_from_earlier_plan: removed || undefined, failed, note: failed.length && before.length && !removed ? 'The earlier plan was kept, because not every new block could be added.' : undefined }), `Added ${created.length} study block${created.length === 1 ? '' : 's'}${removed ? ` and removed ${removed} from the earlier plan` : ''}.`);
  };
  scheduleBlocks.preview = async (a) => {
    if (!a.blocks.length && !a.replace) throw new CanvasError('There are no blocks to add. To only clear the earlier plan, set replace to true.', { code: 'BLOCKED' });
    const place = a.add_to === 'planner' ? 'your Canvas planner' : 'your Canvas calendar';
    return omitEmpty({
      action: `${a.blocks.length ? `Add ${a.blocks.length} study blocks to ${place}` : 'Clear your study plan'}${a.replace && a.blocks.length ? ', in place of the ones planned earlier' : ''}`,
      blocks: a.blocks.map((b) => `${b.title}, ${friendly(b.start)}`),
      removes: a.replace ? (await plannedBefore()).map((b) => b.title) : undefined,
      visible_to: 'only you',
    });
  };
  tool({
    name: 'schedule_study_plan', group: P, write: true, confirm: true,
    description: 'Put study blocks (from study_plan) on your personal Canvas calendar, or add them as planner notes. Only you see them. At most 60 blocks per call. With replace, the study blocks this tool added earlier are removed, to plan again or (with no blocks) to clear the plan.',
    schema: {
      blocks: z.array(z.object({
        title: z.string().describe('Block title, e.g. "Study: Lab report".'),
        start: z.string().describe('Start, ISO 8601.'),
        end: z.string().describe('End, ISO 8601.'),
        course_id: z.string().optional().describe('Optional course ID.'),
      })).max(60).describe('The blocks to add, usually copied from study_plan. At most 60; send the rest in a second call.'),
      add_to: z.enum(['calendar', 'planner']).optional().describe('"calendar" (default) for timed calendar events, or "planner" for to-do notes.'),
      replace: z.boolean().optional().describe('Also remove the study blocks this tool added earlier, from today on. Your own events stay.'),
    },
    handler: scheduleBlocks,
  });
}
