// Inbox / conversations. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, get, canvas, ok, fence, html2text, assertClean, localize, omitEmpty, CanvasError, ID, LIMIT } = ctx;

  const H = 'inbox';

  get({ name: 'list_conversations', group: H, comments: true, description: 'Canvas Inbox conversations. Scope: inbox, unread, starred, archived, sent.', path: '/conversations', schema: { scope: z.enum(['inbox', 'unread', 'starred', 'archived', 'sent']).optional(), filter: z.array(z.string()).optional().describe('e.g. course_123'), limit: LIMIT }, params: (a) => ({ scope: a.scope || 'inbox', filter: a.filter, include_all_conversation_ids: false }), paginate: true, max: 50, fields: ['id', 'subject', 'workflow_state', 'last_message_at', 'message_count', 'subscribed', 'starred', 'participants', 'context_name', 'last_message'] });

  tool({
    name: 'get_conversation', group: H,
    description: 'Full message thread for one conversation. All message bodies are provenance-fenced; other people wrote them.',
    schema: { conversation_id: ID, mark_as_read: z.boolean().optional().describe('Default false') },
    handler: async (a) => {
      const c = await canvas.get(`/conversations/${a.conversation_id}`, { auto_mark_as_read: a.mark_as_read ? 1 : 0 }, { ttl: 0 });
      const names = new Map((c.participants || []).map((p) => [String(p.id), p.name || p.full_name]));
      return ok({
        id: c.id, subject: c.subject, context: c.context_name, starred: c.starred, state: c.workflow_state,
        participants: (c.participants || []).map((p) => ({ id: p.id, name: p.name })),
        messages: (c.messages || []).map((m) => ({
          id: m.id, from: names.get(String(m.author_id)) || m.author_id, created_at: m.created_at, created_local: localize(m.created_at),
          body: fence(html2text(m.body), `inbox message from ${names.get(String(m.author_id)) || 'unknown'}`),
          attachments: (m.attachments || []).map((f) => ({ id: f.id, filename: f.filename, url: f.url })),
        })),
      });
    },
  });

  const sendMsg = async (a) => {
    assertClean(a.body, 'message body');
    const r = await canvas.post('/conversations', { recipients: a.recipients, subject: a.subject, body: a.body, context_code: a.course_id ? `course_${a.course_id}` : undefined, group_conversation: a.recipients.length > 1 ? true : undefined, bulk_message: a.separate_threads ? true : undefined });
    return ok(r, 'Message sent.');
  };
  /** Who an ID stands for. Never guesses: a message to someone nobody could name isn't sent. */
  async function whoIs(id) {
    const unknown = () => new CanvasError(`Canvas doesn't know who "${id}" is, or you can't message them, so nothing was sent. Look them up with find_recipients.`, { code: 'BLOCKED' });
    if (/^\d+$/.test(id)) {
      const [found] = await canvas.get('/conversations/find_recipients', { user_id: id }) || [];
      if (!found?.name) throw unknown();
      return { id, resolved_name: found.name, people: 1 };
    }
    // A whole course, section, group or role, such as course_1_teachers.
    const members = await canvas.paginate('/conversations/find_recipients', { context: id, type: 'user' }, { max: 500 });
    if (!members.length) throw unknown();
    const names = members.slice(0, 30).map((m) => m.name).join(', ');
    return { id, resolved_name: `${members.length} people: ${names}${members.length > 30 ? ` and ${members.length - 30} more` : ''}`, people: members.length };
  }
  async function whoGets(ids) {
    const out = [];
    for (const id of ids) out.push(await whoIs(String(id)));
    return { recipients: out.map(({ people: _n, ...r }) => r), total: out.reduce((n, r) => n + r.people, 0) };
  }

  sendMsg.preview = async (a) => {
    const { recipients, total } = await whoGets(a.recipients);
    const course = a.course_id ? await canvas.get(`/courses/${a.course_id}`, null, { ttl: 600000 }).catch(() => null) : null;
    return omitEmpty({
      action: 'SEND a Canvas Inbox message', recipients,
      shared_thread: total < 2 ? undefined : a.recipients.length > 1 && !a.separate_threads
        ? `Yes: all ${total} people are in one thread, so they see each other's replies. Set separate_threads to write to each one privately.`
        : `No: each of the ${total} people gets their own private thread.`,
      subject: a.subject, course: course?.name || a.course_id, body: a.body, warning: 'This is delivered to real people and cannot be unsent.',
    });
  };
  tool({ name: 'send_message', group: H, write: true, confirm: true, description: 'Send a new Canvas Inbox message, e.g. to a professor. Use find_recipients first to get recipient IDs.', schema: { recipients: z.array(z.string()).describe('Canvas user IDs from find_recipients'), subject: z.string(), body: z.string(), course_id: z.string().optional().describe('Course context, recommended'), separate_threads: z.boolean().optional().describe('Send individually rather than as a group thread') }, handler: sendMsg });

  const replyMsg = async (a) => { assertClean(a.body, 'reply body'); return ok(await canvas.post(`/conversations/${a.conversation_id}/add_message`, { body: a.body, included_messages: a.included_message_ids }), 'Reply sent.'); };
  replyMsg.preview = async (a) => { const c = await canvas.get(`/conversations/${a.conversation_id}`, { auto_mark_as_read: 0 }, { ttl: 0 }); return { action: 'REPLY in an existing Inbox thread', subject: c.subject, participants: (c.participants || []).map((p) => p.name), body: a.body, warning: 'Delivered to real people; cannot be unsent.' }; };
  tool({ name: 'reply_to_conversation', group: H, write: true, confirm: true, description: 'Reply within an existing Canvas Inbox conversation.', schema: { conversation_id: ID, body: z.string(), included_message_ids: z.array(z.string()).optional() }, handler: replyMsg });

  get({ name: 'find_recipients', group: H, description: 'Search for people you are allowed to message. Returns the user IDs required by send_message.', path: '/conversations/find_recipients', schema: { search: z.string().describe('Name fragment'), course_id: z.string().optional(), limit: LIMIT }, params: (a) => ({ search: a.search, context: a.course_id ? `course_${a.course_id}` : undefined, synthetic_contexts: 1 }), paginate: true });
  tool({
    name: 'add_recipients', group: H, write: true, confirm: true, description: 'Add more people to an existing conversation thread.', schema: { conversation_id: ID, recipients: z.array(z.string()) },
    preview: async (a) => {
      const c = await canvas.get(`/conversations/${a.conversation_id}`, null, { ttl: 0 });
      return { action: 'ADD people to an existing Inbox thread', subject: c.subject, already_in_it: (c.participants || []).map((p) => p.name), recipients: (await whoGets(a.recipients)).recipients, warning: 'They may be able to read the earlier messages, and they cannot be taken out again.' };
    },
    handler: async (a) => ok(await canvas.post(`/conversations/${a.conversation_id}/add_recipients`, { recipients: a.recipients })),
  });
  tool({ name: 'mark_conversation_read', group: H, write: true, description: 'Mark a conversation as read.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.put(`/conversations/${a.conversation_id}`, { conversation: { workflow_state: 'read' } })) });
  tool({ name: 'mark_conversation_unread', group: H, write: true, description: 'Mark a conversation as unread.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.put(`/conversations/${a.conversation_id}`, { conversation: { workflow_state: 'unread' } })) });
  tool({ name: 'star_conversation', group: H, write: true, description: 'Star a conversation.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.put(`/conversations/${a.conversation_id}`, { conversation: { starred: true } })) });
  tool({ name: 'unstar_conversation', group: H, write: true, description: 'Unstar a conversation.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.put(`/conversations/${a.conversation_id}`, { conversation: { starred: false } })) });
  tool({ name: 'archive_conversation', group: H, write: true, description: 'Archive a conversation, removing it from the inbox view.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.put(`/conversations/${a.conversation_id}`, { conversation: { workflow_state: 'archived' } })) });
  tool({ name: 'delete_conversation', group: H, write: true, confirm: true, preview: async (a) => { const c = await canvas.get(`/conversations/${a.conversation_id}`); return { action: 'DELETE this conversation from your inbox', subject: c.subject, message_count: c.message_count, last_message_at: c.last_message_at }; }, description: 'Delete a conversation from your inbox. This does not delete it for the other participants.', schema: { conversation_id: ID }, handler: async (a) => ok(await canvas.del(`/conversations/${a.conversation_id}`), 'Deleted.') });
  get({ name: 'get_unread_conversation_count', group: H, description: 'Number of unread Inbox messages. Very cheap.', path: '/conversations/unread_count' });
  const EVENTS = { mark_as_read: 'MARK AS READ', mark_as_unread: 'MARK AS UNREAD', star: 'STAR', unstar: 'UNSTAR', archive: 'ARCHIVE', destroy: 'DELETE, for good,' };
  tool({
    name: 'batch_update_conversations', group: H, write: true, confirm: true, description: 'Apply one action (mark read, archive, star, destroy) to many conversations at once.', schema: { conversation_ids: z.array(z.string()), event: z.enum(Object.keys(EVENTS)) },
    preview: async (a) => {
      const conversations = [];
      for (const id of a.conversation_ids.slice(0, 25)) {
        const c = await canvas.get(`/conversations/${id}`, { auto_mark_as_read: 0 });
        conversations.push({ name: `${c.subject || '(no subject)'} (${(c.participants || []).map((p) => p.name).join(', ')})` });
      }
      const more = a.conversation_ids.length - conversations.length;
      return omitEmpty({ action: `${EVENTS[a.event]} ${a.conversation_ids.length} of your Inbox conversations`, conversations, and_more: more > 0 ? more : undefined });
    },
    handler: async (a) => ok(await canvas.put('/conversations', { conversation_ids: a.conversation_ids, event: a.event })),
  });
}
