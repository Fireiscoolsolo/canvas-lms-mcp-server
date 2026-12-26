// Files and content. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';
import { captionText, extractFileText, MAX_FILE_BYTES } from '../file-text.js';

export default function register(ctx) {
  const { readFile, tool, get, canvas, ok, fail, pick, omitEmpty, fence, fenceProse, html2text, place, CanvasError, ID, COURSE, GROUP, LIMIT, TOKEN, DOWNLOAD_DIR, uploadFile, filePreview, FILE_FIELDS, saveDownload, localize, activeCourses } = ctx;

  const J = 'content';

  /** What to say about a file or page the student can't open yet, or null. Canvas sends the reason, but no address. */
  const lockedNote = (x, name) => (x.locked_for_user ? `"${name}" is locked${x.lock_explanation ? `: ${html2text(x.lock_explanation)}` : ', so it can\'t be opened yet.'}` : null);
  const texts = new Map(); // the last few files read, so the next part of a long file isn't downloaded again

  get({ name: 'list_course_files', group: J, path: (a) => `/courses/${a.course_id}/files`, schema: { course_id: COURSE, search_term: z.string().optional(), content_types: z.array(z.string()).optional().describe('e.g. application/pdf'), limit: LIMIT }, params: (a) => ({ search_term: a.search_term, content_types: a.content_types, sort: 'created_at', order: 'desc' }), paginate: true, max: 200, fields: FILE_FIELDS });
  get({ name: 'list_folders', group: J, path: (a) => `/courses/${a.course_id}/folders`, schema: { course_id: COURSE }, paginate: true, fields: ['id', 'name', 'full_name', 'parent_folder_id', 'files_count', 'folders_count', 'locked_for_user'] });
  get({ name: 'get_folder', group: J, path: (a) => `/folders/${a.folder_id}`, schema: { folder_id: ID } });
  tool({
    name: 'get_folder_tree', group: J,
    schema: { course_id: COURSE, max_depth: z.number().int().positive().optional() },
    handler: async (a) => {
      const folders = await canvas.paginate(`/courses/${a.course_id}/folders`, null, { max: 200 });
      const files = await canvas.paginate(`/courses/${a.course_id}/files`, null, { max: 400 });
      const byParent = new Map();
      for (const f of folders) { const k = String(f.parent_folder_id || 'root'); if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(f); }
      const filesByFolder = new Map();
      for (const f of files) { const k = String(f.folder_id); if (!filesByFolder.has(k)) filesByFolder.set(k, []); filesByFolder.get(k).push(f); }
      const lines = [];
      const walk = (parentKey, depth) => {
        if (depth > (a.max_depth || 6)) return;
        for (const f of byParent.get(parentKey) || []) {
          lines.push(`${'  '.repeat(depth)}[${f.name}]/  (${f.files_count} files)`);
          for (const file of filesByFolder.get(String(f.id)) || []) lines.push(`${'  '.repeat(depth + 1)}${file.display_name}  (${Math.round((file.size || 0) / 1024)}kb, id=${file.id})`);
          walk(String(f.id), depth + 1);
        }
      };
      walk('root', 0);
      const rootless = folders.filter((f) => !f.parent_folder_id);
      if (!lines.length && rootless.length) for (const f of rootless) lines.push(`[${f.name}]/`);
      return ok(lines.join('\n') || 'No files or folders visible in this course.');
    },
  });
  get({ name: 'get_file_metadata', group: J, path: (a) => `/files/${a.file_id}`, schema: { file_id: ID }, fields: FILE_FIELDS });
  get({ name: 'get_file_public_url', group: J, path: (a) => `/files/${a.file_id}/public_url`, schema: { file_id: ID } });

  tool({
    name: 'download_file', group: J, local: true,
    schema: { file_id: ID, dest_dir: z.string().optional() },
    handler: async (a) => {
      const meta = await canvas.get(`/files/${a.file_id}`);
      const name = meta.display_name || meta.filename || `file-${a.file_id}`;
      if (!meta.url && lockedNote(meta, name)) return fail(lockedNote(meta, name));
      const saved = await saveDownload({ url: meta.url, dir: a.dest_dir || DOWNLOAD_DIR, name, contentType: meta['content-type'] });
      return ok({ saved_to: saved.saved_to, bytes: saved.bytes, content_type: meta['content-type'] }, null, { links: [saved.link] });
    },
  });

  /** One part of a long text, and where the next one starts. */
  function textPart(text, a, source) {
    const start = Math.min(a.offset || 0, text.length);
    const chunk = text.slice(start, start + Math.min(a.max_chars || 30000, 100000));
    const next = start + chunk.length < text.length ? start + chunk.length : undefined;
    return {
      total_chars: text.length, offset: start, next_offset: next,
      note: next && `Showing characters ${start}-${start + chunk.length} of ${text.length}. Call again with offset ${next} for the rest.`,
      text: fence(chunk, source),
    };
  }

  tool({
    name: 'read_course_file', group: J,
    schema: {
      file_id: ID,
      offset: z.number().int().min(0).optional(),
      max_chars: z.number().int().positive().optional(),
    },
    handler: async (a) => {
      const meta = await canvas.get(`/files/${a.file_id}`, null, { ttl: 0 });
      const name = meta.display_name || meta.filename || `file-${a.file_id}`;
      if (!meta.url && lockedNote(meta, name)) return fail(lockedNote(meta, name));
      if (meta.size > MAX_FILE_BYTES) return fail(`"${name}" is ${Math.round(meta.size / 1048576)} MB, which is too big to read here (limit 25 MB). Use download_file to save it instead.`);
      const key = `${a.file_id}|${meta.updated_at}|${meta.size}`;
      let extracted = texts.get(key);
      if (!extracted || Date.now() - extracted.at > 600000) {
        const bytes = await readFile(meta.url, MAX_FILE_BYTES, `"${name}"`);
        try {
          extracted = { ...await extractFileText(bytes, { name, contentType: meta['content-type'], html2text }), at: Date.now() };
        } catch (e) {
          return fail(e.message);
        }
        texts.delete(key);
        texts.set(key, extracted);
        if (texts.size > 3) texts.delete(texts.keys().next().value);
      }
      const text = extracted.text.replace(/[ \t]+\n/g, '\n').trim();
      const hasWords = /[\p{L}\p{N}]{2}/u.test(text.replace(/--- (Page|Slide) \d+ ---/g, ''));
      const { note, ...part } = textPart(text, a, `course file: ${name}`);
      return ok(omitEmpty({
        file: name, kind: extracted.kind, ...part,
        note: hasWords ? note : 'No readable text found. This is probably a scanned document (pictures of pages), which needs OCR.',
        text: hasWords ? part.text : undefined,
      }));
    },
  });

  get({ name: 'list_my_files', group: J, path: '/users/self/files', schema: { search_term: z.string().optional(), limit: LIMIT }, params: (a) => ({ search_term: a.search_term }), paginate: true, fields: FILE_FIELDS });
  tool({ name: 'upload_to_my_files', group: J, write: true, confirm: true, preview: async (a) => ({ action: 'UPLOAD this file to your Canvas files', ...filePreview(a.file_path), parent_folder_path: a.parent_folder_path }), schema: { file_path: z.string(), parent_folder_path: z.string().optional().describe("e.g. 'my subfolder'") }, handler: async (a) => ok(pick(await uploadFile('/users/self/files', a.file_path, { parent_folder_path: a.parent_folder_path }), ['id', 'display_name', 'size', 'url'])) });
  get({ name: 'get_storage_quota', group: J, path: '/users/self/files/quota' });
  tool({ name: 'delete_my_file', group: J, write: true, confirm: true, preview: async (a) => { const f = await canvas.get(`/files/${a.file_id}`); return { action: 'DELETE this file from Canvas', file: f.display_name, size: f.size, updated_at: f.updated_at }; }, schema: { file_id: ID }, handler: async (a) => ok(await canvas.del(`/files/${a.file_id}`), 'Deleted.') });
  tool({ name: 'create_folder', group: J, write: true, schema: { name: z.string(), parent_folder_id: z.string().optional() }, handler: async (a) => ok(await canvas.post('/users/self/folders', { name: a.name, parent_folder_id: a.parent_folder_id })) });

  get({ name: 'list_pages', group: J, path: (a) => `/courses/${a.course_id}/pages`, schema: { course_id: COURSE, search_term: z.string().optional(), limit: LIMIT }, params: (a) => ({ search_term: a.search_term, sort: 'updated_at', order: 'desc' }), paginate: true, fields: ['page_id', 'url', 'title', 'updated_at', 'published', 'front_page', 'html_url'] });
  tool({ name: 'get_page_content', group: J, schema: { course_id: COURSE.optional(), group_id: GROUP, page_url: z.string().optional().describe('Page url slug or page_id. Leave out for the home page.') }, handler: async (a) => { const p = await canvas.get(`${place(a)}/${a.page_url ? `pages/${encodeURIComponent(a.page_url)}` : 'front_page'}`); if (!p.body && lockedNote(p, p.title)) return ok({ title: p.title, html_url: p.html_url, locked: lockedNote(p, p.title) }); return ok({ title: p.title, updated_at: p.updated_at, html_url: p.html_url, body: fence(html2text(p.body), `course page: ${p.title}`) }); } });
  get({ name: 'list_page_revisions', group: J, path: (a) => `/courses/${a.course_id}/pages/${encodeURIComponent(a.page_url)}/revisions`, schema: { course_id: COURSE, page_url: z.string() }, paginate: true });
  get({ name: 'get_page_revision', group: J, path: (a) => `/courses/${a.course_id}/pages/${encodeURIComponent(a.page_url)}/revisions/${a.revision_id}`, schema: { course_id: COURSE, page_url: z.string(), revision_id: ID }, fenceFields: ['body'] });

  get({ name: 'list_modules', group: J, path: (a) => `/courses/${a.course_id}/modules`, schema: { course_id: COURSE, limit: LIMIT }, paginate: true, fields: ['id', 'name', 'position', 'state', 'completed_at', 'unlock_at', 'prerequisite_module_ids', 'require_sequential_progress', 'requirement_type', 'items_count', 'published'] });
  get({ name: 'get_module', group: J, path: (a) => `/courses/${a.course_id}/modules/${a.module_id}`, schema: { course_id: COURSE, module_id: ID }, params: () => ({ include: ['items'] }) });
  get({ name: 'list_module_items', group: J, path: (a) => `/courses/${a.course_id}/modules/${a.module_id}/items`, schema: { course_id: COURSE, module_id: ID, limit: LIMIT }, params: () => ({ include: ['content_details'] }), paginate: true, fields: ['id', 'title', 'type', 'content_id', 'html_url', 'url', 'completion_requirement', 'content_details', 'indent', 'published'] });
  get({ name: 'get_module_item', group: J, path: (a) => `/courses/${a.course_id}/modules/${a.module_id}/items/${a.item_id}`, schema: { course_id: COURSE, module_id: ID, item_id: ID }, params: () => ({ include: ['content_details'] }) });
  const itemPath = (a) => `/courses/${a.course_id}/modules/${a.module_id}/items/${a.item_id}`;
  const tickPreview = (action) => async (a) => { const item = await canvas.get(itemPath(a)); return omitEmpty({ action, module_item: item.title, type: item.type, warning: 'Your teacher sees this in your progress, and it can\'t be undone here.' }); };
  tool({ name: 'mark_module_item_done', group: J, write: true, confirm: true, preview: tickPreview('MARK this module item as done'), schema: { course_id: COURSE, module_id: ID, item_id: ID }, handler: async (a) => ok(await canvas.put(`${itemPath(a)}/done`), 'Marked done.') });
  tool({ name: 'mark_module_item_read', group: J, write: true, confirm: true, preview: tickPreview('MARK this module item as viewed, without opening it'), schema: { course_id: COURSE, module_id: ID, item_id: ID }, handler: async (a) => ok(await canvas.post(`${itemPath(a)}/mark_read`), 'Marked read.') });
  tool({ name: 'select_mastery_path', group: J, write: true, confirm: true,
    preview: async (a) => {
      const item = await canvas.get(`/courses/${a.course_id}/modules/${a.module_id}/items/${a.item_id}`, { include: ['mastery_paths'] });
      const set = (item.mastery_paths?.assignment_sets || []).find((x) => String(x.id) === String(a.assignment_set_id));
      return omitEmpty({ action: 'CHOOSE this path in the module', module_item: item.title, path_leads_to: (set?.assignments || []).map((x) => x.model?.title || x.model?.name || `assignment ${x.assignment_id}`), assignment_set_id: a.assignment_set_id, warning: 'You may not be able to change this later.' });
    },
    schema: { course_id: COURSE, module_id: ID, item_id: ID, assignment_set_id: ID }, handler: async (a) => ok(await canvas.post(`/courses/${a.course_id}/modules/${a.module_id}/items/${a.item_id}/select_mastery_path`, { assignment_set_id: a.assignment_set_id })) });
  // What a module item needs before Canvas counts it as done, in plain words.
  const TO_FINISH = {
    must_view: () => 'Open it',
    must_mark_done: () => 'Mark it done (mark_module_item_done)',
    must_submit: () => 'Turn it in',
    must_contribute: () => 'Post in it',
    min_score: (r) => `Score at least ${r.min_score}`,
    min_percentage: (r) => `Score at least ${r.min_percentage}%`,
  };

  tool({
    name: 'next_module_items', group: J,
    schema: {
      course_id: COURSE.optional().describe('Only this course. Leave empty for your active courses (up to 10).'),
      per_course: z.number().int().positive().max(10).optional().describe('How many next items to show for each course. Default 3.'),
    },
    handler: async (a, { progress }) => {
      const want = a.per_course || 3;
      const all = a.course_id ? [await canvas.get(`/courses/${a.course_id}`, null, { ttl: 300000 })] : await activeCourses(40);
      const courses = all.slice(0, 10);
      const out = []; // by position, because the courses are read side by side
      let started = 0;
      await Promise.all(courses.map(async (c, i) => {
        progress(started++, courses.length, `Reading modules in ${c.name || c.id}`);
        let modules;
        try {
          modules = await canvas.paginate(`/courses/${c.id}/modules`, { include: ['items', 'content_details'], per_page: 50 }, { max: 100, ttl: 300000 });
        } catch (e) {
          out[i] = { course: c.name, course_id: c.id, note: `Couldn't read modules: ${e.message}` };
          return;
        }
        if (!modules.length) { out[i] = { course: c.name, course_id: c.id, note: 'This course has no modules.' }; return; }
        modules.sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
        const names = new Map(modules.map((m) => [String(m.id), m.name]));
        const done = modules.filter((m) => m.state === 'completed').length;
        const current = modules.find((m) => m.state !== 'completed');
        const next = [];
        let tracked = false;
        for (const m of modules) {
          if (m.state === 'completed' || next.length >= want) continue;
          // Canvas leaves the items out of a big module, so ask for them.
          const items = m.items || await canvas.paginate(`/courses/${c.id}/modules/${m.id}/items`, { include: ['content_details'] }, { max: 100, ttl: 300000 }).catch(() => []);
          for (const it of items) {
            const r = it.completion_requirement;
            if (r) tracked = true;
            if (!r || r.completed || next.length >= want) continue;
            const d = it.content_details || {};
            const locked = m.state === 'locked' || d.locked_for_user === true;
            const waits = (m.prerequisite_module_ids || []).map((id) => names.get(String(id))).filter(Boolean);
            next.push(omitEmpty({
              module: m.name, module_id: m.id, item_id: it.id, title: it.title, type: it.type,
              to_finish: (TO_FINISH[r.type] || (() => r.type))(r),
              any_one_is_enough: m.requirement_type === 'one' ? 'Any one of these in this module is enough.' : undefined,
              due: d.due_at ? localize(d.due_at) : undefined, due_at: d.due_at, points_possible: d.points_possible,
              locked: locked || undefined,
              locked_until: locked ? [m.unlock_at && `opens ${localize(m.unlock_at)}`, waits.length && `finish ${waits.join(', ')} first`, d.lock_explanation && html2text(d.lock_explanation)].filter(Boolean).join('; ') || 'locked' : undefined,
              url: it.html_url,
            }));
          }
        }
        out[i] = omitEmpty({
          course: c.name, course_id: c.id, current_module: current?.name || 'All modules are done',
          modules_done: `${done} of ${modules.length}`, next,
          note: tracked ? undefined : 'This course doesn\'t track module progress, so there is nothing to tick off.',
        });
      }));
      progress(courses.length, courses.length);
      const skipped = all.length - courses.length;
      return ok(fenceProse({ courses: out }, 'course modules'), skipped > 0 ? `Showing the first 10 of ${all.length} courses. Ask about one course for the rest.` : null);
    },
  });

  get({ name: 'get_module_item_sequence', group: J, path: (a) => `/courses/${a.course_id}/module_item_sequence`, schema: { course_id: COURSE, asset_type: z.enum(['ModuleItem', 'File', 'Page', 'Discussion', 'Assignment', 'Quiz', 'ExternalTool']), asset_id: ID }, params: (a) => ({ asset_type: a.asset_type, asset_id: a.asset_id }) });

  get({ name: 'list_media_objects', group: J, path: (a) => `/courses/${a.course_id}/media_objects`, schema: { course_id: COURSE, limit: LIMIT }, paginate: true, fields: ['media_id', 'title', 'media_type', 'can_add_captions', 'media_tracks'] });
  /** A recording's captions as readable text, in the language asked for or English. */
  async function transcript(a) {
    const tracks = await canvas.get(`/media_objects/${a.media_id}/media_tracks`, { include: ['content'] });
    if (!tracks?.length) throw new CanvasError('This recording has no captions. The teacher may not have turned them on.', { code: 'BLOCKED' });
    const track = a.track_id ? tracks.find((x) => String(x.id) === String(a.track_id)) : (tracks.find((x) => /^en/i.test(x.locale || '')) || tracks[0]);
    if (!track) throw new CanvasError(`This recording has no caption track ${a.track_id}. It has: ${tracks.map((t) => `${t.id} (${t.locale})`).join(', ')}.`, { code: 'BLOCKED' });
    const content = track.content || (track.url && (await readFile(track.url, MAX_FILE_BYTES, 'This caption track')).toString('utf8'));
    if (!content) throw new CanvasError('Canvas lists captions for this recording, but gave no text for them.', { code: 'BLOCKED' });
    return { tracks, track, text: captionText(content) || content };
  }

  tool({
    name: 'get_media_captions', group: J,
    schema: {
      media_id: z.string().describe('media_id from list_media_objects'), track_id: z.string().optional().describe('Which language, by track ID. Defaults to the first English track.'),
      offset: z.number().int().min(0).optional(), max_chars: z.number().int().positive().optional(),
    },
    handler: async (a) => {
      const { tracks, track, text } = await transcript(a);
      return ok(omitEmpty({ locale: track.locale, languages: tracks.map((t) => ({ track_id: t.id, locale: t.locale })), ...textPart(text, a, 'lecture captions') }));
    },
  });
  tool({
    name: 'download_media_captions', group: J, local: true,
    schema: { media_id: z.string(), track_id: z.string().optional().describe('Defaults to the first English track'), dest_dir: z.string().optional() },
    handler: async (a) => {
      const { track: t, text: plain } = await transcript(a);
      const saved = await saveDownload({ text: plain, dir: a.dest_dir || DOWNLOAD_DIR, name: `captions-${a.media_id}-${t.locale || 'xx'}.txt`, contentType: 'text/plain' });
      return ok({ saved_to: saved.saved_to, locale: t.locale, characters: plain.length, preview: fence(plain.slice(0, 1500), 'lecture captions') }, null, { links: [saved.link] });
    },
  });

  tool({ name: 'create_content_export', group: J, write: true, confirm: true, preview: async (a) => ({ action: 'Ask Canvas to package this course as an export file', course_id: a.course_id, export_type: a.export_type || 'common_cartridge' }), schema: { course_id: COURSE, export_type: z.enum(['common_cartridge', 'zip']).optional() }, handler: async (a) => ok(await canvas.post(`/courses/${a.course_id}/content_exports`, { export_type: a.export_type || 'common_cartridge', skip_notifications: true }), 'Export queued. Poll get_content_export with the returned id.') });
  get({ name: 'get_content_export', group: J, path: (a) => `/courses/${a.course_id}/content_exports/${a.export_id}`, schema: { course_id: COURSE, export_id: ID } });

  get({ name: 'list_external_tools', group: J, path: (a) => `/courses/${a.course_id}/external_tools`, schema: { course_id: COURSE, limit: LIMIT }, paginate: true, fields: ['id', 'name', 'description', 'url', 'domain', 'workflow_state'] });
  get({ name: 'get_tool_launch_url', group: J, path: (a) => `/courses/${a.course_id}/external_tools/sessionless_launch`, schema: { course_id: COURSE, tool_id: z.string().optional(), url: z.string().optional() }, params: (a) => ({ id: a.tool_id, url: a.url }) });
  get({ name: 'list_conferences', group: J, path: (a) => `/courses/${a.course_id}/conferences`, schema: { course_id: COURSE }, paginate: true });
  get({ name: 'list_collaborations', group: J, path: (a) => `/courses/${a.course_id}/collaborations`, schema: { course_id: COURSE }, paginate: true });

  get({ name: 'list_eportfolios', group: J, description: 'Your Canvas ePortfolios (showcase sites of your work). Read-only; Canvas does not let other apps add entries, so edit them in Canvas itself.', path: '/users/self/eportfolios', schema: { include_deleted: z.boolean().optional().describe('If true, also list deleted ePortfolios.') }, params: (a) => ({ include: a.include_deleted ? ['deleted'] : undefined }), paginate: true, fields: ['id', 'name', 'public', 'workflow_state', 'created_at', 'updated_at', 'spam_status'] });
  tool({
    name: 'get_eportfolio_pages', group: J,
    description: 'Get the pages of one of your ePortfolios, with each page\'s ID, name, position, last update and its text (converted from HTML). Get the ePortfolio ID from list_eportfolios first. Read-only: Canvas does not let other apps change ePortfolios, so edit them in Canvas itself. Returns up to limit pages (default 50).',
    schema: { eportfolio_id: ID.describe('ePortfolio ID from list_eportfolios.'), limit: LIMIT },
    handler: async (a) => {
      const pages = await canvas.paginate(`/eportfolios/${a.eportfolio_id}/pages`, null, { max: a.limit || 50 });
      return ok(pages.map((p) => omitEmpty({ id: p.id, name: p.name, position: p.position, updated: localize(p.updated_at), content: p.content ? fence(html2text(p.content), `ePortfolio page: ${p.name}`) : undefined })));
    },
  });
}
