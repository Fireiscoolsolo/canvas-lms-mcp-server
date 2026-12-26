// Submissions. Registered by core/index.js; ctx carries the shared client, helpers and config.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { extractFileText, MAX_FILE_BYTES } from '../file-text.js';

export default function register(ctx) {
  const { tool, get, canvas, ok, fail, pick, fence, fenceProse, html2text, assertClean, localize, ID, COURSE, LIMIT, TOKEN, DOWNLOAD_DIR, uploadFile, filePreview, assignmentPreview, receipt, textToHtml, SUB_FIELDS, saveDownload, omitEmpty, activeCourses, me, parts, CanvasError } = ctx;

  const D = 'submissions';

  get({ name: 'get_my_submission', group: D, comments: true, description: 'Your submission for one assignment: score, grade, lateness, deductions, attachments, and instructor comments.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, params: () => ({ include: ['submission_comments', 'rubric_assessment', 'assignment', 'submission_html_comments', 'full_rubric_assessment'] }), fields: [...SUB_FIELDS, 'submission_comments', 'body'], fenceFields: ['body'] });
  tool({
    name: 'list_my_submissions', group: D,
    description: 'All of your submissions in a course at once, with scores and status.',
    schema: { course_id: COURSE, limit: LIMIT },
    handler: async (a) => {
      const rows = await canvas.paginate(`/courses/${a.course_id}/students/submissions`, { student_ids: ['self'], include: ['assignment'], per_page: 100 }, { max: a.limit || 200 });
      return ok(omitEmpty(rows.map((s) => ({
        assignment: s.assignment?.name, assignment_id: s.assignment_id ?? s.assignment?.id, due_at: s.assignment?.due_at, due_local: localize(s.assignment?.due_at), points_possible: s.assignment?.points_possible,
        ...pick(s, ['submitted_at', 'score', 'grade', 'workflow_state', 'late', 'missing', 'excused', 'redo_request', 'attempt', 'points_deducted', 'submission_type']),
      }))));
    },
  });
  get({ name: 'get_submission_summary', group: D, description: 'Aggregate graded/ungraded/not-submitted counts for an assignment.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submission_summary`, schema: { course_id: COURSE, assignment_id: ID } });
  get({ name: 'get_submission_history', group: D, comments: true, description: 'All prior attempts/versions of your submission for an assignment.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, params: () => ({ include: ['submission_history'] }), fields: ['id', 'attempt', 'submission_history'] });
  get({ name: 'list_submission_attachments', group: D, description: 'Files attached to your submission for an assignment.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, fields: ['id', 'attempt', 'attachments'] });
  get({ name: 'get_originality_report', group: D, description: 'Plagiarism/originality score for a submission, if Turnitin or a similar tool is enabled on the assignment.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, fields: ['id', 'has_originality_report', 'turnitin_data', 'vericite_data'] });
  get({ name: 'get_rubric_assessment', group: D, comments: true, description: 'The rubric scoring your instructor applied to your submission, criterion by criterion with comments.', path: (a) => `/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, schema: { course_id: COURSE, assignment_id: ID }, params: () => ({ include: ['full_rubric_assessment', 'rubric_assessment'] }), fields: ['id', 'score', 'grade', 'rubric_assessment', 'full_rubric_assessment'] });

  tool({
    name: 'list_submission_comments', group: D,
    description: 'Instructor feedback comments on your submission. Comments are authored by other people and are returned provenance-fenced.',
    schema: { course_id: COURSE, assignment_id: ID },
    handler: async (a) => {
      const s = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, { include: ['submission_comments'] });
      const comments = (s.submission_comments || []).map((c) => ({
        id: c.id, author: c.author_name, created_at: c.created_at, created_local: localize(c.created_at),
        comment: fence(html2text(c.comment), `submission comment by ${c.author_name || 'unknown'}`),
        attachments: (c.attachments || []).map((f) => ({ id: f.id, filename: f.filename, url: f.url })),
      }));
      return ok({ assignment_id: a.assignment_id, score: s.score, grade: s.grade, comment_count: comments.length, comments });
    },
  });

  tool({
    name: 'recent_feedback', group: D,
    description: 'Grades and teacher feedback from the last few days across your courses: score, late or missing, comments and rubric notes.',
    schema: {
      days: z.number().int().positive().max(120).optional().describe('How many days back to look. Default 14.'),
      course_id: COURSE.optional().describe('Only this course. Leave empty for every active course.'),
    },
    handler: async (a, { progress }) => {
      const days = a.days || 14;
      const since = new Date(Date.now() - days * 86400000);
      const recent = (t) => Boolean(t) && new Date(t) >= since;
      const courses = a.course_id ? [await canvas.get(`/courses/${a.course_id}`, null, { ttl: 300000 })] : await activeCourses(40);
      // Every course is asked, because a teacher can comment without giving a grade, and Canvas's list of graded work
      // doesn't show that. graded_since would leave those comments out too.
      const part = parts();
      const mine = String((await me()).id);
      const look = courses.slice(0, 25);
      const items = [];
      for (const [i, c] of look.entries()) {
        progress(i, look.length, `Reading feedback in ${c.name || c.id}`);
        const subs = await part.read(c.name || `course ${c.id}`, () => canvas.paginate(`/courses/${c.id}/students/submissions`, { student_ids: ['self'], include: ['submission_comments', 'rubric_assessment', 'assignment'], per_page: 100 }, { max: 300, ttl: 60000 }), []);
        for (const s of subs) {
          const fromOthers = (s.submission_comments || []).filter((m) => String(m.author_id ?? m.author?.id) !== mine);
          const newGrade = recent(s.graded_at);
          if (!newGrade && !fromOthers.some((m) => recent(m.created_at))) continue;
          const asg = s.assignment || {};
          const criteria = new Map((asg.rubric || []).map((r) => [String(r.id), r.description]));
          const latest = fromOthers.map((m) => m.created_at).filter(recent).sort().pop();
          items.push(omitEmpty({
            course: c.name, course_id: c.id, assignment: asg.name, assignment_id: s.assignment_id ?? asg.id,
            graded: newGrade ? localize(s.graded_at) : undefined, graded_at: newGrade ? s.graded_at : undefined, at: newGrade ? s.graded_at : latest,
            score: s.score, points_possible: asg.points_possible, grade: s.grade,
            late: s.late || undefined, missing: s.missing || undefined, excused: s.excused || undefined, teacher_asked_to_redo: s.redo_request || undefined,
            comments: fromOthers.slice(-5).map((m) => ({ author: m.author_name, at: localize(m.created_at), comment: fence(html2text(m.comment), `submission comment by ${m.author_name || 'unknown'}`) })),
            rubric_notes: Object.entries(s.rubric_assessment || {}).filter(([, r]) => r?.comments).map(([id, r]) => ({ criterion: criteria.get(String(id)) || id, points: r.points, comment: fence(html2text(r.comments), 'rubric comment') })),
          }));
        }
      }
      progress(look.length, look.length);
      items.sort((x, y) => new Date(y.at) - new Date(x.at));
      const out = { days, since: localize(since.toISOString()), could_not_check: part.list(), courses_not_checked: courses.length > look.length ? courses.slice(look.length).map((c) => c.name) : undefined, graded_count: items.filter((x) => x.graded_at).length, with_feedback: items.filter((x) => x.comments?.length || x.rubric_notes?.length).length, courses_checked: look.length, items };
      return ok(fenceProse(out, 'recent feedback'), items.length ? null : `No new grades or feedback in the last ${days} days.`);
    },
  });

  tool({
    name: 'mark_submission_read', group: D, write: true,
    description: 'Mark your submission (and its new grade/comments) as read, clearing the unread badge.',
    schema: { course_id: COURSE, assignment_id: ID },
    handler: async (a) => { await canvas.put(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self/read`); return ok({ marked_read: true }); },
  });

  // --- Submitting work (confirm-gated) ---------------------------------------

  const NOTE = z.string().optional().describe('Optional note to the teacher, sent as a comment.');
  /** One request that hands work in. Canvas reads the note next to `submission`, and ignores it inside. */
  const handIn = async (a, submission) => {
    const r = await canvas.post(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions`, { submission, comment: a.comment ? { text_comment: a.comment } : undefined });
    return ok(omitEmpty(await receipt(a, r)), 'Submitted.');
  };
  const words = (t) => (html2text(textToHtml(t)).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;

  const submitText = async (a) => {
    assertClean(a.body, 'submission body');
    await assignmentPreview(a, { type: 'online_text_entry' });
    return handIn(a, { submission_type: 'online_text_entry', body: textToHtml(a.body) });
  };
  submitText.preview = async (a) => ({ ...(await assignmentPreview(a, { type: 'online_text_entry' })), submission_type: 'online_text_entry', words: words(a.body), text: String(a.body || ''), note_to_teacher: a.comment });
  tool({ name: 'submit_assignment_text', group: D, write: true, confirm: true, description: 'Submit a text-entry assignment. The text is uploaded as given; this tool does not author anything.', schema: { course_id: COURSE, assignment_id: ID, body: z.string().describe('The submission text. Plain text keeps its paragraphs; HTML is allowed.'), comment: NOTE }, handler: submitText });

  const submitUrl = async (a) => {
    await assignmentPreview(a, { type: 'online_url' });
    return handIn(a, { submission_type: 'online_url', url: a.url });
  };
  submitUrl.preview = async (a) => ({ ...(await assignmentPreview(a, { type: 'online_url' })), submission_type: 'online_url', url: a.url, note_to_teacher: a.comment });
  tool({ name: 'submit_assignment_url', group: D, write: true, confirm: true, description: 'Submit a URL for a website-submission assignment.', schema: { course_id: COURSE, assignment_id: ID, url: z.string(), comment: NOTE }, handler: submitUrl });

  /** The files of one submission: on this computer, or already uploaded to Canvas. */
  const filesFor = async (a) => {
    const local = [...new Set([a.file_path, ...(a.file_paths || [])].filter(Boolean))];
    if (!local.length && !a.file_ids?.length) throw new CanvasError('Say which file to hand in: file_path, file_paths or file_ids. Nothing was handed in.');
    const uploaded = [];
    for (const id of a.file_ids || []) uploaded.push(await canvas.get(`/files/${id}`));
    return { local, uploaded, names: [...local.map((f) => path.basename(f)), ...uploaded.map((f) => f.display_name || f.filename || '')] };
  };
  const submitFile = async (a) => {
    const { local, uploaded, names } = await filesFor(a);
    await assignmentPreview(a, { type: 'online_upload', files: names });
    const ids = [];
    for (const f of local) ids.push((await uploadFile(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self/files`, f)).id);
    ids.push(...uploaded.map((f) => f.id));
    try {
      return await handIn(a, { submission_type: 'online_upload', file_ids: ids });
    } catch (e) {
      throw new CanvasError(`The file uploaded (file id ${ids.join(', ')}), but creating the submission failed: ${e.message} Check get_my_submission before trying again, so nothing is submitted twice.`, { status: e.status, code: e.code, attempts: e.attempts, host: e.host, step: 'submission create' });
    }
  };
  /** How many words a document on this computer has, for checking against the instructions. Nothing for other files. */
  const wordsIn = async (f) => {
    try {
      if (fs.statSync(f).size > MAX_FILE_BYTES) return undefined;
      const r = await extractFileText(fs.readFileSync(f), { name: path.basename(f), html2text });
      return (r.text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length || undefined;
    } catch { return undefined; }
  };
  submitFile.preview = async (a) => {
    const { local, uploaded, names } = await filesFor(a);
    const onDisk = [];
    for (const f of local) { const p = filePreview(f); onDisk.push(omitEmpty({ name: path.basename(f), ...p, words: await wordsIn(p.file_path) })); }
    return {
      ...(await assignmentPreview(a, { type: 'online_upload', files: names })), submission_type: 'online_upload',
      ...(onDisk.length === 1 && !uploaded.length ? onDisk[0] : { files: [...onDisk, ...uploaded.map((f) => ({ name: f.display_name || f.filename, file_id: f.id, file_size_bytes: f.size }))] }),
      note_to_teacher: a.comment,
    };
  };
  tool({
    name: 'submit_assignment_file', group: D, write: true, confirm: true,
    description: 'Upload one or more local files and hand them in as one submission. Everything for one attempt goes in one call: a second call replaces the first.',
    schema: {
      course_id: COURSE, assignment_id: ID,
      file_path: z.string().optional().describe('Absolute path to the local file'),
      file_paths: z.array(z.string()).max(20).optional().describe('Several local files, handed in together.'),
      file_ids: z.array(z.string()).max(20).optional().describe('Files already in Canvas, such as the file_id from upload_submission_file.'),
      comment: NOTE,
    },
    handler: submitFile,
  });

  tool({ name: 'upload_submission_file', group: D, write: true, confirm: true, preview: async (a) => ({ action: 'UPLOAD this file to Canvas, without submitting it', ...filePreview(a.file_path) }), description: 'Upload a file into an assignment submission slot WITHOUT submitting. Returns a file_id you can submit later.', schema: { course_id: COURSE, assignment_id: ID, file_path: z.string() }, handler: async (a) => ok(pick(await uploadFile(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self/files`, a.file_path), ['id', 'filename', 'size', 'content-type', 'url'])) });

  const postComment = async (a) => {
    assertClean(a.comment, 'comment');
    const r = await canvas.put(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, { comment: { text_comment: a.comment, file_ids: a.file_ids } });
    return ok(pick(r, ['id', 'submission_comments']), 'Comment posted.');
  };
  postComment.preview = async (a) => ({ ...(await assignmentPreview(a)), action: 'POST a comment your teacher can see', comment: a.comment, attached_file_ids: a.file_ids });
  tool({ name: 'post_submission_comment', group: D, write: true, confirm: true, description: 'Post a comment on your own submission. Your instructor sees this.', schema: { course_id: COURSE, assignment_id: ID, comment: z.string(), file_ids: z.array(z.string()).optional() }, handler: postComment });

  tool({ name: 'upload_comment_attachment', group: D, write: true, confirm: true, preview: async (a) => ({ action: 'UPLOAD this file to attach to a submission comment', ...filePreview(a.file_path) }), description: 'Upload a file to attach to a submission comment.', schema: { course_id: COURSE, assignment_id: ID, file_path: z.string() }, handler: async (a) => ok(pick(await uploadFile(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self/comments/files`, a.file_path), ['id', 'filename', 'size', 'url'])) });

  tool({
    name: 'download_submission_attachment', group: D, local: true,
    description: 'Download a file attached to one of your submissions to local disk.',
    schema: { url: z.string().describe('Attachment URL from get_my_submission'), filename: z.string().optional() },
    handler: async (a) => {
      canvas.assertCanvasUrl(a.url);
      const saved = await saveDownload({ url: a.url, dir: DOWNLOAD_DIR, name: a.filename || (new URL(a.url).pathname.split('/').pop() || 'download.bin') });
      return ok({ saved_to: saved.saved_to, bytes: saved.bytes }, null, { links: [saved.link] });
    },
  });

  const submitAnnotation = async (a) => {
    const asg = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}`);
    if (!asg.annotatable_attachment_id) return fail('This assignment is not a student-annotation assignment.');
    await assignmentPreview(a, { type: 'student_annotation' });
    return handIn(a, { submission_type: 'student_annotation', annotatable_attachment_id: asg.annotatable_attachment_id });
  };
  submitAnnotation.preview = async (a) => {
    const asg = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}`);
    if (!asg.annotatable_attachment_id) throw new CanvasError('This assignment is not a student-annotation assignment.');
    return omitEmpty({ ...(await assignmentPreview(a, { type: 'student_annotation' })), submission_type: 'student_annotation', document_to_annotate: `file ${asg.annotatable_attachment_id}`, note_to_teacher: a.comment, reminder: 'Make your notes on the document in Canvas first; this hands in what you have marked up so far.' });
  };
  tool({ name: 'submit_annotation_assignment', group: D, write: true, confirm: true, description: 'Hand in a student-annotation assignment (where you mark up a document inside Canvas). Do the annotating in Canvas first; this submits what is there.', schema: { course_id: COURSE, assignment_id: ID, comment: z.string().optional() }, handler: submitAnnotation });
}
