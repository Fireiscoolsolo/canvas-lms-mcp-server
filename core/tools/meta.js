// Meta. Registered by core/index.js; ctx carries the shared client, helpers and config.
import { z } from 'zod';
import { PROFILES, profileIncludes } from '../profiles.js';

// What students say, and the words the tools use for it.
const SAME = { turn: ['submit'], hand: ['submit'], homework: ['assignment'], work: ['assignment', 'submission'], late: ['missing', 'overdue'], email: ['message'], mail: ['message'], message: ['conversation'], teacher: ['message', 'instructor'], project: ['group'], pdf: ['file'], score: ['grade'], mark: ['grade'], test: ['quiz'], exam: ['quiz'], class: ['course'] };
const SMALL_WORDS = new Set(['a', 'an', 'the', 'to', 'in', 'on', 'of', 'for', 'my', 'me', 'i', 'and', 'or', 'is', 'do', 'how', 'what', 'with', 'from', 'all', 'it']);
const wordsOf = (s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The tools that match most of the words in `q`, in any order, best first. A word in a tool's name counts for more. */
function rankTools(tools, q) {
  if (!q) return tools;
  const wanted = wordsOf(q).filter((w) => !SMALL_WORDS.has(w)).map((w) => { const stem = w.length > 3 ? w.replace(/s$/, '') : w; return { stem, same: SAME[stem] || [] }; });
  const scored = tools.map((t) => {
    const name = wordsOf(t.name.replace(/_/g, ' '));
    const about = wordsOf(t.description);
    const has = (words, stem) => words.some((w) => w.startsWith(stem));
    let hits = 0;
    let points = t.name === q ? 100 : t.name.includes(q) ? 20 : 0;
    for (const { stem, same } of wanted) {
      const worth = has(name, stem) ? 5 : same.some((s) => has(name, s)) ? 4 : has(about, stem) ? 2 : same.some((s) => has(about, s)) ? 1 : 0;
      if (worth) hits++;
      points += worth;
    }
    return { t, hits: points >= 20 ? Math.max(hits, wanted.length) : hits, points };
  });
  const most = Math.max(0, ...scored.map((s) => s.hits));
  return most ? scored.filter((s) => s.hits === most).sort((x, y) => y.points - x.points).map((s) => s.t) : [];
}

export default function register(ctx) {
  const { tool, canvas, ok, fail, TOKEN, BASE, API, ALLOW_WRITES, PROFILE, TZ, CACHE_TTL, DOWNLOAD_DIR, SERVER_NAME, SERVER_VERSION, registry, leftOut, howToSwitch, SWITCH, catalog, skipped, unknownNames, tokenWatch, localize, cfg, state, elicitation, changeLog } = ctx;

  const O = 'meta';

  const inProfiles = (t) => PROFILES.filter((p) => profileIncludes(p, t)).map((p) => p.id);
  const profileFacts = { profile: PROFILE, profile_number: cfg.profileNumber, profile_title: cfg.profileTitle };
  // Raw changes can be anything, so "only what I alone see" can't be promised for them.
  const canChange = ALLOW_WRITES && !cfg.personalOnly;
  const writesOffBecause = () => (cfg.personalOnly ? 'CANVAS_ALLOW_WRITES is personal: only changes nobody else sees are on' : ALLOW_WRITES ? undefined
    : cfg.writesSetting ? `the ${cfg.profileTitle} profile only reads` : 'CANVAS_ALLOW_WRITES is false');

  tool({
    name: 'raw_canvas_request', group: O,
    description: 'Escape hatch: call almost any Canvas API endpoint directly, including anything this server does not wrap. GET needs no confirmation; POST/PUT/DELETE are gated by CANVAS_ALLOW_WRITES and need confirmation.',
    ...(canChange ? { confirm: (a) => a.method !== 'GET' } : { summary: true, description: 'Read any Canvas REST API address the other tools don\'t cover. Read-only: changes are switched off in this server\'s settings. Requests only go to your Canvas, inside /api/v1.' }),
    preview: async (a) => {
      canvas.check(a.method, a.path, a.params);
      return { action: `${a.method} ${a.path}`, method: a.method, path: a.path, params: a.params, body: a.body };
    },
    schema: {
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).describe('HTTP method'),
      path: z.string().describe("API path after /api/v1, e.g. '/users/self/enrollments'"),
      params: z.record(z.string(), z.any()).optional().describe('Query parameters'),
      body: z.record(z.string(), z.any()).optional().describe('JSON body for POST/PUT'),
      paginate: z.boolean().optional().describe('Follow Link headers and collect all pages (GET only)'),
      max_items: z.number().int().positive().optional(),
    },
    handler: async (a) => {
      const m = a.method.toUpperCase();
      canvas.check(m, a.path, a.params);
      if (m !== 'GET' && !canChange) {
        return fail(cfg.personalOnly ? 'CANVAS_ALLOW_WRITES=personal leaves out direct changes, because others could see them. Set it to true to use them.' : cfg.writesSetting
          ? `Write methods are off because the ${cfg.profileTitle} profile (CANVAS_PROFILE=${PROFILE}) only reads. Pick a profile that can make changes to use them.`
          : 'Write methods are disabled. Set CANVAS_ALLOW_WRITES=true to enable.');
      }
      if (m === 'GET') {
        const data = a.paginate ? await canvas.paginate(a.path, a.params, { max: a.max_items || 200, ttl: 0 }) : await canvas.get(a.path, a.params, { ttl: 0 });
        return ok(data);
      }
      const data = m === 'POST' ? await canvas.post(a.path, a.body, a.params)
        : m === 'PUT' ? await canvas.put(a.path, a.body, a.params)
        : await canvas.del(a.path, a.params);
      return ok(data);
    },
  });

  tool({
    name: 'search_tools', group: O, offline: true,
    description: 'Search the tools this server exposes by keyword. Useful because the tool surface is large.',
    schema: { query: z.string().optional(), group: z.string().optional() },
    handler: async (a) => {
      const q = (a.query || '').trim().toLowerCase();
      const inGroup = (t) => !a.group || t.group === a.group;
      const rows = rankTools(registry.filter(inGroup), q);
      // Only a real search lists what is switched off: a list of everything would be mostly tools that aren't there.
      const off = q || a.group ? rankTools(leftOut.filter(inGroup), q) : [];
      const shown = a.group ? rows : q ? rows.slice(0, 15) : [];
      return ok({
        total_registered: registry.length, matches: rows.length,
        profile: { id: PROFILE, number: cfg.profileNumber, title: cfg.profileTitle },
        groups: q || a.group ? undefined : [...new Set(registry.map((t) => t.group))].map((g) => ({ group: g, tools: registry.filter((t) => t.group === g).length })),
        next: q || a.group ? undefined : 'Search with a few words (query), or name a group to see all its tools.',
        tools: q || a.group ? shown.map((t) => ({ name: t.name, group: t.group, write: t.write || undefined, confirm_required: t.confirm || undefined, description: /^.{0,130}(?=\s|$)/s.exec(t.description)[0] })) : undefined,
        switched_off: off.length ? off.slice(0, 20).map((t) => ({ name: t.name, group: t.group, why: t.why, in_profiles: inProfiles(t) })) : undefined,
        switched_off_total: off.length > 20 ? off.length : undefined,
        how_to_switch: off.length ? howToSwitch(new Set(off.map((t) => t.why))) : undefined,
      });
    },
  });

  tool({
    name: 'test_connection', group: O,
    description: 'Verify the token, base URL and permissions end to end. Run this first if anything is failing.',
    handler: async () => {
      const results = {};
      try { const me = await canvas.get('/users/self', null, { ttl: 0 }); results.identity = { ok: true, id: me.id, name: me.name }; }
      catch (e) { return fail(`Connection failed at the first step.\n${e.message}`); }
      try { const c = await canvas.paginate('/courses', { enrollment_state: 'active' }, { max: 50, ttl: 0 }); results.courses = { ok: true, active_count: c.length, sample: c.slice(0, 5).map((x) => ({ id: x.id, name: x.name })) }; }
      catch (e) { results.courses = { ok: false, error: e.message }; }
      for (const [label, p] of [['planner', '/planner/items'], ['inbox', '/conversations/unread_count'], ['missing_submissions', '/users/self/missing_submissions'], ['todo', '/users/self/todo']]) {
        try { await canvas.get(p, { per_page: 1 }, { ttl: 0 }); results[label] = { ok: true }; }
        catch (e) { results[label] = { ok: false, status: e.status, note: 'Feature may be disabled at your institution.' }; }
      }
      const token = await tokenWatch.check();
      return ok({
        base_url: BASE, api_root: API, writes_enabled: ALLOW_WRITES, ...profileFacts,
        tools_registered: registry.length, tools_skipped: skipped(), timezone: TZ, timezone_problem: cfg.tzProblem,
        token: token?.expires_at ? { expires: localize(token.expires_at), days_left: Math.floor((new Date(token.expires_at) - Date.now()) / 86400000) } : token ? { expires: 'never' } : 'Could not read the token\'s expiry (your school may hide it).',
        rate_limit: { last_cost: canvas.lastCost, remaining: canvas.lastRemaining },
        checks: results,
      });
    },
  });

  tool({
    name: 'get_change_log', group: O, offline: true,
    description: 'What this server changed in Canvas, newest first: when, which tool, which course or item, whether it went through, and how it was confirmed.',
    schema: { limit: z.number().int().positive().max(200).optional().describe('How many changes to show. Default 25.') },
    handler: async (a) => {
      const changes = changeLog.read(a.limit || 25).map((e) => ({ when: localize(e.at), at: e.at, tool: e.tool, outcome: e.outcome, confirmed_by: e.confirmed_by, ids: e.ids }));
      return ok({
        recording: changeLog.on, kept_in: changeLog.file || 'memory, for this run only', count: changes.length, changes,
        note: changeLog.on
          ? 'Only IDs are kept: never message text, file paths or anything Canvas sent back. Reading is never recorded.'
          : 'Recording is off because CANVAS_CHANGE_LOG is off. Remove that setting to turn it back on.',
      });
    },
  });

  tool({
    name: 'get_server_config', group: O, offline: true,
    description: 'Show how this server is configured and what is enabled, without revealing the token.',
    handler: async () => ok({
      server: SERVER_NAME, version: SERVER_VERSION,
      base_url: BASE || '(unset)', api_root: API || '(unset)',
      token_present: Boolean(TOKEN), token_source: cfg.tokenSource, token_problem: cfg.tokenError || undefined,
      settings_problem: cfg.settingsProblem || undefined,
      writes_enabled: ALLOW_WRITES, writes_off_because: writesOffBecause(),
      ...profileFacts,
      tools_left_out_by_profile: leftOut.filter((t) => t.why === 'profile').length,
      profiles: PROFILES.map((p) => ({ number: p.number, id: p.id, title: p.title, tools: catalog().filter((t) => profileIncludes(p, t)).length })),
      how_to_switch: `To change which tools are on, ${SWITCH}.`,
      tool_filter: cfg.tools ? [...cfg.tools] : 'all groups', tools_left_out: cfg.disabled.size ? [...cfg.disabled] : undefined,
      unknown_tool_names: unknownNames().length ? unknownNames() : undefined,
      confirmations: elicitation ? 'asked in the app when it supports it, otherwise a preview and a one-time token' : 'a preview and a one-time token',
      cache_ttl_seconds: CACHE_TTL / 1000, timezone: TZ, download_dir: DOWNLOAD_DIR,
      remembers_between_runs: state.file || 'nothing (no state folder)',
      max_response_chars: cfg.maxChars,
      ip_family: cfg.ipFamily || 'automatic',
      tools_registered: registry.length, tools_skipped_by_config: skipped(),
      groups: [...new Set(registry.map((t) => t.group))],
      write_tools: registry.filter((t) => t.write).length,
      confirm_gated_tools: registry.filter((t) => t.confirm).length,
      excluded_by_design: ['start_quiz_submission', 'answer_quiz_question', 'complete_quiz_submission'],
    }),
  });
}
