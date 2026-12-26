// Helpers and field lists used by more than one tool group: uploads, downloads and common Canvas fields.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { addDays } from './format.js';
import { CanvasError, fetchWithRetry, hostOf, refuseBlocked } from './canvas-client.js';

const TRANSFER_TIMEOUT_MS = 10 * 60000;
// The most a single download may write to disk. Downloads stream to disk, so this only stops one that never ends.
export const DOWNLOAD_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;

const megabytes = (n) => `${Math.round(n / 1048576).toLocaleString('en-US')} MB`;
const tooBigError = (what, max) => new CanvasError(`${what} is too big: the limit here is ${megabytes(max)}. Download it from Canvas in your browser instead.`, { code: 'TOO_BIG' });

/** Refuse a response that says up front it is bigger than `max`. */
function checkDeclaredSize(res, max, what) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) {
    res.body?.cancel().catch(() => {});
    throw tooBigError(what, max);
  }
}

/** A response body as a Buffer, never more than `max` bytes. Stops reading as soon as the limit is passed. */
export async function readLimited(res, max, what = 'This file') {
  checkDeclaredSize(res, max, what);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel().catch(() => {}); throw tooBigError(what, max); }
    parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(parts, size);
}

/** SHA-256 of a file on disk, read a piece at a time so a big file never sits in memory. */
function fileDigest(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const piece = Buffer.alloc(1024 * 1024);
    for (let n; (n = fs.readSync(fd, piece, 0, piece.length, null)) > 0;) hash.update(piece.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/**
 * Give a finished temp file its name in `folder`, the way writeNew does for bytes in memory: never over an existing
 * file. If a file of that name already holds the same bytes, that one is kept and the temp file goes.
 */
function placeNew(folder, name, tmp, size, digest) {
  const { name: stem, ext } = path.parse(name);
  const same = (dest) => fs.statSync(dest).size === size && fileDigest(dest) === digest;
  try {
    for (let n = 0; n < 1000; n++) {
      const dest = path.join(folder, n ? `${stem} (${n})${ext}` : name);
      try {
        fs.linkSync(tmp, dest); // fails if dest exists, so nothing is ever replaced
        return dest;
      } catch (e) {
        if (e.code === 'EEXIST') { if (same(dest)) return dest; continue; }
        if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(e.code)) throw e;
        // A drive without hard links: copy instead, still refusing to replace anything.
        try { fs.copyFileSync(tmp, dest, fs.constants.COPYFILE_EXCL); return dest; } catch (e2) {
          if (e2.code !== 'EEXIST') throw e2;
          if (same(dest)) return dest;
        }
      }
    }
    throw new CanvasError(`There are already 1,000 files called ${name} in ${folder}.`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Stream a response into `folder` as `name`, never more than `max` bytes, with nothing half-written left on failure. */
async function streamToFolder(res, folder, name, max) {
  checkDeclaredSize(res, max, `"${name}"`);
  const tmp = path.join(folder, `.canvas-download-${crypto.randomBytes(6).toString('hex')}.part`);
  const hash = crypto.createHash('sha256');
  const out = fs.openSync(tmp, 'wx');
  let size = 0;
  try {
    const reader = res.body?.getReader();
    for (;;) {
      const { done, value } = reader ? await reader.read() : { done: true };
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel().catch(() => {}); throw tooBigError(`"${name}"`, max); }
      hash.update(value);
      fs.writeSync(out, value);
    }
    fs.closeSync(out);
  } catch (e) {
    try { fs.closeSync(out); } catch { /* already closed */ }
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { dest: placeNew(folder, name, tmp, size, hash.digest('hex')), bytes: size };
}

export const FIELDS = {
  GROUP: z.string().optional().describe('For something in a student group: the group ID (from list_my_groups), in place of course_id.'),
  /** Where a page or discussion lives: in a course or in a student group. */
  place: ({ course_id: course, group_id: group }) => {
    if (!course && !group) throw new CanvasError('Say where to look: give a course_id or group_id.', { code: 'BLOCKED' });
    return group ? `/groups/${group}` : `/courses/${course}`;
  },
  COURSE_FIELDS: ['id', 'name', 'course_code', 'workflow_state', 'start_at', 'end_at', 'term', 'enrollments', 'total_students', 'time_zone', 'public_description'],
  ASSIGN_FIELDS: ['id', 'name', 'due_at', 'lock_at', 'unlock_at', 'points_possible', 'grading_type', 'submission_types', 'html_url', 'has_submitted_submissions', 'published', 'assignment_group_id', 'omit_from_final_grade', 'allowed_attempts', 'submission', 'score_statistics', 'is_quiz_assignment', 'is_quiz_lti_assignment'],
  SUB_FIELDS: ['id', 'assignment_id', 'user_id', 'submitted_at', 'score', 'grade', 'entered_score', 'entered_grade', 'workflow_state', 'late', 'missing', 'excused', 'attempt', 'seconds_late', 'points_deducted', 'grade_matches_current_submission', 'submission_type', 'preview_url', 'html_url', 'attachments', 'rubric_assessment'],
  TOPIC_FIELDS: ['id', 'title', 'posted_at', 'last_reply_at', 'discussion_type', 'locked', 'pinned', 'require_initial_post', 'user_can_see_posts', 'discussion_subentry_count', 'read_state', 'unread_count', 'subscribed', 'html_url', 'assignment_id', 'due_at', 'points_possible', 'is_announcement'],
  FILE_FIELDS: ['id', 'display_name', 'filename', 'content-type', 'size', 'url', 'created_at', 'updated_at', 'folder_id', 'locked_for_user', 'mime_class'],
  // Activity stream items about a submission carry the whole assignment, course and user, which made one page of the
  // stream about 200,000 characters on a real Canvas. These are the parts that say what happened.
  STREAM_FIELDS: ['id', 'type', 'title', 'message', 'created_at', 'updated_at', 'html_url', 'context_type', 'course_id', 'group_id', 'read_state', 'notification_category', 'score', 'grade', 'excused', 'late', 'missing', 'submitted_at', 'workflow_state', 'submission_comments', 'total_root_discussion_entries', 'participant_count'],
};

/**
 * A file name that is safe to write: no folders, no characters Windows rejects, no leading dots, not empty.
 * Canvas display names are chosen by whoever uploaded the file, so they are never trusted as paths.
 */
export function safeFileName(name, fallback = 'download') {
  let cleaned = String(name || '').normalize('NFC')
    // Invisible and direction-changing characters: "notes\u202Efdp.exe" shows as "notesexe.pdf" in a file list.
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (cleaned.length > 180) {
    // Shorten the name, not the extension, so the file still opens with the right program.
    const { name: stem, ext } = path.parse(cleaned);
    const keep = ext.length <= 20 ? ext : '';
    cleaned = stem.slice(0, 180 - keep.length).replace(/[.\s]+$/, '') + keep;
  }
  // Names Windows keeps for devices, with or without an extension, including CONIN$ and COM¹ to COM³.
  const reserved = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i.test(cleaned);
  return cleaned && !reserved ? cleaned : fallback;
}

/** True when `p` is `folder` or somewhere inside it. */
const isInside = (folder, p) => {
  const rel = path.relative(folder, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Where a path really is after following links, even when its last parts don't exist yet. */
function realPath(p) {
  for (let known = p; ;) {
    try { return path.join(fs.realpathSync(known), path.relative(known, p)); } catch (e) {
      const up = path.dirname(known);
      if (e.code !== 'ENOENT' || up === known) return p;
      known = up;
    }
  }
}

/** Save without ever replacing another file: a different file gets " (1)" added, and the same bytes aren't saved twice. */
function writeNew(folder, name, data) {
  const { name: stem, ext } = path.parse(name);
  for (let n = 0; n < 1000; n++) {
    const dest = path.join(folder, n ? `${stem} (${n})${ext}` : name);
    try {
      fs.writeFileSync(dest, data, { flag: 'wx' });
      return dest;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (fs.statSync(dest).size === data.length && fs.readFileSync(dest).equals(data)) return dest;
    }
  }
  throw new CanvasError(`There are already 1,000 files called ${name} in ${folder}.`);
}

// What an upload must never pick up, whoever asks: files that hold keys or sign-ins, and the folders that keep them.
// A block list, not an allow list, because schoolwork can be anywhere: Documents, Desktop, OneDrive.
const PRIVATE_NAMES = /^(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|oauth-store\.json(\..*)?|login-history\.json|supervisor-state\.json|alerts-state\.json|changes(\.old)?\.jsonl|claude_desktop_config\.json|\.claude\.json|\.?mcp(-config|_config)?\.json|\.pypirc|consolehost_history\.txt|login data|ngrok\.yml|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|pfx|p12|ppk|kdbx))$/i;
const PRIVATE_FOLDERS = [
  '/.ssh/', '/.aws/', '/.azure/', '/.gnupg/', '/.kube/', '/.docker/', '/.mozilla/', '/.config/google-chrome/', '/.config/chromium/',
  '/.claude/', '/.codex/', '/.cursor/', '/.gemini/', '/.codeium/', '/.lmstudio/', '/.config/claude/',
  '/appdata/roaming/claude/', '/appdata/roaming/cursor/', '/appdata/roaming/code/user/', '/appdata/roaming/mozilla/',
  '/appdata/local/google/chrome/', '/appdata/local/microsoft/edge/', '/appdata/local/bravesoftware/',
  '/library/keychains/', '/library/application support/claude/', '/library/application support/code/user/',
  '/library/application support/google/chrome/', '/library/application support/firefox/', '/library/application support/microsoft edge/',
  '/library/application support/cursor/', '/library/application support/windsurf/', '/library/application support/ngrok/',
  '/library/application support/bravesoftware/', '/library/application support/arc/', '/library/safari/', '/library/cookies/',
  '/.config/gh/', '/github cli/', '/gcloud/', '/.password-store/', '/share/keyrings/', '/.config/code/user/', '/.copilot/',
  '/opera software/', '/.config/opera/', '/psreadline/', '/appdata/roaming/windsurf/', '/.config/windsurf/', '/application support/windsurf/',
  '/.config/ngrok/', '/.config/devin/',
];

/**
 * A plain explanation when the system won't let this server open a file or folder, or null for any other error.
 * macOS asks before a program may open Desktop, Documents or Downloads; if the student says no, Node only sees EPERM.
 */
export function explainFsError(e, target, { platform = process.platform, saving = false } = {}) {
  if (e?.code !== 'EPERM' && e?.code !== 'EACCES') return null;
  const where = saving ? `save into ${target}` : `open ${target}`;
  const fix = saving
    ? 'or pick another folder with CANVAS_DOWNLOAD_DIR. Nothing was saved.'
    : 'or move the file to a folder the app can use. Nothing was sent.';
  const message = platform === 'darwin'
    ? `macOS didn't let this server ${where}. To allow it, open System Settings → Privacy & Security → Files and Folders, find your AI app and turn on that folder (Desktop, Documents or Downloads), ${fix}`
    : `This server doesn't have permission to ${where}. Check the folder's permissions, ${fix}`;
  return new CanvasError(message, { code: 'BLOCKED' });
}

/** Default link to a saved file for apps on the same computer: a file:// resource link. */
export function localFileLink(abs, { name, mimeType, bytes } = {}) {
  return { type: 'resource_link', uri: pathToFileURL(abs).href, name: name || path.basename(abs), ...(mimeType ? { mimeType } : {}), ...(bytes ? { size: bytes } : {}), description: 'Saved on this computer' };
}
// Apps on the same computer can open a folder too; a remote link (see the Remote Edition) can only serve files.
localFileLink.folders = true;

export function createShared({ canvas, cfg, dates, fileLink = localFileLink, fetchImpl = fetch, privateDirs = [], downloadLimitBytes = DOWNLOAD_LIMIT_BYTES }) {
  /** Refuse a file that holds keys, sign-ins or this server's own settings. Files saved to the download folder are fine. */
  function assertNotPrivate(abs) {
    const real = realPath(abs);
    const saved = cfg.downloadDir ? realPath(cfg.downloadDir) : null;
    const settings = privateDirs.some((d) => isInside(realPath(d), real)) && !(saved && isInside(saved, real));
    const holdsToken = Boolean(cfg.tokenFile) && realPath(cfg.tokenFile) === real;
    const looksPrivate = (p) => PRIVATE_NAMES.test(path.basename(p)) || PRIVATE_FOLDERS.some((f) => p.replace(/\\/g, '/').toLowerCase().includes(f));
    if (settings || holdsToken || looksPrivate(abs) || looksPrivate(real)) {
      throw new CanvasError(`Refused: ${path.basename(abs)} looks like a private file (keys, sign-ins or this server's settings), so it won't be uploaded to Canvas. Nothing was sent.`, { code: 'BLOCKED' });
    }
  }

  /** The folder to save into: the download folder or a folder inside it, even after following links. */
  function downloadFolder(dest) {
    const root = cfg.downloadDir;
    try { fs.mkdirSync(root, { recursive: true }); } catch (e) { throw explainFsError(e, root, { saving: true }) || e; }
    const target = path.resolve(root, dest || '.');
    if (!isInside(root, target) || !isInside(realPath(root), realPath(target))) {
      throw new CanvasError(`Refused: files can only be saved in your download folder (${root}) or a folder inside it. To save somewhere else, change CANVAS_DOWNLOAD_DIR. Nothing was saved.`, { code: 'BLOCKED' });
    }
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  /** A local file that may leave this computer, or a readable refusal. */
  function uploadable(filePath) {
    const abs = path.resolve(filePath);
    try {
      fs.statSync(abs);
    } catch (e) {
      throw explainFsError(e, abs) || new CanvasError(`File not found on the computer running this server (${os.hostname()}): ${abs}`);
    }
    assertNotPrivate(abs);
    return abs;
  }

  /** What a person should see before a local file leaves this computer. The hash ties a confirmation to these exact bytes. */
  function filePreview(filePath) {
    const abs = uploadable(filePath);
    let bytes;
    try { bytes = fs.readFileSync(abs); } catch (e) { throw explainFsError(e, abs) || e; }
    return { file_path: abs, file_size_bytes: bytes.length, file_sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }

  /** Canvas file upload is a 3-step handshake: request slot -> POST to storage -> confirm. */
  async function uploadFile(endpoint, filePath, extra = {}) {
    const abs = uploadable(filePath);
    const stat = fs.statSync(abs);
    const name = path.basename(abs);
    // Says which step failed and on which host, never the full address: upload URLs carry signed parameters.
    const failedAt = (n, step, host, e) => new CanvasError(`Upload failed at step ${n} of 3 (${step} on ${host}): ${e.message}`, { status: e.status, code: e.code, attempts: e.attempts, host, step });

    // Nothing is submitted until the file is attached to a submission, so steps 1 and 2 are safe to repeat.
    let slot;
    try {
      slot = await canvas.post(endpoint, { name, size: stat.size, on_duplicate: 'rename', ...extra }, undefined, { repeatable: true });
    } catch (e) { throw failedAt(1, 'slot request', hostOf(cfg.base), e); }
    if (!slot?.upload_url) throw new CanvasError('Canvas did not return an upload URL. The assignment may not accept file uploads.');

    const bytes = fs.readFileSync(abs);
    const body = () => {
      const form = new FormData();
      for (const [k, v] of Object.entries(slot.upload_params || {})) form.append(k, String(v));
      form.append('file', new Blob([bytes]), name);
      return form;
    };
    const storageHost = hostOf(slot.upload_url);
    let up;
    try {
      up = await fetchWithRetry(fetchImpl, slot.upload_url, () => ({ method: 'POST', body: body(), redirect: 'follow' }), { base: cfg.base, timeoutMs: TRANSFER_TIMEOUT_MS });
    } catch (e) { throw failedAt(2, 'storage upload', storageHost, e); }
    if (!up.ok) throw failedAt(2, 'storage upload', storageHost, { message: `the storage server answered HTTP ${up.status}.`, status: up.status });

    let confirmed = null;
    let confirmError = null;
    try { confirmed = await up.json(); } catch { /* some backends 3xx to a confirm URL */ }
    // Canvas says where to confirm. canvas.raw() refuses anything off Canvas, so the token can't follow storage elsewhere.
    const confirmUrl = confirmed?.location || up.headers.get('location') || up.url;
    if (!confirmed?.id && confirmUrl) { try { confirmed = (await canvas.raw('GET', confirmUrl)).data; } catch (e) { confirmError = e; } }
    if (!confirmed?.id && confirmError) throw failedAt(3, 'confirm', hostOf(confirmUrl), confirmError);
    if (!confirmed?.id) throw new CanvasError('Upload completed but Canvas did not confirm a file ID.');
    return confirmed;
  }

  const HAND_IN = {
    online_text_entry: 'text', online_url: 'a website link', online_upload: 'a file', student_annotation: 'an annotated document',
    media_recording: 'audio or video', online_quiz: 'a quiz', discussion_topic: 'a discussion post', external_tool: 'work through another website', on_paper: 'paper', none: 'nothing online',
  };

  /**
   * What a person should see before work is handed in. Throws when Canvas would refuse it, or would take it without it
   * counting: Canvas checks file types only on its own page, so a wrong file would go through and look fine.
   */
  async function assignmentPreview(a, { type, files = [] } = {}) {
    const asg = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}`, { include: ['submission'] });
    const course = await canvas.get(`/courses/${a.course_id}`, null, { ttl: 600000 }).catch(() => null);
    const sub = asg.submission || {};
    const late = Boolean(asg.due_at) && new Date() > new Date(asg.due_at);
    const limit = asg.allowed_attempts > 0 ? asg.allowed_attempts + (sub.extra_attempts || 0) : null;
    const used = sub.attempt || 0;
    if (type) {
      const stop = (why) => new CanvasError(`"${asg.name}" ${why} Nothing was handed in.`, { code: 'BLOCKED' });
      const closed = asg.locked_for_user ?? Boolean(asg.lock_at && Date.parse(asg.lock_at) < Date.now());
      if (closed && asg.unlock_at && Date.parse(asg.unlock_at) > Date.now()) throw stop(`opens ${dates.friendly(asg.unlock_at)}.`);
      if (closed) throw stop(`is closed${asg.lock_at && Date.parse(asg.lock_at) < Date.now() ? `: it closed ${dates.friendly(asg.lock_at)}` : ''}. Ask your teacher whether they can reopen it.`);
      const types = asg.submission_types || [];
      if (types.length && !types.includes(type)) throw stop(`doesn't take ${HAND_IN[type]}. It takes ${types.map((t) => HAND_IN[t] || t).join(' or ')}.`);
      const allowed = (asg.allowed_extensions || []).map((x) => String(x).replace(/^\./, '').toLowerCase());
      const wrong = type === 'online_upload' && allowed.length ? files.filter((f) => !allowed.includes(path.extname(f).slice(1).toLowerCase())) : [];
      if (wrong.length) throw stop(`only takes ${allowed.join(', ')} files, and ${wrong.map((f) => path.basename(f)).join(', ')} isn't one.`);
      if (limit && used >= limit) throw stop(`has no attempts left (${used} of ${limit} used).`);
    }
    const watch = [
      late && `This is late: it was due ${dates.friendly(asg.due_at)}.`,
      type && asg.group_category_id && !asg.grade_group_students_individually && 'This hands it in for your whole group.',
      type && sub.submitted_at && `This replaces what you handed in ${dates.friendly(sub.submitted_at)} as your latest attempt.`,
      type && limit && used === limit - 1 && 'This is your last attempt.',
    ].filter(Boolean);
    return {
      watch_out: watch.length ? watch : undefined,
      course: course?.name, course_id: a.course_id, assignment: asg.name, assignment_id: asg.id,
      due_at: asg.due_at, due_local: dates.localize(asg.due_at), due_in: dates.relativeDue(asg.due_at),
      points_possible: asg.points_possible,
      attempts: limit ? `${used} of ${limit} used` : `${used} used, no limit`,
      attempts_used: used,
      already_submitted_at: sub.submitted_at || null,
      will_be_late: late,
    };
  }

  /** What Canvas has after handing in, read back from Canvas itself: something a student can show a teacher. */
  async function receipt(a, sent) {
    const s = await canvas.get(`/courses/${a.course_id}/assignments/${a.assignment_id}/submissions/self`, { include: ['submission_comments'] }, { ttl: 0 }).catch(() => null);
    const plain = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
    const got = s || sent || {};
    return {
      receipt: {
        handed_in: dates.localize(got.submitted_at), submitted_at: got.submitted_at, attempt: got.attempt, late: got.late,
        files: (got.attachments || []).map((f) => ({ name: f.display_name || f.filename, bytes: f.size })), url: got.url || undefined,
        note_to_teacher_arrived: a.comment && s ? (s.submission_comments || []).some((c) => plain(c.comment) === plain(a.comment)) : undefined,
      },
      checked: s ? 'Read back from Canvas after handing in.' : "Canvas took it, but reading it back failed. Check get_my_submission before handing in again.",
    };
  }

  async function activeCourses(max = 40) {
    return canvas.paginate('/courses', { enrollment_state: 'active', include: ['term', 'total_scores'] }, { max, ttl: 300000 });
  }

  const me = () => canvas.get('/users/self', null, { ttl: 3600000 });

  /**
   * For answers put together from several requests. read() runs one part: if Canvas refuses only that part, the answer
   * says so in could_not_check and goes on with `instead`. A problem that hits every part, such as a rejected token or
   * no connection, is thrown, because "nothing due" would be a wrong answer.
   */
  function parts() {
    const failed = new Set();
    return {
      async read(what, run, instead = null) {
        try { return await run(); } catch (e) {
          if (!e.status || e.code === 'TOKEN') throw e;
          failed.add(what);
          return instead;
        }
      },
      list: () => (failed.size ? [...failed] : undefined),
    };
  }

  // A discussion can have one date for the first post and another for the replies; the assignment itself then has none.
  const CHECKPOINTS = { reply_to_topic: 'first post', reply_to_entry: 'replies to classmates' };
  const checkpointDates = (asg) => (asg.checkpoints || []).filter((c) => c.due_at).map((c) => ({ part: CHECKPOINTS[c.tag] || c.name || c.tag, due: dates.friendly(c.due_at), due_at: c.due_at, points: c.points_possible ?? undefined }));

  /** A sentence when a course hides the numbers behind its grades, or undefined. Schools can switch that on per course. */
  const lettersOnly = (subs) => (subs.some((s) => s.grade && (s.score ?? null) === null) && !subs.some((s) => (s.score ?? null) !== null)
    ? 'This course shows letters instead of numbers, so points and averages are missing here.' : undefined);

  /** One To Do item in the same words for every tool. `open` means the student still has something to do. */
  function plannerItem(i) {
    const p = i.plannable || {};
    const s = i.submissions || {};
    const url = i.html_url && (/^https?:/i.test(i.html_url) ? i.html_url : `${cfg.base}${i.html_url}`);
    return {
      type: i.plannable_type, id: i.plannable_id, title: `${p.title || p.name || '(untitled)'}${CHECKPOINTS[p.sub_assignment_tag] ? ` (${CHECKPOINTS[p.sub_assignment_tag]})` : ''}`,
      course: i.context_name, course_id: i.course_id === undefined || i.course_id === null ? undefined : String(i.course_id),
      due_at: p.due_at || p.todo_date || undefined, points: p.points_possible ?? undefined, url: url || undefined,
      redo: Boolean(s.redo_request),
      open: Boolean(s.redo_request) || !(s.submitted || s.excused || s.graded || i.planner_override?.marked_complete),
      raw: i,
    };
  }

  /**
   * Work with a due date from now (or from the start of today) to the end of the day `days` from today, soonest first.
   * Canvas's own "incomplete" filter keeps excused and graded work, so `open` is checked here.
   */
  async function dueWork({ days, all = false, wholeToday = false, course_id: courseId, max = 300, ttl = 30000 }) {
    const today = dates.dayKey(Date.now());
    const items = await canvas.paginate('/planner/items', {
      ...dates.dayRange(today, addDays(today, days)), filter: all ? undefined : 'incomplete_items',
      context_codes: courseId ? [`course_${courseId}`] : undefined,
    }, { max, ttl });
    const names = new Map((await activeCourses().catch(() => [])).map((c) => [String(c.id), c.name]));
    return items.map(plannerItem).map((i) => ({ ...i, course: names.get(i.course_id) || i.course }))
      .filter((i) => i.due_at && (all || i.open) && (wholeToday || Date.parse(i.due_at) >= Date.now()))
      .sort((x, y) => Date.parse(x.due_at) - Date.parse(y.due_at));
  }

  /** Calendar events from your own calendar and your courses. Canvas reads at most 10 calendars a request. */
  async function calendarEvents({ from, to, type = 'event', courseIds, max = 500, ttl = 60000 }) {
    const ids = courseIds?.length ? courseIds : (await activeCourses()).map((c) => c.id);
    const codes = [...(courseIds?.length ? [] : [`user_${(await me()).id}`]), ...ids.map((id) => `course_${id}`)];
    const found = new Map();
    for (let i = 0; i < codes.length; i += 10) {
      for (const e of await canvas.paginate('/calendar_events', { type, ...dates.dayRange(from, to), context_codes: codes.slice(i, i + 10) }, { max, ttl })) found.set(String(e.id), e);
    }
    return [...found.values()].sort((x, y) => Date.parse(x.start_at || 0) - Date.parse(y.start_at || 0));
  }

  /** Announcements of several courses. Canvas refuses all of them if one course is closed, so then each is asked alone. */
  async function announcements(courses, { from, to, max = 60, ttl } = {}) {
    if (!courses.length) return { rows: [], refused: [] };
    const ask = (some) => canvas.paginate('/announcements', { context_codes: some.map((c) => `course_${c.id}`), ...dates.dayRange(from, to), active_only: true }, { max, ttl });
    try { return { rows: await ask(courses), refused: [] }; } catch (e) {
      if (![401, 403].includes(e.status) || e.code === 'TOKEN' || courses.length < 2) throw e;
    }
    const rows = [], refused = [];
    for (const c of courses) {
      try { rows.push(...await ask([c])); } catch (e) { if (!e.status || e.code === 'TOKEN') throw e; refused.push(c.name || `course ${c.id}`); }
    }
    return { rows: rows.sort((x, y) => Date.parse(y.posted_at || 0) - Date.parse(x.posted_at || 0)).slice(0, max), refused };
  }

  /**
   * Files of a course whose teacher hid the Files page, found where students still meet them: modules, pages,
   * assignments and the syllabus. Each part may be refused on its own, so this finds what it can and says so.
   */
  async function filesFromContent(courseId, { search_term: search, content_types: types, max = 200 } = {}) {
    const course = `/courses/${courseId}`;
    const list = (p, q) => canvas.paginate(`${course}/${p}`, q, { max: 300, ttl: 300000 }).catch((e) => { if (!e.status || e.code === 'TOKEN') throw e; return []; });
    const [modules, asgs, pages, about] = await Promise.all([
      list('modules', { include: ['items', 'content_details'], per_page: 50 }), list('assignments', { per_page: 100 }), list('pages', { include: ['body'], per_page: 50 }),
      canvas.get(course, { include: ['syllabus_body'] }, { ttl: 600000 }).catch(() => null),
    ]);
    const ids = new Set(modules.flatMap((m) => m.items || []).filter((i) => i.type === 'File').map((i) => String(i.content_id)));
    for (const html of [...asgs.map((x) => x.description), ...pages.map((x) => x.body), about?.syllabus_body]) for (const [, id] of String(html || '').matchAll(/\/files\/(\d+)/g)) ids.add(id);
    const found = [];
    const all = [...ids].slice(0, max);
    // A few at a time, so a big course isn't one long wait and Canvas isn't flooded.
    for (let i = 0; i < all.length; i += 8) found.push(...await Promise.all(all.slice(i, i + 8).map((id) => canvas.get(`/files/${id}`, null, { ttl: 300000 }).catch((e) => { if (!e.status || e.code === 'TOKEN') throw e; return null; }))));
    const files = found.filter((f) => f && (!search || String(f.display_name || f.filename).toLowerCase().includes(search.toLowerCase())) && (!types?.length || types.some((t) => String(f['content-type']).startsWith(t))));
    return { rows: files, note: `This course's Files page is hidden from students, so these are the files linked in its modules, pages, assignments and syllabus. There may be others.${ids.size > max ? ` Only the first ${max} links were followed.` : ''}` };
  }

  /** A course's files, wherever they can be found. `note` is set when the Files page is hidden. */
  async function courseFiles(courseId, query, max) {
    try { return { rows: await canvas.paginate(`/courses/${courseId}/files`, query, { max }), note: null }; } catch (e) {
      if (![401, 403].includes(e.status) || e.code === 'TOKEN') throw e;
      return filesFromContent(courseId, { ...query, max });
    }
  }

  /**
   * Fetch a file address Canvas gave us, with a timeout. Throws a readable error on failure. Only addresses on Canvas
   * get the token: files stored elsewhere carry their own signature, and that host has no business seeing the token.
   */
  async function fetchFile(url) {
    const onCanvas = canvas.isCanvasUrl(url);
    if (onCanvas) refuseBlocked('GET', url);
    const headers = onCanvas ? { Authorization: `Bearer ${cfg.token}` } : {};
    const res = await fetchWithRetry(fetchImpl, url, () => ({ headers }), { base: cfg.base, timeoutMs: TRANSFER_TIMEOUT_MS });
    if (!res.ok) throw new CanvasError(`Download failed (HTTP ${res.status}). The file may be locked, deleted, or no longer shared with you.`);
    return res;
  }

  /**
   * Download a Canvas file URL (sent with the token) into `dir`, or save `text` there instead.
   * Returns where it went plus a link the app can open.
   */
  async function saveDownload({ url, text, dir = cfg.downloadDir, name, contentType }) {
    const folder = downloadFolder(dir);
    let dest;
    let bytes;
    if (text !== undefined) {
      const data = Buffer.from(text);
      dest = writeNew(folder, safeFileName(name), data);
      bytes = data.length;
    } else {
      // Streamed to disk, so a big file never has to fit in memory.
      ({ dest, bytes } = await streamToFolder(await fetchFile(url), folder, safeFileName(name), downloadLimitBytes));
    }
    return { saved_to: dest, bytes, link: fileLink(dest, { name: path.basename(dest), mimeType: contentType, bytes }) };
  }

  /** A Canvas file's bytes in memory, for reading its text. Never more than `max`, whatever Canvas says its size is. */
  async function readFile(url, max, what) {
    return readLimited(await fetchFile(url), max, what);
  }

  /** A link to a folder of saved files, where the app can open folders (same computer only); otherwise null. */
  const folderLink = (dir, name) => (fileLink.folders ? { type: 'resource_link', uri: pathToFileURL(dir).href, name, description: 'Folder on this computer' } : null);

  return { uploadFile, filePreview, assignmentPreview, receipt, activeCourses, me, parts, checkpointDates, lettersOnly, plannerItem, dueWork, calendarEvents, announcements, filesFromContent, courseFiles, fetchFile, readFile, saveDownload, downloadFolder, folderLink };
}
