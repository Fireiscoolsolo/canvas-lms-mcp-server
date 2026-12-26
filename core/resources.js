// Canvas items people can attach to a chat from their AI app's attach menu: course syllabi, upcoming assignments, and
// pages, files and announcements from the last weeks. Resources add no tools. Text other people wrote is fenced, like tool output.
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { addDays } from './format.js';

/**
 * deps: canvas (the Canvas client), html2text, fence, dueWork, friendly, announcements, showFile (read_course_file), and ready() which is false while the token or address
 * is missing, so listing returns nothing instead of an error.
 */
export function registerResources(server, { canvas, html2text, fence, ready, setupProblem, dueWork, friendly, announcements, today, showFile }) {
  const activeCourses = () => canvas.paginate('/courses', { enrollment_state: 'active' }, { max: 60, ttl: 60000 });

  /** Resource IDs land in a request path, so anything that isn't an ID is refused here as it is for tools. */
  const need = (...ids) => {
    const problem = setupProblem() || (ids.every((id) => /^[\w~:.-]+$/.test(id) && !/^\.+$/.test(id)) ? null : 'That isn\'t a Canvas ID.');
    if (problem) throw new Error(problem);
  };
  const DAYS = 30;
  /** The last few things changed in every course. A course that hides its Files or Pages tab just has none here. */
  const recent = (what, keep, item) => async () => {
    if (!ready()) return { resources: [] };
    const courses = await activeCourses().catch(() => []);
    const rows = await Promise.all(courses.map((c) => canvas.get(`/courses/${c.id}/${what}`, { sort: 'updated_at', order: 'desc', per_page: 8 }, { ttl: 300000 })
      .then((list) => list.filter((x) => Date.now() - Date.parse(x.updated_at) < DAYS * 86400000 && keep(x)).map((x) => ({ ...item(x, c), mimeType: 'text/plain', at: x.updated_at })), () => [])));
    return { resources: rows.flat().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map(({ at, ...r }) => ({ ...r, description: `Changed ${friendly(at)}` })) };
  };
  const complete = {
    course_id: async (v) => (ready() ? (await activeCourses().catch(() => [])).map((c) => String(c.id)).filter((id) => id.startsWith(v)) : []),
  };

  server.registerResource(
    'syllabus',
    new ResourceTemplate('canvas://courses/{course_id}/syllabus', {
      list: async () => {
        if (!ready()) return { resources: [] };
        const courses = await activeCourses().catch(() => []);
        return {
          resources: courses.map((c) => ({ uri: `canvas://courses/${c.id}/syllabus`, name: `Syllabus: ${c.name}`, mimeType: 'text/plain' })),
        };
      },
      complete,
    }),
    { title: 'Course syllabus', description: 'The syllabus page of one of your courses, as text.', mimeType: 'text/plain' },
    async (uri, { course_id: id }) => {
      need(id);
      const c = await canvas.get(`/courses/${id}`, { include: ['syllabus_body'] });
      const body = c.syllabus_body
        ? fence(html2text(c.syllabus_body), `syllabus: ${c.name}`)
        : 'This course has no syllabus page. The syllabus may be an uploaded file; ask the assistant to look in the course files.';
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: `Syllabus for ${c.name}\n\n${body}` }] };
    },
  );

  server.registerResource(
    'page',
    new ResourceTemplate('canvas://courses/{course_id}/pages/{page_url}', {
      list: recent('pages', (p) => !p.locked_for_user, (p, c) => ({ uri: `canvas://courses/${c.id}/pages/${encodeURIComponent(p.url)}`, name: `${c.name}: ${p.title}` })),
      complete,
    }),
    { title: 'Course page', description: `A page of a course, as text. Lists what changed in the last ${DAYS} days.`, mimeType: 'text/plain' },
    async (uri, { course_id: id, page_url: raw }) => {
      const url = decodeURIComponent(raw); // a page's title in any language, but never a way to another address
      need(id, /[\\/?#]|^\.+$/.test(url) ? '..' : 'page');
      const p = await canvas.get(`/courses/${id}/pages/${encodeURIComponent(url)}`);
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: `Page: ${p.title}\n\n${p.body ? fence(html2text(p.body), `page: ${p.title}`) : p.lock_explanation ? html2text(p.lock_explanation) : 'This page is empty.'}` }] };
    },
  );

  server.registerResource(
    'file',
    new ResourceTemplate('canvas://courses/{course_id}/files/{file_id}', {
      list: recent('files', (f) => !f.locked_for_user && !/^(video|audio)\/|zip$/.test(f['content-type']), (f, c) => ({ uri: `canvas://courses/${c.id}/files/${f.id}`, name: `${c.name}: ${f.display_name}` })),
      complete,
    }),
    { title: 'Course file', description: `The text of a course file (PDF, Word, slides), or its pages as pictures. Lists what changed in the last ${DAYS} days.`, mimeType: 'text/plain' },
    async (uri, { course_id: id, file_id: file }) => {
      need(id, file);
      const { content, isError } = await showFile({ file_id: file });
      if (isError) throw new Error(content[0].text);
      return { contents: content.map((c) => (c.type === 'image' ? { uri: uri.href, mimeType: c.mimeType, blob: c.data } : { uri: uri.href, mimeType: 'text/plain', text: c.text })) };
    },
  );

  server.registerResource(
    'announcement',
    new ResourceTemplate('canvas://courses/{course_id}/announcements/{topic_id}', {
      list: async () => {
        if (!ready()) return { resources: [] };
        const courses = await activeCourses().catch(() => []);
        const { rows } = await announcements(courses, { from: addDays(today(), -14), to: today(), max: 20, ttl: 60000 }).catch(() => ({ rows: [] }));
        return {
          resources: rows.map((t) => {
            const id = String(t.context_code).replace('course_', '');
            return { uri: `canvas://courses/${id}/announcements/${t.id}`, name: `${courses.find((c) => String(c.id) === id)?.name || 'Announcement'}: ${t.title}`, description: `Posted ${friendly(t.posted_at)}`, mimeType: 'text/plain' };
          }),
        };
      },
      complete,
    }),
    { title: 'Announcement', description: 'One announcement. Lists the last 14 days.', mimeType: 'text/plain' },
    async (uri, { course_id: id, topic_id: topic }) => {
      need(id, topic);
      const t = await canvas.get(`/courses/${id}/discussion_topics/${topic}`);
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: `Announcement: ${t.title}\nFrom: ${t.author?.display_name || t.user_name || 'unknown'}\nPosted: ${friendly(t.posted_at)}\n\n${fence(html2text(t.message || ''), `announcement: ${t.title}`)}` }] };
    },
  );

  server.registerResource(
    'assignment',
    new ResourceTemplate('canvas://courses/{course_id}/assignments/{assignment_id}', {
      list: async () => {
        if (!ready()) return { resources: [] };
        const items = await dueWork({ days: 14, all: true, ttl: 60000 }).catch(() => []);
        return {
          resources: items
            .filter((i) => i.type === 'assignment' && i.course_id)
            .map((i) => ({
              uri: `canvas://courses/${i.course_id}/assignments/${i.id}`,
              name: `${i.course ? `${i.course}: ` : ''}${i.title}`,
              description: `Due ${friendly(i.due_at)}`,
              mimeType: 'text/plain',
            })),
        };
      },
      complete,
    }),
    { title: 'Assignment', description: 'One assignment with its instructions, due date, points and your submission status. Lists what is due in the next 14 days.', mimeType: 'text/plain' },
    async (uri, { course_id: courseId, assignment_id: assignmentId }) => {
      need(courseId, assignmentId);
      const a = await canvas.get(`/courses/${courseId}/assignments/${assignmentId}`, { include: ['submission'] });
      const s = a.submission || {};
      const status = s.excused ? 'excused' : s.workflow_state === 'graded' && s.score == null && !s.grade ? "graded, but your teacher hasn't released the grade yet" : s.workflow_state === 'graded' ? `graded: ${s.score ?? ''}${a.points_possible ? `/${a.points_possible}` : ''}`
        : s.submitted_at ? 'submitted, not graded yet' : s.missing ? 'missing' : 'not submitted';
      const lines = [
        `Assignment: ${a.name}`,
        `Due: ${friendly(a.due_at) || 'no due date'}`,
        `Points: ${a.points_possible ?? 'not set'}`,
        `Submit as: ${(a.submission_types || []).join(', ') || 'not set'}`,
        `Your status: ${status}`,
        `Link: ${a.html_url}`,
        '',
        a.description ? fence(html2text(a.description), `assignment: ${a.name}`) : 'No instructions were written for this assignment.',
      ];
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: lines.join('\n') }] };
    },
  );
}
