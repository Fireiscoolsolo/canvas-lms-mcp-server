// Tool registration shared by every tool file: which tools are on, their hints for the AI app, confirmation of
// actions other people see, progress updates, paging of long lists and the token-expiry heads-up.
import crypto from 'node:crypto';
import { z } from 'zod';
import { ElicitResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOL_DOCS, documentParams, titleFor } from './tool-docs.js';
import { CanvasError, callContext, checkStopped, hideAddresses } from './canvas-client.js';
import { ok, fail, pick, omitEmpty, addLocalDates, pageOf, capText, trimToFit, DEFAULT_PAGE_SIZE } from './format.js';
import { applyFence, fenceComments, fenceProse, findByName } from './text.js';
import { profileById, profileChoices } from './profiles.js';

/** The curated subset served when CANVAS_PROFILE=core. The list itself lives in core/profiles.js. */
export const CORE_TOOLS = new Set(profileById('core').tools);

// Always available, whatever CANVAS_TOOLS says, so the assistant can still find tools and diagnose problems.
const ALWAYS = new Set(['search_tools', 'test_connection', 'get_server_config']);

// IDs go straight into request paths, so one of these characters would point a harmless tool at a different endpoint.
// Canvas's own forms (self, sis_course_id:BIO-101, 1234~5678, hex:...) don't need them.
const UNSAFE_ID = /[/\\?#%\u0000-\u001f\u007f]|^\.{1,2}$/;
const unsafeId = (args) => Object.keys(args).find((k) => (k === 'id' || /_ids?$/.test(k)) && [].concat(args[k]).some((v) => typeof v === 'string' && UNSAFE_ID.test(v)));

// Every other form of course ID is a number, or says what it is: self, 1234~5678, sis_course_id:BIO-101, hex:sis_….
const COURSE_ID = /^(\d+(~\d+)?|self|(hex:)?(sis_\w+_id|lti_\w+|uuid):.+)$/;

// Tools whose answers are long on purpose. Claude Code cuts an answer near 25,000 tokens unless a tool says otherwise.
const LONG_ANSWERS = new Set(['read_course_file', 'read_module', 'get_page_content', 'get_syllabus', 'get_media_captions', 'get_assignment', 'assignment_brief', 'get_full_topic_view', 'recent_feedback']);

const TOKEN_MINUTES = 5;

// Facts about the target a confirmation is tied to. If one changes after the preview, the preview no longer says what would happen.
const TARGET_STATE = ['assignment_id', 'due_at', 'allowed_attempts', 'attempts_used', 'already_submitted_at', 'file_size_bytes', 'file_sha256', 'updated_at', 'last_message_at', 'start_at', 'end_at', 'files'];

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const digest = (v) => crypto.createHash('sha256').update(JSON.stringify(sorted(v))).digest();

const DESTRUCTIVE = /^(delete|remove|leave|cancel)_/;
const IDEMPOTENT = /^(mark_|set_|star_|unstar_|subscribe_|unsubscribe_|update_|add_favorite_|remove_favorite_|reset_|dismiss_|delete_|remove_)/;

/** MCP tool hints. Apps use them to decide which tools can run without asking the user first. */
export function annotationsFor({ name, write, confirm, offline, local }) {
  const reads = !write && !local;
  return {
    readOnlyHint: reads,
    destructiveHint: Boolean(write && !local && (confirm || DESTRUCTIVE.test(name))),
    // The defaults (not idempotent, open world) aren't repeated, and a tool that only reads needs no idempotent hint.
    ...(!reads && (local || IDEMPOTENT.test(name)) ? { idempotentHint: true } : {}),
    ...(offline ? { openWorldHint: false } : {}),
  };
}

const SHOWN_CHARS = 6000;
const SHOWN_END = 500;
/** The whole text, or its start and its end with a count of what is missing. The end matters: planted text would sit there. */
const shorten = (s) => (s.length <= SHOWN_CHARS ? s : `${s.slice(0, SHOWN_CHARS - SHOWN_END)}\n[… ${(s.length - SHOWN_CHARS).toLocaleString('en-US')} more characters not shown here. It ends with:]\n${s.slice(-SHOWN_END)}`);

/** A readable summary of a preview for the app's confirmation dialog. */
export function confirmMessage(name, preview) {
  const lines = [`${preview?.action ? String(preview.action) : titleFor(name)}?`, ''];
  for (const [k, v] of Object.entries(preview || {})) {
    if (k === 'action' || v === null || v === undefined || v === '') continue;
    const shown = Array.isArray(v)
      ? v.map((x) => (x && typeof x === 'object' ? x.resolved_name || x.name || x.title || JSON.stringify(x) : x)).join(', ')
      : typeof v === 'object' ? Object.entries(v).filter(([, x]) => x !== null && x !== undefined && x !== '').map(([n, x]) => `${n.replace(/_/g, ' ')} ${typeof x === 'object' ? JSON.stringify(x) : x}`).join(', ') : String(v);
    if (shown) lines.push(`${k.replace(/_/g, ' ')}: ${shorten(shown)}`);
  }
  return lines.join('\n');
}

/** How long a tool that only reads may run. Longer than the 15 minutes a confirmation question waits for an answer. */
export const TOOL_TIMEOUT_MS = 20 * 60000;

export function createRegistry({ server, canvas, cfg, dates, elicitation = true, listCourses = async () => [], notice = () => null, missingTokenHelp = '', log = () => {}, onFailure = () => {}, toolTimeoutMs = TOOL_TIMEOUT_MS, changeLog = null }) {
  const registry = [];
  const known = new Set();
  let skipped = 0;

  /** Failures go in the log too, so they can still be traced after the chat is gone. Hosts only, never full addresses. */
  function logFailure(name, e) {
    onFailure({ at: new Date().toISOString(), tool: name, status: e.status, code: e.code });
    const facts = Object.entries({ step: e.step, host: e.host, code: e.code, attempts: e.attempts })
      .filter(([, v]) => v).map(([k, v]) => `${k}=${/\s/.test(v) ? `"${v}"` : v}`);
    log(`${new Date().toISOString()} tool failed: ${[name, ...facts].join(' ')}: ${hideAddresses(e.message).replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  const ID = z.string().describe('Canvas ID (numeric string)');
  const COURSE = z.string().describe('Canvas course ID');
  const LIMIT = z.number().int().positive().optional().describe('Max items to return');
  const PAGE = z.number().int().positive().optional().describe('Page of results');

  const SWITCH = `set CANVAS_PROFILE to one name or number (${profileChoices()}) where this server's settings are (the AI app's Canvas settings, or .env for the Remote server), then restart the AI app (for Remote: canvas-lms-mcp-remote restart)`;

  // Every tool the settings leave out, with the reason, so search_tools can say what is switched off and how to turn it on.
  const leftOut = [];

  /** Why a tool is switched off: 'profile', 'writes' and 'personal' (CANVAS_ALLOW_WRITES), 'disabled' (CANVAS_DISABLE_TOOLS), 'filter' (CANVAS_TOOLS), or null. */
  function whyOff(name, group, write, confirm) {
    if (cfg.profileTools && !cfg.profileTools.has(name)) return 'profile';
    if (write && !cfg.allowWrites) return cfg.writesSetting ? 'profile' : 'writes';
    if (write && confirm && cfg.personalOnly) return 'personal';
    if (cfg.disabled.has(name) || cfg.disabled.has(group)) return 'disabled';
    if (cfg.tools && !ALWAYS.has(name) && !cfg.tools.has(name) && !cfg.tools.has(group)) return 'filter';
    return null;
  }

  /** One plain sentence on how to turn on what the given reasons switched off. */
  const howToSwitch = (reasons) => [
    reasons.has('profile') && `The ${cfg.profileTitle} profile leaves some tools out: to turn them on, ${SWITCH}.`,
    reasons.has('writes') && 'CANVAS_ALLOW_WRITES=false turns off every tool that changes Canvas.',
    reasons.has('personal') && 'CANVAS_ALLOW_WRITES=personal turns off every change other people can see.',
    reasons.has('disabled') && 'CANVAS_DISABLE_TOOLS leaves some out.',
    reasons.has('filter') && 'CANVAS_TOOLS only turns on the groups and tools it names.',
  ].filter(Boolean).join(' ');

  /** What to answer when the AI calls a tool that is switched off, or null when there is no such tool. */
  function switchedOff(name) {
    const t = leftOut.find((x) => x.name === name);
    return t ? fail(`${name} is switched off, so nothing was done. ${howToSwitch(new Set([t.why]))} Canvas can do this; only this server's settings say no.`) : null;
  }

  // Small models send IDs as numbers and numbers as text. A number too big to be exact is left alone, so it is refused.
  const shapes = new Map();
  const bare = (s) => { let t = s; while (t?.def?.innerType) t = t.def.innerType; return t?.def; };
  function likeSchema(def, v) {
    if (def?.type === 'string' && Number.isSafeInteger(v)) return String(v);
    if (def?.type === 'number' && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
    if (def?.type === 'boolean' && /^(true|false)$/i.test(v)) return String(v).toLowerCase() === 'true';
    if (def?.type === 'array' && Array.isArray(v)) return v.map((x) => likeSchema(bare(def.element), x));
    return v;
  }
  const fitArguments = (name, args) => Object.fromEntries(Object.entries(args || {}).map(([k, v]) => [k, likeSchema(bare(shapes.get(name)?.[k]), v)]));

  /** The same text without the sentences that send the AI to a tool that is switched off. */
  function onlyKnown(description) {
    const off = new Set(leftOut.map((t) => t.name));
    const kept = String(description).split(/(?<=[.;!?])\s+/).filter((s) => !(s.match(/\b[a-z]+(?:_[a-z]+)+\b/g) || []).some((w) => off.has(w)));
    // One sentence that is all about such a tool keeps its start: "Submission ID, from get_my_submission" is still a submission ID.
    return kept.length ? kept.join(' ').replace(/;$/, '.') : `${description.replace(/[,(\s]*\b(returned by|from|such as)\b.*$/s, '')}.`;
  }

  function setupProblem() {
    if (cfg.settingsProblem) return cfg.settingsProblem;
    if (cfg.tokenError) return cfg.tokenError;
    if (!cfg.token) return `CANVAS_API_TOKEN is not set. ${missingTokenHelp}`.trim();
    if (!cfg.api) return 'CANVAS_BASE_URL is not set. Example: https://yourschool.instructure.com';
    return null;
  }

  /**
   * Course names the user or the AI wrote where Canvas wants a number, replaced by the ID, so nobody has to look it up
   * or guess. A name that fits no course, or several, stops here: the wrong course is worse than one more question.
   */
  async function nameCourses(args) {
    const said = [];
    const one = async (v) => {
      if (typeof v !== 'string' || !v.trim() || COURSE_ID.test(v.trim())) return v;
      const courses = await listCourses();
      const found = findByName(courses, v, (c) => [c.name, c.course_code]);
      const list = (cs) => cs.map((c) => `${c.name || c.course_code} (${c.id})`).join(', ');
      if (found.length > 1) throw new CanvasError(`"${v}" fits several courses: ${list(found)}. Ask which one is meant, or use its course ID. Nothing was sent.`, { code: 'NAME' });
      if (!found.length) throw new CanvasError(`No active course is called "${v}". Your active courses: ${list(courses) || 'none'}. For a finished course, get its ID from list_courses with include_concluded. Nothing was sent.`, { code: 'NAME' });
      said.push(`"${v}" is ${found[0].name || found[0].course_code} (course_id ${found[0].id}).`);
      return String(found[0].id);
    };
    if (args.course_id !== undefined) args.course_id = await one(args.course_id);
    if (Array.isArray(args.course_ids)) for (const [i, v] of args.course_ids.entries()) args.course_ids[i] = await one(v);
    return said.join(' ');
  }

  /** progress(done, total, message) reports to the app when it asked for progress, and does nothing otherwise. */
  function progressFor(extra) {
    const token = extra?._meta?.progressToken;
    if (token === undefined || typeof extra.sendNotification !== 'function') return () => {};
    return (progress, total, message) => extra.sendNotification({
      method: 'notifications/progress',
      params: { progressToken: token, progress, ...(total ? { total } : {}), ...(message ? { message } : {}) },
    }).catch(() => {});
  }

  /**
   * Ask the user to confirm through the app itself (MCP elicitation) when the app supports it.
   * Returns 'accept', 'decline', 'unanswered', or 'unsupported' for an app that has no such question (the caller then
   * falls back to the preview and one-time token). An app that can ask but failed, or got no answer, is never
   * 'unsupported': that would hand the decision to the AI.
   */
  async function askToConfirm(name, preview, extra) {
    if (!elicitation || !server.server.getClientCapabilities()?.elicitation) return 'unsupported';
    const params = {
      message: confirmMessage(name, preview),
      requestedSchema: { type: 'object', properties: {} }, // nothing to fill in: the app's own Accept button is the yes
    };
    try {
      const send = typeof extra?.sendRequest === 'function'
        ? (req, opts) => extra.sendRequest(req, ElicitResultSchema, opts)
        : (req, opts) => server.server.request(req, ElicitResultSchema, opts);
      const r = await send({ method: 'elicitation/create', params }, { timeout: 15 * 60000, signal: extra?.signal });
      return r.action === 'accept' && r.content?.confirm !== false ? 'accept' : 'decline';
    } catch (e) {
      return e?.code === -32601 ? 'unsupported' : 'unanswered'; // -32601: the app doesn't know this kind of question
    }
  }

  // One-time tokens, in memory only. One per tool and exact request, so a fresh preview replaces the last one.
  const pending = new Map();

  function issueToken(key, state) {
    const now = Date.now();
    for (const [k, held] of pending) if (held.expires < now) pending.delete(k);
    const token = crypto.randomBytes(16).toString('base64url');
    pending.set(key, { token, state, expires: now + TOKEN_MINUTES * 60000 });
    return token;
  }

  /** 'ok' uses the token up. The check and the delete happen together, so two racing calls can't both pass. */
  function redeem(key, token, state) {
    const held = pending.get(key);
    if (!held || held.expires < Date.now() || !crypto.timingSafeEqual(digest(String(token)), digest(held.token))) return 'mismatch';
    pending.delete(key);
    return held.state === state ? 'ok' : 'changed';
  }

  const HEADINGS = {
    preview: 'DRY RUN. Nothing was sent to Canvas.\nThis action is visible to other people or can\'t be fully undone.',
    mismatch: 'That confirmation didn\'t work, so nothing was sent to Canvas: it was already used, it expired, or the request changed.',
    changed: 'This changed after the preview, so nothing was sent to Canvas. Check the new details below.',
  };

  /**
   * Run a tool that needs a person's yes. An app that can ask always does, whatever the arguments say. Otherwise the
   * preview comes back with a one-time token. The model sees that token, so it proves the request wasn't changed after
   * the preview, not that a person agreed: that still rests on the model showing the preview and on the app's own approval.
   */
  async function confirmThenRun(name, handler, showPreview, args, extra, io, track = {}) {
    const { confirm: _confirm, confirm_token: token, ...request } = args;
    if (token) canvas.cache.clear(); // the check below must see Canvas as it is now
    const details = { ...(track.course ? { course: track.course } : {}), ...((typeof showPreview === 'function' ? await showPreview(request, io) : null) || request) };
    const run = async () => {
      checkStopped(extra?.signal); // a yes that arrives after the call was stopped must not send anything
      return finish(await handler({ ...request, confirm: true }, io));
    };
    const answer = await askToConfirm(name, details, extra);
    if (answer !== 'unsupported') track.confirmed_by = 'asked in the app';
    if (answer === 'accept') return run();
    if (answer === 'unanswered') { track.outcome = 'cancelled'; return ok(details, 'No answer came back from the question in the app, so nothing was sent to Canvas. Tell the user, and only try again if they ask for it.'); }
    if (answer === 'decline') { track.outcome = 'cancelled'; return ok(details, 'Cancelled. Nothing was sent to Canvas.'); }
    track.confirmed_by = 'preview and one-time token';
    const key = `${name}:${digest(request).toString('hex')}`;
    const state = digest(pick(details, TARGET_STATE)).toString('hex');
    const outcome = args.confirm === true && token ? redeem(key, token, state) : 'preview';
    if (outcome === 'ok') return run();
    track.outcome = outcome === 'preview' ? 'preview' : 'refused';
    return ok(details, `${HEADINGS[outcome]}\nShow these details to the user and ask whether to go ahead. If they say yes, call ${name} again with the same arguments, confirm=true and confirm_token="${issueToken(key, state)}". It works once, for exactly this request, for ${TOKEN_MINUTES} minutes.`);
  }

  function addAbove(result, line) {
    const first = result?.content?.[0];
    if (line && first?.type === 'text') first.text = `${line}\n\n${first.text}`;
    return result;
  }

  /** Say which arguments did nothing, or a list asked for with a filter that doesn't exist would pass for a filtered one. */
  const noteIgnored = (result, name, ignored) => addAbove(result, ignored.length && `Heads-up: ${name} has no ${ignored.map((k) => JSON.stringify(k.slice(0, 40))).join(' or ')}, so that was ignored and this answer isn't filtered by it.`);

  /** An error may quote the request, and the request carries the token. */
  const failSafely = (message) => fail(cfg.token ? String(message).split(cfg.token).join('[your token]') : message);

  function finish(result) {
    const first = result?.content?.[0];
    if (first?.type === 'text') {
      first.text = capText(first.text, cfg.maxChars);
      if (result.structuredContent !== undefined) {
        const { value, cut } = trimToFit(result.structuredContent, cfg.maxChars);
        if (cut) {
          result.structuredContent = value;
          first.text = `${first.text}\n\n[The structured copy of this answer was shortened to fit: ${cut}. Ask for fewer to see them all.]`;
        }
      }
      const cuts = callContext.getStore()?.cut || [];
      const lists = cuts.length && !result.isError
        ? `Heads-up: Canvas had more than this server reads in one go, so ${[...new Set(cuts.map((c) => `${c.path.replace(/\?.*$/, '').replace(/\d+/g, 'N')} stopped at ${c.count} items`))].join('; ')}. Totals and lists here may be incomplete. Narrow the request, such as one course or a shorter date range, to see the rest.`
        : null;
      const heads = [lists, result.isError ? null : notice()].filter(Boolean).join('\n\n');
      if (heads) first.text = `${heads}\n\n${first.text}`;
    }
    return result;
  }

  /**
   * Register a tool.
   *   name, description, schema (zod raw shape), handler(args, { progress, signal }), group
   *   write   - changes something (removed when CANVAS_ALLOW_WRITES=false)
   *   confirm - visible to others or irreversible: asks the user first, or needs a preview and its one-time token.
   *             A function decides per call, for a tool that only sometimes changes something
   *   preview - async (args) => what the user should see before saying yes. Also read from handler.preview
   *   offline - never calls Canvas, so it works before the token is set
   *   local   - only writes files on this computer (downloads), never changes Canvas
   *   summary - true when `description` is the final wording, so tool-docs.js doesn't replace it
   *   output  - zod shape of the structured result; the handler must then return ok(..., { structured })
   */
  function tool({ name, description, schema = {}, handler, preview, write = false, confirm = false, group = '', offline = false, local = false, output, summary }) {
    known.add(name);
    if (group) known.add(group);
    const doc = summary ? {} : TOOL_DOCS[name] || {};
    if (doc.description && description) throw new Error(`${name} is described twice. Keep the text in tool-docs.js.`);
    const why = whyOff(name, group, write, confirm);
    if (why) {
      skipped++;
      leftOut.push({ name, group, write, confirm: Boolean(confirm), description: doc.description || description, why });
      return;
    }

    if (doc.description) description = doc.description;
    let shape = documentParams(schema, doc.params);
    let desc = description;
    const gated = typeof confirm === 'function' ? confirm : () => confirm;
    if (confirm) {
      shape = {
        ...shape,
        confirm: z.boolean().optional().describe('Set to true together with confirm_token to carry out a request you already previewed.'),
        confirm_token: z.string().optional().describe('The one-time token from the preview. Only use it after the user has said yes.'),
      };
      desc = `${description} [NEEDS CONFIRMATION: call it once for a preview and a confirm_token, show the preview to the user, and only if they say yes call it again with the same arguments, confirm=true and that confirm_token. Apps that can ask the user directly show a confirmation instead.]`;
    }

    shapes.set(name, shape);
    server.registerTool(name, {
      title: titleFor(name),
      description: desc,
      inputSchema: z.object(shape).passthrough(), // unknown arguments are kept only to say that they did nothing
      ...(output ? { outputSchema: output } : {}),
      ...(LONG_ANSWERS.has(name) ? { _meta: { 'anthropic/maxResultSizeChars': Math.min(cfg.maxChars, 500000) } } : {}),
      annotations: { ...annotationsFor({ name, write, confirm, offline, local }), ...doc.annotations },
    }, async (given = {}, extra = {}) => {
      const args = Object.fromEntries(Object.entries(given).filter(([k]) => Object.hasOwn(shape, k)));
      const ignored = Object.keys(given).filter((k) => !Object.hasOwn(shape, k)).slice(0, 5);
      // How this call was confirmed and how it ended, for the change log. 'preview' and 'skip' changed nothing.
      const asks = Boolean(gated(args));
      const track = { outcome: null, confirmed_by: asks ? null : 'not needed' };
      const changes = write || asks;
      const recorded = (result) => {
        if (changeLog && changes && !['preview', 'skip'].includes(track.outcome)) {
          changeLog.record({ tool: name, outcome: track.outcome || (result?.isError ? 'failed' : 'done'), confirmed_by: track.confirmed_by || 'not asked', args });
        }
        return noteIgnored(result, name, ignored);
      };
      const run = async (signal) => {
        try {
          const bad = unsafeId(args);
          if (bad) { track.outcome = 'refused'; return fail(`Refused: ${bad} isn't a Canvas ID, because IDs can't contain / \\ ? # or %. Nothing was sent.`); }
          if (!offline) {
            const problem = setupProblem();
            if (problem) { track.outcome = 'skip'; return fail(problem); }
            track.course = await nameCourses(args);
          }
          const io = { progress: progressFor(extra), signal };
          return addAbove(asks ? await confirmThenRun(name, handler, preview || handler.preview, args, extra, io, track) : finish(await handler(args, io)), track.course);
        } catch (e) {
          if (e?.code === 'BLOCKED') track.outcome = 'refused';
          if (e?.code === 'NAME') track.outcome = 'skip';
          else if (e?.code !== 'STOPPED') logFailure(name, e);
          if (e instanceof CanvasError) return failSafely(e.message);
          return failSafely(`${name} failed: ${e.message}`);
        }
      };
      // A change to Canvas always runs to the end, so it never stops between its steps.
      if (write) return recorded(await callContext.run({ cut: [] }, () => run(extra.signal)));
      // Anything else stops asking Canvas when the app gives up on it, or once it has run too long.
      const stop = new AbortController();
      const cancel = () => stop.abort();
      if (extra.signal?.aborted) cancel();
      else extra.signal?.addEventListener?.('abort', cancel, { once: true });
      let timer;
      const ceiling = new Promise((resolve) => {
        timer = setTimeout(() => {
          cancel();
          resolve(fail(`${name} was stopped after ${Math.round(toolTimeoutMs / 60000) || 1} minute(s), because it was taking too long. Try a smaller request, such as one course or a shorter date range.`));
        }, toolTimeoutMs);
        timer.unref?.();
      });
      const work = callContext.run({ signal: stop.signal, cut: [] }, () => run(stop.signal));
      try {
        return recorded(await Promise.race([work, ceiling]));
      } finally {
        clearTimeout(timer);
        extra.signal?.removeEventListener?.('abort', cancel);
      }
    });
    registry.push({ name, group, write, confirm: Boolean(confirm), description });
  }

  /**
   * Shorthand for a plain GET tool. Paginated tools show one page at a time (limit items, default 50) and say when
   * there is more. also(args) can add a sentence above the list, and instead(args) => { rows, note } answers when Canvas refuses the list. map(row) trims or adds to a record before the fields are picked. Text other people wrote (fenceFields, comments) is fenced; timestamps get readable companions.
   */
  function get({ name, description, path: pathFn, schema = {}, params, paginate = false, max = 200, fields, map, fenceFields, comments = false, ttl, group, also, instead }) {
    const shape = paginate ? { ...schema, limit: schema.limit || LIMIT, page: PAGE } : schema;
    tool({
      name, description, schema: shape, group,
      handler: async (a) => {
        const p = typeof pathFn === 'function' ? pathFn(a) : pathFn;
        const q = typeof params === 'function' ? params(a) : params;
        let data;
        let note = null;
        if (paginate) {
          const size = Math.min(a.limit || Math.min(max, DEFAULT_PAGE_SIZE), 500);
          const page = a.page || 1;
          let why = null;
          const all = await canvas.paginate(p, q, { max: page * size + 1, ttl, quiet: true }).catch(async (e) => {
            if (!instead || ![401, 403].includes(e.status) || e.code === 'TOKEN') throw e;
            const found = await instead(a);
            why = found.note;
            return found.rows;
          });
          ({ rows: data, note } = pageOf(all, { page, size }));
          note = [why, note].filter(Boolean).join('\n') || null;
        } else {
          data = await canvas.get(p, q, { ttl });
        }
        if (also) note = [await also(a), note].filter(Boolean).join('\n') || null;
        if (map) data = Array.isArray(data) ? data.map(map) : map(data);
        if (fields) data = pick(data, fields);
        if (fenceFields) data = applyFence(data, fenceFields, name);
        if (comments) data = fenceComments(data, `${name.replace(/_/g, ' ')}`);
        // Everything here came straight from Canvas, so any prose left at any depth is someone else's text.
        data = fenceProse(data, name.replace(/_/g, ' '));
        return ok(omitEmpty(addLocalDates(data, dates.friendly)), note);
      },
    });
  }

  /** Names in CANVAS_TOOLS and CANVAS_DISABLE_TOOLS that match no tool or group, so they did nothing. */
  const unknownNames = () => [...cfg.disabled, ...(cfg.tools || [])].filter((n) => !known.has(n));

  /** Every tool this server has, on or off. Profile tool counts come from this, so they don't depend on other settings. */
  const catalog = () => [...registry, ...leftOut];

  return { tool, get, registry, leftOut, howToSwitch, SWITCH, switchedOff, fitArguments, onlyKnown, setupProblem, catalog, skipped: () => skipped, unknownNames, ID, COURSE, LIMIT, PAGE };
}
