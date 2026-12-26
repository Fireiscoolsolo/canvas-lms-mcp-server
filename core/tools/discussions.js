// Discussions and announcements. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, get, canvas, ok, pick, omitEmpty, fence, html2text, assertClean, localize, dayKey, addDays, announcements, ID, COURSE, LIMIT, TOPIC_FIELDS, friendly, activeCourses, me, textToHtml, CanvasError } = ctx;

  const G = 'discussions';

  get({ name: 'list_topics', group: G, description: 'Discussion topics in a course, with unread counts and whether an initial post is required before you can see replies.', path: (a) => `/courses/${a.course_id}/discussion_topics`, schema: { course_id: COURSE, only_announcements: z.boolean().optional(), search_term: z.string().optional(), limit: LIMIT }, params: (a) => ({ only_announcements: a.only_announcements, search_term: a.search_term, order_by: 'recent_activity' }), map: (t) => ({ ...t, due_at: t.assignment?.due_at, points_possible: t.assignment?.points_possible }), paginate: true, fields: TOPIC_FIELDS });
  get({ name: 'get_topic', group: G, description: 'One discussion topic with its prompt. Body is provenance-fenced.', path: (a) => `/courses/${a.course_id}/discussion_topics/${a.topic_id}`, schema: { course_id: COURSE, topic_id: ID }, fenceFields: ['message'] });

  /**
   * Where a topic's posts are. In a group discussion the course's topic is only a cover: each group has its own copy, and
   * a post on the cover reaches nobody's group.
   */
  async function whereItLives(a) {
    const topic = await canvas.get(`/courses/${a.course_id}/discussion_topics/${a.topic_id}`);
    const children = topic.group_topic_children || [];
    if (!children.length) return { topic, path: `/courses/${a.course_id}/discussion_topics/${a.topic_id}`, seen_by: 'everyone in the course' };
    const mine = await canvas.paginate('/users/self/groups', null, { max: 200, ttl: 300000 });
    const child = children.find((c) => mine.some((g) => String(g.id) === String(c.group_id)));
    if (!child) throw new CanvasError(`"${topic.title}" is split into groups, and you aren't in one of them yet. Ask your teacher, or look at list_group_categories for one you can join.`, { code: 'BLOCKED' });
    return { topic, path: `/groups/${child.group_id}/discussion_topics/${child.id}`, seen_by: `your group, ${mine.find((g) => String(g.id) === String(child.group_id)).name}` };
  }

  /** Every post in a thread as a flat list, oldest first as Canvas has them, with parent_id on replies. */
  async function readThread(path) {
    const posts = new Map();
    const add = (list = [], parent) => {
      for (const { replies, recent_replies: recent, ...e } of list) {
        posts.set(String(e.id), { ...e, parent_id: e.parent_id ?? parent });
        add(replies || recent, e.id);
      }
    };
    try {
      // The view is a stored copy that lags behind; new_entries has what was posted since.
      const { data: v } = await canvas.raw('GET', `${path}/view`, { params: { include_new_entries: 1 }, retries: 1 });
      add(v.view);
      add(v.new_entries);
      return { posts, unread: v.unread_entries, names: new Map((v.participants || []).map((p) => [String(p.id), p.display_name || p.short_name])) };
    } catch (e) {
      if (e.status !== 503) throw e; // 503: Canvas is still building that copy
      add(await canvas.paginate(`${path}/entries`, null, { max: 200, ttl: 0 }));
      return { posts, names: new Map(), note: 'Canvas was still preparing this thread, so only the latest replies to each post are here. Ask again in a minute for all of them.' };
    }
  }

  tool({
    name: 'get_full_topic_view', group: G,
    description: 'Fetch an ENTIRE discussion thread (all entries and nested replies) in a single request instead of paginating. Much cheaper on rate limits. All participant text is provenance-fenced because classmates wrote it.',
    schema: { course_id: COURSE, topic_id: ID, max_entries: z.number().int().positive().optional() },
    handler: async (a) => {
      const { topic, path, seen_by } = await whereItLives(a);
      const { posts, names, unread, note } = await readThread(path);
      const mine = String((await me()).id);
      const all = [...posts.values()];
      const name = (e) => names.get(String(e.user_id)) || e.user_name || e.user_id;
      const newest = [...all].sort((x, y) => new Date(y.created_at) - new Date(x.created_at)).slice(0, a.max_entries || 150);
      const kept = new Map(newest.map((e) => [String(e.id), omitEmpty({
        id: e.id, author: name(e), yours: String(e.user_id) === mine || undefined, created_at: e.created_at, created_local: localize(e.created_at),
        deleted: e.deleted || undefined, rating_sum: e.rating_sum || undefined,
        message: e.deleted ? '[deleted]' : fence(html2text(e.message), `discussion post by ${name(e) || 'participant'}`),
      })]));
      const entries = [];
      for (const e of all) {
        const node = kept.get(String(e.id));
        if (!node) continue;
        const parent = kept.get(String(e.parent_id));
        if (parent) (parent.replies ||= []).push(node);
        else entries.push(posts.has(String(e.parent_id)) ? { ...node, reply_to: `${name(posts.get(String(e.parent_id)))} (post ${e.parent_id}, not shown)` } : node);
      }
      const own = all.filter((e) => String(e.user_id) === mine && !e.deleted);
      const hidden = all.length - kept.size;
      return ok({
        ...omitEmpty({ topic_id: a.topic_id, title: topic.title, due: friendly(topic.assignment?.due_at), who_sees_it: seen_by, participant_count: names.size || undefined }),
        your_posts: own.filter((e) => !e.parent_id).length, your_replies: own.filter((e) => e.parent_id).length,
        entries_returned: kept.size, not_shown: hidden || undefined, unread_entry_ids: unread?.length ? unread : undefined, entries,
      }, [note, hidden ? `Showing the newest ${kept.size} of ${all.length} posts. Set max_entries higher for the rest.` : null].filter(Boolean).join(' ') || null);
    },
  });

  get({ name: 'list_entries', group: G, description: 'Top-level entries in a discussion topic (paginated form).', path: (a) => `/courses/${a.course_id}/discussion_topics/${a.topic_id}/entries`, schema: { course_id: COURSE, topic_id: ID, limit: LIMIT }, paginate: true, max: 100, fenceFields: ['message'] });
  get({ name: 'list_entry_replies', group: G, description: 'Replies nested under one discussion entry.', path: (a) => `/courses/${a.course_id}/discussion_topics/${a.topic_id}/entries/${a.entry_id}/replies`, schema: { course_id: COURSE, topic_id: ID, entry_id: ID, limit: LIMIT }, paginate: true, fenceFields: ['message'] });

  /** One post in a thread as the approval should show it: who wrote it and how it begins. */
  const quoted = async (path, id) => {
    const [e] = await canvas.get(`${path}/entry_list`, { ids: [id] }, { ttl: 0 }).catch(() => []) || [];
    if (!e) return { text: `post ${id} (Canvas didn't show it)` };
    const text = html2text(e.message);
    return { author: e.user_name || e.user?.display_name, text: text.length > 300 ? `${text.slice(0, 300)}…` : text, updated_at: e.updated_at };
  };

  const postEntry = async (a) => { assertClean(a.message, 'discussion post'); const { path } = await whereItLives(a); const r = await canvas.post(`${path}/entries`, { message: textToHtml(a.message) }); return ok(pick(r, ['id', 'created_at', 'message']), 'Posted.'); };
  postEntry.preview = async (a) => { const { topic, seen_by } = await whereItLives(a); return { action: 'POST in a class discussion', course_id: a.course_id, topic: topic.title, visible_to: seen_by, locked: topic.locked || undefined, message: a.message }; };
  tool({ name: 'post_entry', group: G, write: true, confirm: true, description: 'Post a new top-level entry to a course discussion. Visible to the whole class.', schema: { course_id: COURSE, topic_id: ID, message: z.string() }, handler: postEntry });

  const replyEntry = async (a) => { assertClean(a.message, 'discussion reply'); const { path } = await whereItLives(a); const r = await canvas.post(`${path}/entries/${a.entry_id}/replies`, { message: textToHtml(a.message) }); return ok(pick(r, ['id', 'created_at', 'message']), 'Replied.'); };
  replyEntry.preview = async (a) => { const { topic, path, seen_by } = await whereItLives(a); const { author, text } = await quoted(path, a.entry_id); return { action: 'REPLY in a class discussion', topic: topic.title, replying_to: author, their_post: text, visible_to: seen_by, message: a.message }; };
  tool({ name: 'reply_to_entry', group: G, write: true, confirm: true, description: 'Reply to a specific discussion entry. Visible to the whole class.', schema: { course_id: COURSE, topic_id: ID, entry_id: ID, message: z.string() }, handler: replyEntry });

  tool({
    name: 'edit_my_entry', group: G, write: true, confirm: true, description: 'Edit one of your own discussion entries, if the course allows editing.', schema: { course_id: COURSE, topic_id: ID, entry_id: ID, message: z.string() },
    preview: async (a) => { const { topic, path, seen_by } = await whereItLives(a); const { text, updated_at } = await quoted(path, a.entry_id); return { action: 'REPLACE the text of your discussion post', topic: topic.title, post_now: text, updated_at, visible_to: seen_by, new_text: a.message }; },
    handler: async (a) => { assertClean(a.message, 'edited post'); const { path } = await whereItLives(a); return ok(await canvas.put(`${path}/entries/${a.entry_id}`, { message: textToHtml(a.message) }), 'Edited.'); },
  });
  tool({
    name: 'delete_my_entry', group: G, write: true, confirm: true, description: 'Delete one of your own discussion entries.', schema: { course_id: COURSE, topic_id: ID, entry_id: ID },
    preview: async (a) => { const { topic, path } = await whereItLives(a); const { text, updated_at } = await quoted(path, a.entry_id); return { action: 'DELETE your discussion post', topic: topic.title, post: text, entry_id: a.entry_id, updated_at }; },
    handler: async (a) => { const { path } = await whereItLives(a); return ok(await canvas.del(`${path}/entries/${a.entry_id}`), 'Deleted.'); },
  });
  tool({ name: 'rate_entry', group: G, write: true, confirm: true, preview: async (a) => ({ action: a.rating ? 'LIKE this discussion entry, which classmates can see' : 'REMOVE your like from this discussion entry', ...a }), description: 'Like/rate a discussion entry, where the instructor enabled rating.', schema: { course_id: COURSE, topic_id: ID, entry_id: ID, rating: z.number().int().min(0).max(1).describe('1 to like, 0 to remove') }, handler: async (a) => ok(await canvas.post(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/entries/${a.entry_id}/rating`, { rating: a.rating })) });
  tool({ name: 'mark_topic_read', group: G, write: true, description: 'Mark a discussion topic as read.', schema: { course_id: COURSE, topic_id: ID }, handler: async (a) => { await canvas.put(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/read`); return ok({ marked_read: true }); } });
  tool({ name: 'mark_all_entries_read', group: G, write: true, description: 'Mark every entry in a discussion topic as read.', schema: { course_id: COURSE, topic_id: ID }, handler: async (a) => { await canvas.put(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/read_all`); return ok({ marked_all_read: true }); } });
  tool({ name: 'mark_entry_read', group: G, write: true, description: 'Mark one discussion entry as read.', schema: { course_id: COURSE, topic_id: ID, entry_id: ID }, handler: async (a) => { await canvas.put(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/entries/${a.entry_id}/read`); return ok({ marked_read: true }); } });
  tool({ name: 'subscribe_topic', group: G, write: true, description: 'Subscribe to a discussion topic to get notified of replies.', schema: { course_id: COURSE, topic_id: ID }, handler: async (a) => { await canvas.put(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/subscribed`); return ok({ subscribed: true }); } });
  tool({ name: 'unsubscribe_topic', group: G, write: true, description: 'Unsubscribe from a discussion topic.', schema: { course_id: COURSE, topic_id: ID }, handler: async (a) => { await canvas.del(`/courses/${a.course_id}/discussion_topics/${a.topic_id}/subscribed`); return ok({ subscribed: false }); } });

  tool({
    name: 'list_announcements', group: G,
    description: 'Announcements across one or many courses in a single call. Announcement bodies are provenance-fenced.',
    schema: { course_ids: z.array(z.string()).optional().describe('Course IDs; omit for all active courses'), start_date: z.string().optional(), end_date: z.string().optional(), unread_only: z.boolean().optional().describe('If true, only announcements you have not read yet.'), limit: LIMIT },
    handler: async (a) => {
      const all = await activeCourses();
      const names = new Map(all.map((c) => [`course_${c.id}`, c.name]));
      const courses = a.course_ids?.length ? a.course_ids.map((id) => ({ id, name: names.get(`course_${id}`) })) : all;
      const today = dayKey(Date.now());
      const { rows, refused } = await announcements(courses, { from: a.start_date || addDays(today, -30), to: a.end_date || today, max: a.limit || 60 });
      return ok(rows.filter((r) => !a.unread_only || r.read_state !== 'read').map((r) => ({
        id: r.id, title: r.title, course: names.get(r.context_code), course_context: r.context_code, author: r.author?.display_name || r.user_name, posted_at: r.posted_at, posted_local: localize(r.posted_at),
        read_state: r.read_state, html_url: r.html_url,
        message: fence(html2text(r.message), `announcement: ${r.title}`),
      })), refused.length ? `Canvas doesn't let you read announcements in: ${refused.join(', ')}.` : null);
    },
  });

  get({ name: 'get_unread_discussion_count', group: G, description: 'Unread discussion counts per topic in a course. Cheap.', path: (a) => `/courses/${a.course_id}/discussion_topics`, schema: { course_id: COURSE }, paginate: true, fields: ['id', 'title', 'unread_count', 'read_state', 'last_reply_at'] });

  // School-wide notices. Canvas resolves "self" to your school's main account; older setups need the
  // account ID from one of your courses instead.
  async function accountNotifications() {
    try {
      return { account: 'self', rows: await canvas.paginate('/accounts/self/account_notifications', null, { max: 50, ttl: 300000 }) };
    } catch (e) {
      const courses = await activeCourses(5).catch(() => []);
      const root = courses.find((c) => c.root_account_id || c.account_id);
      if (!root) throw e;
      const account = root.root_account_id || root.account_id;
      return { account, rows: await canvas.paginate(`/accounts/${account}/account_notifications`, null, { max: 50, ttl: 300000 }) };
    }
  }

  tool({
    name: 'list_global_announcements', group: G,
    description: 'School-wide announcements: the banners your school shows everyone on the Canvas dashboard (closures, outages, deadlines). Read-only. Messages are provenance-fenced.',
    handler: async () => {
      const { account, rows } = await accountNotifications();
      return ok({
        count: rows.length, account_id: account,
        announcements: rows.map((n) => omitEmpty({
          id: n.id, subject: n.subject, kind: n.icon, starts: friendly(n.start_at), ends: friendly(n.end_at),
          message: fence(html2text(n.message), `school announcement: ${n.subject}`),
        })),
        note: rows.length ? undefined : 'No school-wide announcements right now.',
      });
    },
  });

  tool({
    name: 'dismiss_global_announcement', group: G, write: true,
    description: 'Close a school-wide announcement so it stops showing on your Canvas dashboard. Only affects you.',
    schema: {
      notification_id: ID.describe('Announcement ID from list_global_announcements.'),
      account_id: z.string().optional().describe('account_id from list_global_announcements. Default "self".'),
    },
    handler: async (a) => {
      await canvas.del(`/accounts/${a.account_id || 'self'}/account_notifications/${a.notification_id}`);
      return ok({ dismissed: a.notification_id }, 'Dismissed. It will no longer show on your dashboard.');
    },
  });

  tool({
    name: 'mark_announcement_read', group: G, write: true,
    description: 'Mark one course announcement as read, clearing its unread badge.',
    schema: { course_id: COURSE, announcement_id: ID.describe('Announcement ID from list_announcements.') },
    handler: async (a) => { await canvas.put(`/courses/${a.course_id}/discussion_topics/${a.announcement_id}/read`); return ok({ marked_read: a.announcement_id }); },
  });

  tool({
    name: 'mark_all_announcements_read', group: G, write: true,
    description: 'Mark every unread announcement in the last N days as read, across all your courses or the ones you pick. Clears the unread badges in Canvas.',
    schema: {
      course_ids: z.array(z.string()).optional().describe('Course IDs; omit for all active courses.'),
      days: z.number().int().positive().max(365).optional().describe('How far back to look. Default 30.'),
    },
    handler: async (a) => {
      const courses = a.course_ids?.length ? a.course_ids.map((id) => ({ id })) : await activeCourses();
      const today = dayKey(Date.now());
      const { rows, refused } = await announcements(courses, { from: addDays(today, -(a.days || 30)), to: today, max: 300, ttl: 0 });
      const unread = rows.filter((r) => r.read_state !== 'read');
      const marked = []; // named, because nothing here can mark them unread again
      const failed = [];
      for (const r of unread) {
        const course = String(r.context_code || '').replace(/^course_/, '');
        try { await canvas.put(`/courses/${course}/discussion_topics/${r.id}/read`); marked.push(r.title); } catch (e) { failed.push({ title: r.title, error: e.message }); }
      }
      return ok(omitEmpty({ checked: rows.length, marked_read: marked.length, titles: marked, failed, could_not_check: refused }), marked.length ? `Marked ${marked.length} announcement${marked.length === 1 ? '' : 's'} as read.` : 'Nothing unread.');
    },
  });
}
