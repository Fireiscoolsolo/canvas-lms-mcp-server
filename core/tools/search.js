// Search. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';

export default function register(ctx) {
  const { tool, canvas, ok, fence, fenceProse, html2text, COURSE, LIMIT, BASE, parts, omitEmpty } = ctx;

  const M = 'search';

  /** Every word of a question looked for on its own, so "late homework policy" finds "Homework that is late". */
  async function keywordSearch(a) {
    const phrase = a.query.trim().toLowerCase();
    const words = [...new Set(phrase.match(/[\p{L}\p{N}]+/gu) || [phrase])];
    const enough = Math.ceil(words.length * 0.6);
    const part = parts();
    const hits = [];
    const look = (type, id, title, body, url) => {
      const low = `${title}\n${body}`.toLowerCase();
      const found = words.filter((w) => low.includes(w));
      if (found.length < enough) return;
      const whole = low.includes(phrase);
      const at = body.toLowerCase().indexOf(whole ? phrase : found[0]);
      hits.push({ score: found.length + (whole ? 1 : 0), type, id, title, html_url: url, words_found: words.length > 1 ? `${found.length} of ${words.length}` : undefined, excerpt: at >= 0 ? fence(body.slice(Math.max(0, at - 120), at + 240), `${type}: ${title}`) : undefined });
    };
    const at = `/courses/${a.course_id}`;
    for (const x of await part.read('assignments', () => canvas.paginate(`${at}/assignments`, null, { max: 150 }), [])) look('assignment', x.id, x.name, html2text(x.description || ''), x.html_url);
    for (const x of await part.read('discussions', () => canvas.paginate(`${at}/discussion_topics`, null, { max: 100 }), [])) look('discussion', x.id, x.title, html2text(x.message || ''), x.html_url);
    for (const x of await part.read('announcements', () => canvas.paginate(`${at}/discussion_topics`, { only_announcements: true }, { max: 60 }), [])) look('announcement', x.id, x.title, html2text(x.message || ''), x.html_url);
    const pages = await part.read('pages', () => canvas.paginate(`${at}/pages`, { include: ['body'] }, { max: 60 }), []);
    // An older Canvas leaves the text out of the list, so those pages are opened, five at a time.
    for (let i = 0; i < pages.length; i += 5) {
      await Promise.all(pages.slice(i, i + 5).map(async (p) => {
        const full = p.body === undefined && !p.locked_for_user ? await part.read('some pages', () => canvas.get(`${at}/pages/${encodeURIComponent(p.url)}`)) : p;
        look('page', p.page_id, p.title, html2text(full?.body || ''), p.html_url);
      }));
    }
    const course = await part.read('the syllabus', () => canvas.get(at, { include: ['syllabus_body'] }));
    if (course?.syllabus_body) look('syllabus', course.id, 'Syllabus', html2text(course.syllabus_body), `${BASE}${at}/assignments/syllabus`);
    for (const m of await part.read('modules', () => canvas.paginate(`${at}/modules`, { include: ['items'] }, { max: 60 }), [])) {
      look('module', m.id, m.name, (m.items || []).map((x) => x.title).join('; '));
    }
    for (const f of await part.read('files', () => canvas.paginate(`${at}/files`, { search_term: a.query }, { max: 40 }), [])) hits.push({ score: words.length, type: 'file', id: f.id, title: f.display_name, html_url: f.url });
    hits.sort((x, y) => y.score - x.score);
    return omitEmpty({ query: a.query, hit_count: hits.length, could_not_check: part.list(), hits: hits.slice(0, a.limit || 40).map(({ score, ...h }) => h) });
  }

  tool({
    name: 'smart_search', group: M,
    description: "Canvas's meaning-based (embedding) search over course content. This is a BETA Canvas feature with limited availability. Falls back to a plain keyword search when unavailable.",
    schema: { course_id: COURSE, query: z.string(), filter: z.array(z.enum(['pages', 'assignments', 'announcements', 'discussion_topics'])).optional() },
    handler: async (a) => {
      try {
        const r = await canvas.get(`/courses/${a.course_id}/smartsearch`, { q: a.query, filter: a.filter, include: ['status', 'modules'] });
        return ok(fenceProse(r, 'smart search result'));
      } catch (e) {
        if (e.status === 404 || e.status === 403) return ok(await keywordSearch(a), 'Smart Search isn\'t turned on at this school, so this is a keyword search.');
        throw e;
      }
    },
  });

  tool({
    name: 'search_course_content', group: M,
    description: 'Keyword search across a course: pages, assignments, announcements, discussions, the syllabus and module titles, plus file names. Works everywhere, unlike smart_search.',
    schema: { course_id: COURSE, query: z.string(), limit: LIMIT },
    handler: async (a) => ok(await keywordSearch(a)),
  });

  tool({
    name: 'grep_all_courses', group: M,
    description: 'Search the names of assignments, discussions, announcements and files in every active course at once. It does not look inside them; use search_course_content for that.',
    schema: { query: z.string(), limit: LIMIT },
    handler: async (a, { progress }) => {
      const active = await canvas.paginate('/courses', { enrollment_state: 'active' }, { max: 40 });
      const courses = active.slice(0, 20);
      const part = parts();
      let started = 0;
      const all = (await Promise.all(courses.map(async (c) => {
        const hits = [];
        progress(started++, courses.length, `Searching ${c.name}`);
        const find = async (what, where, params, max) => part.read(`${what} in ${c.name}`, () => canvas.paginate(`/courses/${c.id}/${where}`, { ...params, search_term: a.query }, { max }), []);
        const add = (type, x, title) => hits.push(omitEmpty({ course: c.name, course_id: c.id, type, title, id: x.id, due_at: x.due_at, html_url: x.html_url }));
        for (const x of await find('assignments', 'assignments', {}, 30)) add('assignment', x, x.name);
        for (const x of await find('discussions', 'discussion_topics', {}, 20)) add('discussion', x, x.title);
        for (const x of await find('announcements', 'discussion_topics', { only_announcements: true }, 20)) add('announcement', x, x.title);
        for (const x of await find('files', 'files', {}, 20)) add('file', x, x.display_name);
        return hits;
      }))).flat();
      return ok(omitEmpty({ query: a.query, searched_courses: courses.length, courses_not_searched: active.slice(20).map((c) => c.name), could_not_check: part.list(), hit_count: all.length, hits: all.slice(0, a.limit || 60) }));
    },
  });
}
