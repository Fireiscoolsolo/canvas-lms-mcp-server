// Phone alerts for the Remote Edition: new grades, new announcements, work due soon, a Canvas token that is about to
// expire, sign-ins to your server, and (when turned on) new assignments, teacher comments, new inbox messages and a
// grade dropping below a line you pick. Sent through ntfy, Discord, Telegram, Slack, Microsoft Teams and/or
// Pushover, as they happen or as one daily digest, held back during quiet hours. Only the computer that is serving
// runs index.js, so a group of computers never sends the same alert twice.
import fs from 'node:fs';
import path from 'node:path';
import { writePrivate } from './env-file.js';
import { readConfig } from './core/config.js';

// Where the "already told you about this" state lives in your Canvas custom-data store, so every computer shares it.
const NAMESPACE = 'io.github.fireiscoolsolo.canvas-mcp';
const STATE_SCOPE = '/users/self/custom_data/alerts';
const ALL_TYPES = ['grades', 'announcements', 'due', 'token', 'assignments', 'comments', 'inbox', 'grade_drop', 'security'];
const DEFAULT_TYPES = ['grades', 'announcements', 'due', 'token', 'security'];
// Sent right away even in digest mode or quiet hours, because they can't wait.
const URGENT = new Set(['due', 'token', 'security']);
const TAGS = { grades: 'mortar_board', announcements: 'loudspeaker', due: 'alarm_clock', token: 'key', test: 'white_check_mark', assignments: 'memo', comments: 'speech_balloon', inbox: 'envelope', grade_drop: 'chart_with_downwards_trend', security: 'lock', digest: 'sunrise' };
const DAY = 86400000;
const SUMMARY_AFTER = 3; // more than this of one kind at once become one alert
const DIGEST_LATE_MIN = 6 * 60; // a computer that was off all morning skips that day's digest
const NEW_ITEM_DAYS = 60;

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
/** "7:30" -> "07:30", "10 pm" -> "22:00", or null. */
export function parseClock(v) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?m\.?)?$/i.exec(String(v || '').trim());
  if (!m || Number(m[2] || 0) > 59) return null;
  let hour = Number(m[1]);
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
  }
  return hour > 23 ? null : `${String(hour).padStart(2, '0')}:${m[2] || '00'}`;
}
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** The alert types someone asked for: also "grade", "grade drop" and "messages". What can't be read goes in `problems`. */
function readTypes(value, problems) {
  const asked = list(value).map((t) => t.toLowerCase().replace(/[\s-]+/g, '_'));
  if (!asked.length) return DEFAULT_TYPES;
  if (asked.length === 1 && ['none', 'off'].includes(asked[0])) return [];
  const types = asked.map((t) => (/^messages?$/.test(t) ? 'inbox' : ALL_TYPES.find((x) => x === t || x === `${t}s`)));
  const unknown = asked.filter((_t, i) => !types[i]);
  const known = types.filter(Boolean);
  if (unknown.length) problems.push(`CANVAS_ALERTS has ${unknown.map((t) => `"${t}"`).join(', ')}, which isn't a kind of alert.${known.length ? '' : ' The usual ones are on instead.'} The kinds are: ${ALL_TYPES.join(', ')}.`);
  return known.length ? known : DEFAULT_TYPES;
}

/** The settings, with what couldn't be read in `problems`, as sentences to show. */
export function alertSettings(env = process.env) {
  const problems = [];
  const text = (key) => String(env[key] || '').trim();
  const number = (key, unit, instead) => {
    if (!text(key)) return instead;
    const m = new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(?:${unit})?$`, 'i').exec(text(key));
    if (!m) problems.push(`${key} is "${text(key)}", which isn't a number, so ${instead} is used.`);
    return Number(m?.[1]) || instead;
  };
  const types = readTypes(env.CANVAS_ALERTS, problems);
  const digest = parseClock(text('CANVAS_ALERTS_DIGEST'));
  if (text('CANVAS_ALERTS_DIGEST') && !digest) problems.push(`CANVAS_ALERTS_DIGEST is "${text('CANVAS_ALERTS_DIGEST')}", which isn't a time, so there is no digest. Write it like 07:30.`);
  const quiet = text('CANVAS_ALERTS_QUIET').split(/\s*(?:-|–|\bto\b)\s*/i).map(parseClock);
  const isQuiet = quiet.length === 2 && quiet.every(Boolean);
  if (text('CANVAS_ALERTS_QUIET') && !isQuiet) problems.push(`CANVAS_ALERTS_QUIET is "${text('CANVAS_ALERTS_QUIET')}", which isn't two times, so there are no quiet hours. Write it like 22:00-07:00.`);
  const askedMode = text('CANVAS_ALERTS_MODE').toLowerCase();
  const knownMode = ['instant', 'digest', 'both'].includes(askedMode);
  if (askedMode && !knownMode) problems.push(`CANVAS_ALERTS_MODE is "${askedMode}". It can be instant, digest or both.`);
  const mode = knownMode ? askedMode : digest ? 'both' : 'instant';
  // ntfy shows the topic as a web address, so people paste the whole address.
  const ntfy = /^(https?:\/\/.+)\/([^/]+)\/?$/i.exec(text('CANVAS_ALERTS_NTFY_TOPIC'));
  const ntfyTopic = ntfy ? ntfy[2] : text('CANVAS_ALERTS_NTFY_TOPIC');
  if (ntfyTopic && !/^[\w-]{1,64}$/.test(ntfyTopic)) problems.push('CANVAS_ALERTS_NTFY_TOPIC can\'t be a topic name. Use only letters, digits, - and _, at most 64.');
  return {
    problems,
    ntfyTopic,
    ntfyServer: (ntfy ? ntfy[1] : text('CANVAS_ALERTS_NTFY_SERVER') || 'https://ntfy.sh').replace(/\/+$/, ''),
    discordWebhook: String(env.CANVAS_ALERTS_DISCORD_WEBHOOK || '').trim(),
    telegramToken: String(env.CANVAS_ALERTS_TELEGRAM_TOKEN || '').trim(),
    telegramChatId: String(env.CANVAS_ALERTS_TELEGRAM_CHAT_ID || '').trim(),
    slackWebhook: String(env.CANVAS_ALERTS_SLACK_WEBHOOK || '').trim(),
    teamsWebhook: String(env.CANVAS_ALERTS_TEAMS_WEBHOOK || '').trim(),
    pushoverToken: String(env.CANVAS_ALERTS_PUSHOVER_TOKEN || '').trim(),
    pushoverUser: String(env.CANVAS_ALERTS_PUSHOVER_USER || '').trim(),
    types: new Set(types),
    intervalMinutes: Math.max(5, number('CANVAS_ALERTS_INTERVAL_MINUTES', 'm|mins?|minutes?', 15)),
    dueHours: Math.max(1, number('CANVAS_ALERTS_DUE_HOURS', 'h|hrs?|hours?', 24)),
    tokenDays: 5,
    gradeBelow: Math.min(100, Math.max(1, number('CANVAS_ALERTS_GRADE_BELOW', '%', 70))),
    digest,
    mode: digest ? mode : 'instant',
    quiet: isQuiet ? { start: quiet[0], end: quiet[1] } : null,
    courses: list(env.CANVAS_ALERTS_COURSES).map((s) => s.toLowerCase()),
    skipCourses: list(env.CANVAS_ALERTS_SKIP_COURSES).map((s) => s.toLowerCase()),
    tz: readConfig(env, { readStore: () => '' }).tz,
  };
}

const plain = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const when = (d, tz) => d.toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The local date ("2026-11-02") and minutes after midnight in the user's time zone. */
export function localClock(now, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function inQuietHours(now, settings) {
  if (!settings.quiet) return false;
  const m = localClock(now, settings.tz).minutes;
  const s = minutesOf(settings.quiet.start), e = minutesOf(settings.quiet.end);
  return s <= e ? m >= s && m < e : m >= s || m < e;
}

/** Whether alerts about this course should be sent, from CANVAS_ALERTS_COURSES / CANVAS_ALERTS_SKIP_COURSES. */
export function courseAllowed(id, name, settings) {
  const n = String(name || '').toLowerCase();
  // "AP" is a word in the name, not the middle of "Rap Music". A short number is only ever an ID.
  const words = n.split(/[^\p{L}\p{N}]+/u);
  const hit = (entry) => entry === String(id) || (entry.length > 2 ? n.includes(entry) : !/^\d+$/.test(entry) && words.includes(entry));
  if (settings.courses.length && !settings.courses.some(hit)) return false;
  return !settings.skipCourses.some(hit);
}

/** Work to hand in, not the events, notes, pages and announcements the planner also lists. */
const isWork = (i) => ['assignment', 'quiz', 'sub_assignment', 'assessment_request'].includes(i.plannable_type) || Boolean(i.plannable?.due_at);

const SUMMARY_TITLES = {
  grades: (n) => `${n} new grades posted`, announcements: (n) => `${n} new announcements`, assignments: (n) => `${n} new assignments`,
  comments: (n) => `${n} new comments`, inbox: (n) => `${n} new messages`, due: (n) => `${n} things due soon`, grade_drop: (n) => `${n} grades are low`,
};

/** Many alerts of one kind (the end of term, a teacher publishing a whole course) become one instead of a burst. */
function summarize(alerts, baseUrl) {
  return alerts.flatMap((a) => {
    const same = alerts.filter((x) => x.type === a.type);
    if (same.length <= SUMMARY_AFTER || !SUMMARY_TITLES[a.type]) return [a];
    if (same[0] !== a) return [];
    const lines = same.map((x) => clip(`${x.title.replace(/^(New \w+ (in|from) |Announcement in |Due in \d+ hours?: )/, '')}: ${x.message}`, 200));
    let shown = 0;
    for (let size = 0; shown < lines.length && size + lines[shown].length < 900; shown++) size += lines[shown].length + 1;
    if (shown < lines.length) lines.splice(shown, lines.length, `and ${lines.length - shown} more`);
    const keys = same.flatMap((x) => x.due_keys || []);
    return [{ type: a.type, title: SUMMARY_TITLES[a.type](same.length), message: lines.join('\n'), url: `${baseUrl}/${a.type === 'grades' ? 'grades' : a.type === 'inbox' ? 'conversations' : ''}`, ...(keys.length ? { due_keys: keys } : {}) }];
  });
}

/**
 * Decide which alerts to send. Pure: takes what Canvas returned plus the saved state and returns the alerts and
 * the next state. The very first run only records a starting point, so nothing old is announced. `failed` names what
 * Canvas didn't answer: news since the last check then waits, and last_check stays, so nothing is skipped for good.
 */
export function collectAlerts({ stream = [], planner = [], upcoming = [], conversations = [], grades = [], tokens = [], me = null, courseNames = {}, state = {}, now = new Date(), settings, baseUrl = '', failed = new Set() }) {
  const alerts = [];
  const unread = failed.has('stream') || failed.has('conversations');
  const next = { ...state, last_check: unread ? state.last_check : now.toISOString(), due_alerted: { ...(state.due_alerted || {}) }, token_alerted_on: state.token_alerted_on || null };
  const since = state.last_check ? new Date(state.last_check) : null;
  const course = (id) => courseNames[String(id)] || 'one of your courses';
  const allowed = (id, name) => courseAllowed(id, name || courseNames[String(id)], settings);
  const absolute = (url) => (!url ? undefined : /^https?:\/\//.test(url) ? url : `${baseUrl}${url}`);

  if (since && !unread) {
    const gradeAlerts = [];
    for (const s of stream) {
      const at = new Date(s.updated_at || s.created_at);
      if (!(at > since) || !allowed(s.course_id)) continue;
      if (s.type === 'Submission' && settings.types.has('grades') && (s.score != null || s.grade)) {
        const pts = s.assignment?.points_possible;
        const shown = s.score != null ? `${s.score}${pts ? `/${pts}` : ''}` : s.grade;
        const letter = s.grade && s.score != null && String(s.grade) !== String(s.score) ? ` (${s.grade})` : '';
        gradeAlerts.push({ type: 'grades', title: `New grade in ${course(s.course_id)}`, message: `${s.assignment?.name || s.title || 'An assignment'}: ${shown}${letter}`, url: absolute(s.html_url) });
      } else if (s.type === 'Announcement' && settings.types.has('announcements')) {
        const body = plain(s.message);
        alerts.push({ type: 'announcements', title: `Announcement in ${course(s.course_id)}`, message: clip(`${s.title}${body ? `: ${body}` : ''}`, 300), url: absolute(s.html_url) });
      }
    }
    alerts.unshift(...gradeAlerts);

    if (settings.types.has('comments')) {
      for (const s of stream) {
        if (s.type !== 'Submission' || !allowed(s.course_id)) continue;
        for (const c of s.submission_comments || []) {
          if (!(new Date(c.created_at) > since) || (me && String(c.author_id) === String(me))) continue;
          alerts.push({ type: 'comments', title: `New comment from ${c.author_name || 'your teacher'}`, message: clip(`${s.assignment?.name || s.title || 'An assignment'} (${course(s.course_id)}): ${plain(c.comment)}`, 300), url: absolute(s.html_url) });
        }
      }
    }

    if (settings.types.has('inbox')) {
      for (const c of conversations) {
        if (!(new Date(c.last_message_at) > since)) continue;
        if (c.last_authored_message_at && c.last_authored_message_at === c.last_message_at) continue;
        const from = (c.participants || []).filter((p) => !me || String(p.id) !== String(me)).map((p) => p.name).slice(0, 2).join(', ');
        alerts.push({ type: 'inbox', title: `New message${from ? ` from ${from}` : ''}`, message: clip(`${c.subject || '(no subject)'}: ${plain(c.last_message)}`, 300), url: `${baseUrl}/conversations` });
      }
    }
  }

  if (settings.types.has('assignments') && !failed.has('upcoming')) {
    const kinds = { assignment: 'assignment', quiz: 'quiz', discussion_topic: 'discussion' };
    const known = new Set(state.known_items || []);
    const seeded = Array.isArray(state.known_items);
    const current = upcoming.filter((i) => kinds[i.plannable_type]).map((i) => ({ key: `${i.plannable_type}:${i.plannable_id}`, i }));
    if (seeded) {
      for (const { key, i } of current) {
        if (known.has(key) || !allowed(i.course_id, i.context_name)) continue;
        const due = i.plannable?.due_at || i.plannable_date;
        const pts = i.plannable?.points_possible;
        alerts.push({ type: 'assignments', title: `New ${kinds[i.plannable_type]} in ${i.context_name || course(i.course_id)}`, message: `${i.plannable?.title || 'Untitled'}${due ? `, due ${when(new Date(due), settings.tz)}` : ''}${pts ? ` (${pts} points)` : ''}`, url: absolute(i.html_url) });
      }
    }
    next.known_items = [...new Set([...current.map((c) => c.key), ...known])].slice(0, 3000);
  }

  if (settings.types.has('grade_drop')) {
    const alerted = { ...(state.grade_alerted || {}) };
    for (const g of grades) {
      if (g.score === null || g.score === undefined || !allowed(g.course_id, g.name)) continue;
      const key = String(g.course_id);
      if (g.score < settings.gradeBelow) {
        if (alerted[key] === undefined || g.score <= alerted[key] - 2) {
          alerts.push({ type: 'grade_drop', title: `${g.name || course(g.course_id)} is at ${g.score}%`, message: `Your grade dropped below ${settings.gradeBelow}%. Ask your AI "what do I need on the rest of ${g.name || 'this course'}?" to plan a comeback.`, url: `${baseUrl}/courses/${g.course_id}/grades` });
          alerted[key] = g.score;
        }
      } else {
        delete alerted[key];
      }
    }
    next.grade_alerted = alerted;
  }

  if (settings.types.has('due')) {
    const horizon = now.getTime() + settings.dueHours * 3600000;
    for (const i of planner) {
      const due = i.plannable?.due_at || i.plannable_date;
      if (!due || !isWork(i) || !allowed(i.course_id, i.context_name)) continue;
      const d = new Date(due);
      if (d.getTime() < now.getTime() || d.getTime() > horizon) continue;
      const sub = i.submissions || {};
      if (sub.submitted || sub.excused || sub.graded || i.planner_override?.marked_complete) continue;
      const key = `${i.plannable_type || 'item'}:${i.plannable_id}`;
      // Before 1.6.0 only the number was kept, which a quiz and an assignment can share.
      if (next.due_alerted[key] === due || next.due_alerted[String(i.plannable_id)] === due) continue;
      next.due_alerted[key] = due;
      const hours = Math.max(1, Math.round((d.getTime() - now.getTime()) / 3600000));
      alerts.push({
        type: 'due',
        title: `Due in ${hours} hour${hours === 1 ? '' : 's'}: ${i.plannable?.title || 'an assignment'}`,
        message: `${i.context_name || course(i.course_id)}, due ${when(d, settings.tz)}. Not submitted yet.`,
        url: absolute(i.html_url),
        due_keys: [key],
      });
    }
    for (const [key, due] of Object.entries(next.due_alerted)) if (new Date(due).getTime() < now.getTime() - 7 * DAY) delete next.due_alerted[key];
  }

  if (settings.types.has('token')) {
    const today = now.toISOString().slice(0, 10);
    const expiring = tokens
      .filter((t) => t.expires_at && (!t.workflow_state || t.workflow_state === 'active'))
      .map((t) => ({ at: new Date(t.expires_at), days: (new Date(t.expires_at).getTime() - now.getTime()) / DAY }))
      .filter((t) => t.days >= 0 && t.days <= settings.tokenDays)
      .sort((a, b) => a.days - b.days)[0];
    if (expiring && next.token_alerted_on !== today) {
      next.token_alerted_on = today;
      const days = Math.ceil(expiring.days);
      alerts.push({
        type: 'token',
        title: 'Your Canvas token expires soon',
        message: `A Canvas access token expires in ${days} day${days === 1 ? '' : 's'} (${when(expiring.at, settings.tz)}). If it's the one this server uses, make a new one in Canvas (Account → Settings → New Access Token) and put it in your .env, or use Auto update in the setup app.`,
        url: `${baseUrl}/profile/settings`,
      });
    }
  }
  return { alerts: summarize(alerts, baseUrl), state: next };
}

/**
 * Apply digest mode and quiet hours. Urgent alerts always go out right away. In digest mode the rest wait for the
 * digest (for_digest). During quiet hours they are held (queued), then sent together, as one summary if there are many.
 */
export function planDelivery({ alerts, state = {}, settings, now = new Date() }) {
  const next = { ...state };
  const pool = [...(state.queued || []), ...alerts];
  const urgent = pool.filter((a) => URGENT.has(a.type));
  const rest = pool.filter((a) => !URGENT.has(a.type));
  next.queued = [];
  if (settings.mode === 'digest') {
    next.for_digest = [...(state.for_digest || []), ...rest].slice(-50);
    return { send: urgent, state: next };
  }
  if (inQuietHours(now, settings)) {
    next.queued = rest.slice(-50);
    return { send: urgent, state: next };
  }
  const held = (state.queued || []).filter((a) => !URGENT.has(a.type));
  const summary = held.length > 3
    ? [{ type: 'digest', title: `While you were away: ${held.length} alerts`, message: clip(held.map((a) => `• ${a.title}`).join('\n'), 900) }]
    : held;
  return { send: [...summary, ...urgent, ...rest.slice(held.length)], state: next };
}

export function digestDue(now, settings, state = {}) {
  if (!settings.digest || settings.mode === 'instant') return false;
  const { date, minutes } = localClock(now, settings.tz);
  const late = minutes - minutesOf(settings.digest);
  return late >= 0 && late < DIGEST_LATE_MIN && state.digest_sent_on !== date;
}

/** One message with the day ahead: due today and tomorrow, new grades, missing work, unread messages and `also`, the alerts that waited for it. */
export function buildDigest({ planner = [], stream = [], missingCount = 0, unreadCount = null, also = [], courseNames = {}, now = new Date(), settings, baseUrl = '' }) {
  const { date } = localClock(now, settings.tz);
  const tomorrow = new Date(Date.parse(date) + DAY).toISOString().slice(0, 10); // the next date, also on a day with 25 hours
  const dayOf = (d) => localClock(new Date(d), settings.tz).date;
  const open = planner.filter((i) => (i.plannable?.due_at || i.plannable_date) && !i.submissions?.submitted && !i.submissions?.excused && !i.submissions?.graded && !i.planner_override?.marked_complete && courseAllowed(i.course_id, i.context_name, settings));
  const due = open.filter(isWork);
  const line = (i) => `${i.plannable?.title || 'Untitled'} (${i.context_name || courseNames[String(i.course_id)] || (isWork(i) ? 'course' : 'yours')}, ${new Date(i.plannable?.due_at || i.plannable_date).toLocaleTimeString('en-US', { timeZone: settings.tz, hour: 'numeric', minute: '2-digit' })})`;
  const today = due.filter((i) => dayOf(i.plannable?.due_at || i.plannable_date) === date);
  const tmr = due.filter((i) => dayOf(i.plannable?.due_at || i.plannable_date) === tomorrow);
  const other = open.filter((i) => !isWork(i) && i.plannable_type !== 'announcement' && dayOf(i.plannable_date) === date);
  const grades = stream.filter((s) => s.type === 'Submission' && (s.score != null || s.grade) && now - new Date(s.updated_at || s.created_at) < DAY);
  const news = also.filter((a) => a.type !== 'grades'); // grades have their own line
  const parts = [
    today.length ? `Due today: ${today.map(line).join('; ')}` : 'Nothing due today.',
    other.length ? `Also today: ${other.map(line).join('; ')}` : null,
    tmr.length ? `Due tomorrow: ${tmr.map(line).join('; ')}` : null,
    grades.length ? `New grades: ${grades.map((g) => `${g.assignment?.name || g.title} ${g.score ?? g.grade}${g.assignment?.points_possible ? `/${g.assignment.points_possible}` : ''}`).join('; ')}` : null,
    missingCount ? `Missing work: ${missingCount}` : null,
    unreadCount ? `Unread messages: ${unreadCount}` : null,
    news.length ? `Also new:\n${news.map((a) => `• ${a.title}: ${clip(a.message || '', 120)}`).join('\n')}` : null,
  ].filter(Boolean);
  return { type: 'digest', title: today.length ? `Your Canvas day: ${today.length} due today` : 'Your Canvas day', message: clip(parts.join('\n'), 900), url: `${baseUrl}/` };
}

const slack = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const CHANNELS = [
  ['ntfy', (s) => s.ntfyTopic, (a, s) => [`${s.ntfyServer}/`, json({
    topic: s.ntfyTopic, title: a.title, message: a.message, click: a.url,
    tags: [TAGS[a.type] || 'bell'], priority: URGENT.has(a.type) ? 4 : 3,
  })]],
  ['Discord', (s) => s.discordWebhook, (a, s) => [s.discordWebhook, json({ content: clip(`**${a.title}**\n${a.message}${a.url ? `\n<${a.url}>` : ''}`, 1900), allowed_mentions: { parse: [] } })]],
  ['Telegram', (s) => s.telegramToken && s.telegramChatId, (a, s) => [`https://api.telegram.org/bot${s.telegramToken}/sendMessage`, json({ chat_id: s.telegramChatId, text: clip(`${a.title}\n${a.message}${a.url ? `\n${a.url}` : ''}`, 4000), disable_web_page_preview: true })]],
  ['Slack', (s) => s.slackWebhook, (a, s) => [s.slackWebhook, json({ text: clip(`*${slack(a.title)}*\n${slack(a.message)}${a.url ? `\n<${a.url}|Open in Canvas>` : ''}`, 3000) })]],
  ['Teams', (s) => s.teamsWebhook, (a, s) => [s.teamsWebhook, json({
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [{ type: 'TextBlock', text: a.title, weight: 'Bolder', wrap: true }, { type: 'TextBlock', text: a.message, wrap: true }],
        actions: a.url ? [{ type: 'Action.OpenUrl', title: 'Open in Canvas', url: a.url }] : [],
      },
    }],
  })]],
  ['Pushover', (s) => s.pushoverToken && s.pushoverUser, (a, s) => ['https://api.pushover.net/1/messages.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: s.pushoverToken, user: s.pushoverUser, title: clip(a.title, 250), message: clip(a.message, 1024), ...(a.url ? { url: a.url, url_title: 'Open in Canvas' } : {}), priority: URGENT.has(a.type) ? '1' : '0' }).toString(),
  }]],
];

/** Names of the channels that are set up. */
export const channelsOf = (s) => CHANNELS.filter(([, on]) => on(s)).map(([name]) => name);
export const alertsEnabled = (s) => channelsOf(s).length > 0 && s.types.size > 0;

/** Send one alert to every configured channel. Throws if none of them accepted it. */
export async function deliver(alert, settings, fetchImpl = fetch) {
  const sends = CHANNELS.filter(([, on]) => on(settings)).map(([name, , build]) => [name, (async () => fetchImpl(...build(alert, settings)))()]);
  const results = await Promise.allSettled(sends.map(([, p]) => p));
  const failed = results
    .map((r, i) => (r.status === 'rejected' ? `${sends[i][0]}: ${r.reason.message}` : r.value.ok ? null : `${sends[i][0]}: HTTP ${r.value.status}`))
    .filter(Boolean);
  if (failed.length === sends.length) throw Object.assign(new Error(`Alert not delivered (${failed.join('; ')})`), { failed });
  return failed;
}

/** What the status page and `status` command show about alerts. No secrets. */
export function describeAlerts(settings) {
  return {
    on: alertsEnabled(settings),
    channels: channelsOf(settings),
    types: [...settings.types],
    every_minutes: settings.intervalMinutes,
    digest: settings.digest ? `${settings.digest}${settings.mode === 'digest' ? ' (only urgent alerts in between)' : ''}` : null,
    quiet: settings.quiet ? `${settings.quiet.start} to ${settings.quiet.end}` : null,
  };
}

/** Saved state: in your Canvas custom-data store so every computer shares it, and in a local file. The newest one counts. */
function stateStore(canvas, file) {
  return {
    async load() {
      let [shared, local] = [{}, {}];
      try { shared = (await canvas.get(STATE_SCOPE, { ns: NAMESPACE }, { ttl: 0 }))?.data || {}; } catch { /* not saved in Canvas yet, or the school turned custom data off */ }
      try { local = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* the first run */ }
      const age = (s) => Date.parse(s.saved_at || s.last_check) || 0;
      return age(local) > age(shared) ? local : shared;
    },
    async save(unstamped) {
      const state = { ...unstamped, saved_at: new Date().toISOString() };
      try { writePrivate(file, JSON.stringify(state)); } catch { /* read-only folder; Canvas copy still saved */ }
      await canvas.put(STATE_SCOPE, { ns: NAMESPACE, data: state }).catch(() => {});
    },
  };
}

export async function gatherAlertData(canvas, settings, now, { digest = false } = {}) {
  const want = (t) => settings.types.has(t);
  const iso = (ms) => new Date(ms).toISOString();
  const failed = new Set(); // what Canvas didn't answer: not the same as nothing new
  const missed = (what, instead) => (e) => { failed.add(what); if (e?.code === 'TOKEN') failed.add('token'); return instead; };
  const stream = want('grades') || want('announcements') || want('comments') || digest
    ? await canvas.paginate('/users/self/activity_stream', { only_active_courses: true }, { max: 100, ttl: 0 }).catch(missed('stream', []))
    : [];
  const planner = want('due') || digest
    ? await canvas.paginate('/planner/items', { start_date: iso(now.getTime()), end_date: iso(now.getTime() + Math.max(settings.dueHours, digest ? 50 : 0) * 3600000), filter: 'incomplete_items' }, { max: 100, ttl: 0 }).catch(missed('planner', []))
    : [];
  const upcoming = want('assignments')
    ? await canvas.paginate('/planner/items', { start_date: iso(now.getTime() - DAY), end_date: iso(now.getTime() + NEW_ITEM_DAYS * DAY) }, { max: 300, ttl: 0 }).catch(missed('upcoming', []))
    : [];
  const me = want('token') || want('comments') || want('inbox') ? await canvas.get('/users/self', null, { ttl: 3600000 }).catch(() => null) : null;
  const tokens = want('token') && me ? await canvas.paginate(`/users/${me.id}/user_generated_tokens`, {}, { max: 100, ttl: 0 }).catch(() => []) : [];
  const conversations = want('inbox') ? await canvas.paginate('/conversations', { scope: 'unread' }, { max: 30, ttl: 0 }).catch(missed('conversations', [])) : [];
  const courses = await canvas.paginate('/courses', { enrollment_state: 'active', include: want('grade_drop') ? ['total_scores'] : undefined }, { max: 60, ttl: want('grade_drop') ? 0 : 600000 }).catch(missed('courses', []));
  const grades = want('grade_drop') ? courses.map((c) => {
    const e = (c.enrollments || []).find((x) => x.type === 'student') || {};
    return { course_id: c.id, name: c.name, score: typeof e.computed_current_score === 'number' ? e.computed_current_score : null };
  }) : [];
  const extra = digest ? {
    missingCount: (await canvas.paginate('/users/self/missing_submissions', { filter: ['submittable'] }, { max: 100, ttl: 0 }).catch(() => [])).length,
    unreadCount: Number((await canvas.get('/conversations/unread_count', null, { ttl: 0 }).catch(() => null))?.unread_count) || 0,
  } : {};
  return { stream, planner, upcoming, conversations, grades, tokens, me: me?.id ?? null, courseNames: Object.fromEntries(courses.map((c) => [String(c.id), c.name])), failed, ...extra };
}

/** Sent when Canvas refused the token twice in a row: without it, no alerts looks like no news. */
const TOKEN_REFUSED = { type: 'token', title: 'Canvas no longer accepts your token', message: 'So your alerts have stopped, and your AI can\'t reach Canvas. Make a new token in Canvas (Account → Settings → New Access Token) and put it in your .env, or use Auto update in the setup app.' };

/** Sent instead of a digest that would be wrong. */
const NO_DIGEST = { type: 'digest', title: 'No Canvas summary this time', message: "Your Canvas couldn't be read for the last hour, so this summary would be wrong. Check Canvas yourself for what's due today." };
const DIGEST_PATIENCE_MIN = 60;

/** Start checking every few minutes. Returns null when no alert channel is set up. */
export function startAlerts({ canvas, log, baseUrl, env = process.env, stateFile = path.resolve('alerts-state.json'), fetchImpl = fetch }) {
  const settings = alertSettings(env);
  if (!alertsEnabled(settings)) {
    log('phone alerts off (set an alert channel such as CANVAS_ALERTS_NTFY_TOPIC in .env to turn them on)');
    return null;
  }
  const store = stateStore(canvas, stateFile);
  for (const p of settings.problems) log(`phone alerts: ${p}`);
  let unsent = []; // alerts no channel took, tried again at the next check
  let failing = []; // channels that refused the last alert, as "Discord: HTTP 404"
  let failingSaid = ''; // said once a day
  const send = async (list) => {
    let sent = 0;
    for (const a of list) {
      try {
        failing = await deliver(a, settings, fetchImpl);
        sent++;
        const said = failing.length ? `${new Date().toDateString()} ${failing.join('; ')}` : failingSaid;
        if (said !== failingSaid) log(`phone alerts don't arrive on ${failing.join('; ')}. Check that setting.`);
        failingSaid = said;
      } catch (e) { failing = e.failed || failing; log(`${e.message}; trying again at the next check`); unsent.push(a); }
    }
    return sent;
  };
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const state = await store.load();
      const withDigest = digestDue(now, settings, state);
      const data = await gatherAlertData(canvas, settings, now, { digest: withDigest });
      const collected = collectAlerts({ ...data, state, now, settings, baseUrl });
      if (data.failed.has('token')) {
        collected.state.token_refused = (state.token_refused || 0) + 1;
        if (collected.state.token_refused === 2) {
          log('Canvas no longer accepts the token, so there are no phone alerts until it is replaced');
          collected.alerts.push({ ...TOKEN_REFUSED, url: `${baseUrl}/profile/settings` });
        }
      } else if (!data.failed.has('courses')) delete collected.state.token_refused;
      const again = unsent;
      unsent = [];
      const planned = planDelivery({ alerts: [...again, ...collected.alerts], state: collected.state, settings, now });
      const next = planned.state;
      const out = [...planned.send];
      const clock = localClock(now, settings.tz);
      const unreadable = data.failed.has('planner');
      if (withDigest && (!unreadable || clock.minutes >= minutesOf(settings.digest) + DIGEST_PATIENCE_MIN)) {
        out.push(unreadable ? NO_DIGEST : buildDigest({ ...data, also: next.for_digest, now, settings, baseUrl }));
        next.digest_sent_on = clock.date;
        if (!unreadable) next.for_digest = [];
      }
      const sent = await send(out);
      // Saved with the rest, so a restart doesn't lose them. A deadline is worded again next time instead, with the time left then.
      for (const a of unsent) for (const key of a.due_keys || []) delete next.due_alerted[key];
      next.queued = [...(next.queued || []), ...unsent.filter((a) => !a.due_keys)].slice(-50);
      unsent = [];
      await store.save(next);
      if (sent) log(`sent ${sent} phone alert${sent === 1 ? '' : 's'}`);
    } catch (e) {
      log(`alert check failed: ${e.message}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 30000);
  const timer = setInterval(tick, settings.intervalMinutes * 60000);
  log(`phone alerts on: ${[...settings.types].join(', ')} every ${settings.intervalMinutes} min via ${channelsOf(settings).join(', ')}${settings.digest ? `, digest at ${settings.digest}` : ''}${settings.quiet ? `, quiet ${settings.quiet.start}-${settings.quiet.end}` : ''}`);
  return {
    tick,
    stop: () => { clearTimeout(first); clearInterval(timer); },
    settings,
    failing: () => failing,
    /** Send an alert straight away (sign-ins and lockouts), if that alert type is turned on. */
    notify: (alert) => (settings.types.has(alert.type) ? send([alert]) : Promise.resolve(0)),
  };
}

/** `canvas-lms-mcp-remote test-alert`: send one test alert using the settings in .env. */
export async function sendTestAlert(env = process.env, fetchImpl = fetch) {
  const settings = alertSettings(env);
  if (!alertsEnabled(settings)) throw new Error('No alert channel is set. Add one to your .env, for example CANVAS_ALERTS_NTFY_TOPIC or CANVAS_ALERTS_DISCORD_WEBHOOK.');
  const failed = await deliver({ type: 'test', title: 'Canvas alerts are working', message: `You will get alerts here for: ${[...settings.types].join(', ')}.` }, settings, fetchImpl);
  return { channels: channelsOf(settings), failed, problems: settings.problems };
}
