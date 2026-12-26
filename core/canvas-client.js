// Canvas REST client shared by the Local and Remote servers.
//   - Requests are SERIALIZED. Canvas throttles by request cost and adds a pre-flight penalty to parallel requests.
//   - As the rate-limit quota runs low the client waits a little before each request instead of hitting the wall.
//   - Pagination follows the Link header (case-insensitively), never page counters.
//   - Errors are written for people: what happened and how to fix it, not a status code and a stack trace.
//   - A tool call the app gave up on, or one that ran too long, stops before its next request (see callContext).
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The tool call a request belongs to, as { signal }. The registry runs every tool inside it, so the client can tell
 * when that call was cancelled or ran past its time limit without each tool passing a signal around.
 */
export const callContext = new AsyncLocalStorage();

const stoppedError = () => new CanvasError('Stopped: the app stopped waiting for this, or it ran too long. Nothing more was asked of Canvas.', { code: 'STOPPED' });

/** Throw if the current tool call has been stopped. */
export function checkStopped(signal = callContext.getStore()?.signal) {
  if (signal?.aborted) throw stoppedError();
}

/** A request's time limit, joined with its call's stop signal when it is safe to cut the request off. */
function limitFor(timeoutMs, stop, cuttable) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return stop && cuttable && typeof AbortSignal.any === 'function' ? AbortSignal.any([stop, timeout]) : timeout;
}

export class CanvasError extends Error {
  constructor(message, { status, url, body, code, host, attempts, step } = {}) {
    super(message);
    this.name = 'CanvasError';
    this.status = status;
    this.url = url;
    this.body = body;
    this.code = code;
    this.host = host;
    this.attempts = attempts;
    this.step = step;
  }
}

/** A Canvas on this computer, which is the only place an unencrypted address is allowed (for development). */
const onThisComputer = (host) => /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(host) || /\.localhost$/i.test(host);

/**
 * The school address as the server uses it: https://, no trailing slash, no /api/v1. An http:// address is used with
 * https:// instead, so the token never travels unencrypted, unless Canvas runs on this computer.
 */
export function normalizeBase(raw) {
  let b = String(raw || '').trim().replace(/\/+$/, '');
  if (!b) return '';
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  b = b.replace(/\/api\/v1$/i, '');
  const http = /^http:\/\/([^/]+)/i.exec(b);
  if (http && !onThisComputer(http[1].replace(/:\d+$/, ''))) b = `https://${b.slice(http[0].length - http[1].length)}`;
  return b;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The message Canvas put in an error body, if any. */
export function canvasMessage(body) {
  let data = body;
  if (typeof body === 'string') { try { data = JSON.parse(body); } catch { return ''; } }
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data.errors)) return data.errors.map((e) => e?.message || '').filter(Boolean).join(' ');
  if (data.errors && typeof data.errors === 'object') {
    return Object.entries(data.errors).map(([k, v]) => `${k}: ${[].concat(v).map((x) => x?.message || x).join(', ')}`).join('; ');
  }
  return String(data.message || data.error || '');
}

const shortPath = (url) => { try { return new URL(url).pathname.replace(/^\/api\/v1/, ''); } catch { return String(url || ''); } };

/** A 401 means a bad token, unless Canvas marks it as missing permission. Its wording is in the account's language, so the status word decides. */
export function tokenRejected(status, body) {
  if (status !== 401) return false;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return !/"status"\s*:\s*"unauthorized"|not authorized/i.test(text);
}

/** Turn an HTTP failure into something a person (and the model) can act on. */
export function explainStatus(status, url, body, { base = '' } = {}) {
  const said = canvasMessage(body);
  const lower = `${said} ${typeof body === 'string' ? body : ''}`.toLowerCase();
  const where = `(HTTP ${status} at ${shortPath(url)})`;
  const settings = base ? `${base}/profile/settings` : 'Canvas > Account > Settings';
  const rateLimited = lower.includes('rate limit');
  if (tokenRejected(status, body)) {
    return `Your Canvas token was rejected: it expired, was deleted, or was copied wrong. Canvas makes student tokens stop working after about a month. Make a new one at ${settings} (Approved Integrations, + New Access Token) and put it in your AI app's Canvas settings. On Windows, the free Installer Assistant's Auto update can swap it everywhere at once. ${where}`;
  }
  if (status === 429 || (status === 403 && rateLimited)) {
    return `Canvas is rate-limiting requests right now. Wait a minute and try again; this server already slows itself down. ${where}`;
  }
  if (lower.includes('require_initial_post')) {
    return `You have to post in this discussion before you can read what others wrote. ${where}`;
  }
  if (status === 403 && typeof body === 'string' && /^\s*<(!doctype|html)/i.test(body)) {
    return `A web page came back instead of an answer from Canvas, so something between this computer and Canvas probably blocked it: a school or work network filter, a firewall, or a VPN. Try another network, such as a phone hotspot, or turn the VPN off. ${where}`;
  }
  if (status === 401 || status === 403) {
    return `Canvas says your account isn't allowed to do this. Your school or teacher may have turned the feature off, or it's only for teachers. Nothing was changed. ${where}${said ? ` Canvas said: ${said}` : ''}`;
  }
  if (status === 404) {
    return `Canvas couldn't find that. The ID may be wrong, the item may be unpublished or deleted, the course may have ended, or your school hasn't turned this feature on. Check the ID with one of the list_ tools. ${where}`;
  }
  if (status === 400 || status === 409 || status === 422) {
    return `Canvas didn't accept the request${said ? `: ${said}` : '.'} Check the values you sent and try again. ${where}`;
  }
  if (status >= 500) {
    return `Canvas had a problem on its end. This is usually temporary, so try again in a few minutes (status page: https://status.instructure.com). ${where}`;
  }
  return `Canvas returned an error. ${where} ${said || (typeof body === 'string' ? body.slice(0, 300) : '')}`.trim();
}

// ---------------------------------------------------------------------------
// Where requests may go. Every request with the token passes through here, so no tool can send it anywhere else.
// Text teachers and classmates wrote reaches the model, so a path is treated as chosen by someone hostile.
// ---------------------------------------------------------------------------

const refuse = (why) => new CanvasError(`Refused: ${why} Nothing was sent.`, { code: 'BLOCKED' });
const notCanvas = (host, canvasHost) => refuse(`${host || 'that address'} is not your Canvas (${canvasHost}), and your token only ever goes to Canvas. If your school uses another address for Canvas, put that one in CANVAS_BASE_URL.`);

/** Turn a path or a full address into the URL to call. The checks run first because the URL parser tidies `..` and backslashes away. */
export function canvasUrl(p, api) {
  const raw = String(p ?? '');
  const root = new URL(api);
  const absolute = /^https?:\/\//i.test(raw);
  const pathPart = (absolute ? raw.replace(/^https?:\/\/[^/?#]*/i, '') : raw).split(/[?#]/)[0];
  if (/[\u0000-\u001f\u007f]/.test(raw) || pathPart.includes('\\')) throw refuse('that address has characters no Canvas address uses.');
  if (pathPart.split('/').some((s) => /^(\.|%2e){1,2}$/i.test(s))) throw refuse('that address tries to climb out of the Canvas API.');
  let url;
  try { url = new URL(absolute ? raw : `${api}${raw.startsWith('/') ? '' : '/'}${raw}`); } catch { throw refuse('that is not a valid address.'); }
  if (url.origin !== root.origin) throw notCanvas(url.hostname, root.hostname);
  if (url.pathname !== root.pathname && !url.pathname.startsWith(`${root.pathname}/`)) throw refuse('that address is outside the Canvas API.');
  if (/%(?:2f|5c|[01][0-9a-f]|7f)/i.test(url.pathname)) throw refuse('that address hides a separator or control character.');
  return url;
}

/** A path as Canvas would read it, however it was written: decoded until nothing changes, lower case, no doubled slashes. */
function plainPath(pathname) {
  let p = pathname;
  for (let i = 0; i < 4; i++) {
    const next = p.replace(/%([0-9a-f]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === p) break;
    p = next;
  }
  return p.toLowerCase().replace(/\/{2,}/g, '/');
}

const QUIZ_TAKING = /\/quiz_submissions|\/quizzes\/[^/]+\/submissions/;
const SIGN_INS = /\/login\/session_token|\/users\/[^/]+\/tokens(\/|$)/;
const CONTACT_METHODS = /\/communication_channels(\/[^/]+)?$/;

/**
 * Endpoints no tool may reach, checked on the final address. Taking a quiz is left out on purpose. The others would
 * let someone act as you without this server: a sign-in link, a new token, or a new email address on the account.
 */
export function refuseBlocked(method, url) {
  const p = plainPath(new URL(url).pathname);
  if (method !== 'GET' && QUIZ_TAKING.test(p)) throw refuse('this path writes to a quiz submission. Quiz-taking endpoints are intentionally not available through this server.');
  if (SIGN_INS.test(p)) throw refuse('this Canvas endpoint hands out sign-ins or tokens, so it is not available through this server.');
  if ((method === 'POST' || method === 'DELETE') && CONTACT_METHODS.test(p)) throw refuse('adding or removing a contact method on your account is not available through this server.');
}

export function parseNextLink(header) {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?/i);
    if (m) return m[1];
  }
  return null;
}

/** How long to wait before the next request, from the quota Canvas reported last (it starts around 700). */
export function throttleDelay(remaining) {
  if (remaining === null || remaining === undefined || Number.isNaN(remaining)) return 0;
  if (remaining < 50) return 3000;
  if (remaining < 150) return 1000;
  if (remaining < 300) return 250;
  return 0;
}

// Errors where the connection never opened, so nothing reached Canvas and even a write is safe to repeat.
// ECONNRESET and the like are left out on purpose: they can arrive after Canvas has already acted on the request.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT']);

const timedOut = (e) => e?.name === 'TimeoutError' || e?.name === 'AbortError';

const codeOf = (e) => { const c = e?.cause || e; return c?.code || c?.errors?.[0]?.code || ''; };
const badCertificate = (e) => /CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS|ERR_SSL/.test(codeOf(e));
/** Asking again can't help: Canvas had its full time already, nothing has that address, or its certificate is refused. */
const pointless = (e) => timedOut(e) || codeOf(e) === 'ENOTFOUND' || badCertificate(e);

/** True when a failed fetch provably never reached the server. Trying several addresses fails with a list of errors. */
export function neverSent(e) {
  const c = e?.cause || e;
  return (c?.errors?.length ? c.errors : [c]).every((x) => NOT_SENT.has(x?.code) || x?.syscall === 'connect' || x?.syscall === 'getaddrinfo');
}

export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** Addresses in text cut down to their host, because upload URLs carry signed parameters. */
export const hideAddresses = (text) => String(text ?? '').replace(/https?:\/\/[^\s)]+/g, (u) => hostOf(u) || 'that address');

/** A failed fetch as a CanvasError that says which host failed and why. The school-address hint only shows for Canvas itself. */
export function networkError(e, { url, base = '', attempts = 1, timeoutMs = 0 }) {
  const host = hostOf(url);
  const isCanvas = Boolean(host) && host === hostOf(base);
  const tries = attempts > 1 ? ` after ${attempts} attempts` : '';
  if (timedOut(e)) {
    return new CanvasError(`${isCanvas ? 'Canvas' : host || 'The server'} didn't answer within ${Math.round(timeoutMs / 1000)} seconds${tries}. It may be slow or down; try again shortly.`, { url, code: 'TIMEOUT', host, attempts });
  }
  const c = e?.cause || e;
  const code = codeOf(e);
  const reason = hideAddresses(c?.message || e?.message);
  const help = badCertificate(e)
    ? 'The security certificate that came back isn\'t the real one, so nothing was sent. School networks, VPNs and some antivirus programs replace it. Try another network, such as your phone\'s, and check that this computer\'s date is right.'
    : isCanvas && code === 'ENOTFOUND' ? `There is nothing at that address right now. Check that ${base} is spelled the way your browser shows it, and that you are online.`
    : isCanvas ? `Check your internet connection and the school address (${base}).` : 'Check your internet connection.';
  return new CanvasError(`Couldn't reach ${isCanvas ? `Canvas at ${host}` : host || 'the server'} (${code ? `${code}: ` : ''}${reason})${tries}. ${help}`, { url, code, host, attempts });
}

/**
 * fetch for requests outside the client's queue (storage uploads, file downloads), with the same backoff. `init` runs
 * for every attempt, so a form is built fresh each time. Only for requests that do no harm if repeated. One that ran
 * out of time isn't repeated, because it would only wait just as long again.
 */
export async function fetchWithRetry(fetchImpl, url, init, { retries = 3, base = '', timeoutMs }) {
  const stop = callContext.getStore()?.signal;
  for (let attempt = 1; ; attempt++) {
    checkStopped(stop);
    try {
      // Uploads are never cut off part way. A download can be, since nothing changes in Canvas.
      const request = init();
      const cuttable = !request.method || request.method.toUpperCase() === 'GET';
      return await fetchImpl(url, { ...request, signal: limitFor(timeoutMs, stop, cuttable) });
    } catch (e) {
      checkStopped(stop);
      if (attempt > retries || pointless(e)) throw networkError(e, { url, base, attempts: attempt, timeoutMs });
      await sleep(500 * attempt);
    }
  }
}

export class CanvasClient {
  constructor({ api, token, ttl, base = '', fetchImpl = fetch, timeoutMs = 60000, readTimeoutMs = Math.min(timeoutMs, 30000) }) {
    this.api = api;
    this.token = token;
    this.ttl = ttl;
    this.base = base;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.readTimeoutMs = readTimeoutMs; // shorter, because every other question waits behind a read
    this.cache = new Map();          // key -> { at, data }
    this.waiting = [];               // requests in the order they were asked for
    this.running = 0;
    this.changing = false;
    this.lastCost = null;
    this.lastRemaining = null;
    this.requestCount = 0;
  }

  /**
   * Requests leave in order. Canvas charges for requests that overlap, so only reads do, three at a time, and only while
   * its last answer said there is plenty of allowance left. A change waits for what came before it and runs alone.
   */
  enqueue(fn, { read = false } = {}) {
    return new Promise((resolve, reject) => {
      this.waiting.push({ read, start: () => fn().then(resolve, reject) });
      this.startNext();
    });
  }

  startNext() {
    const width = this.lastRemaining > 300 ? 3 : 1;
    while (this.waiting.length && !this.changing && (this.running === 0 || (this.waiting[0].read && this.running < width))) {
      const { read, start } = this.waiting.shift();
      this.running++;
      this.changing = !read;
      start().finally(() => { this.running--; if (!read) this.changing = false; this.startNext(); });
    }
  }

  /** True for an address on this Canvas. Only those get the token. */
  isCanvasUrl(u) {
    try { return new URL(u).origin === new URL(this.api).origin; } catch { return false; }
  }

  assertCanvasUrl(u) {
    if (!this.isCanvasUrl(u)) throw notCanvas(hostOf(u), hostOf(this.api));
  }

  /** Throws if this request would be refused, without sending anything. */
  check(method, p, params) {
    refuseBlocked(method, this.buildUrl(p, params));
  }

  buildUrl(p, params) {
    const url = canvasUrl(p, this.api);
    for (const [k, v] of Object.entries(params || {})) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        const key = k.endsWith('[]') ? k : `${k}[]`;
        for (const item of v) if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
      } else if (typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv !== undefined && sv !== null) url.searchParams.append(`${k}[${sk}]`, String(sv));
        }
      } else {
        url.searchParams.append(k, String(v));
      }
    }
    return url.toString();
  }

  /** `repeatable` marks a write where a second copy does no harm, like asking for an upload slot. */
  async raw(method, p, { params, body, headers, retries = 3, expectJson = true, repeatable = false } = {}) {
    const url = this.buildUrl(p, params);
    refuseBlocked(method, url);
    const idempotent = method === 'GET' || repeatable;
    const stop = callContext.getStore()?.signal;
    return this.enqueue(async () => {
      let attempt = 0;
      for (;;) {
        attempt++;
        const wait = throttleDelay(this.lastRemaining);
        if (wait) await sleep(wait);
        checkStopped(stop); // a stopped call never starts another request, even one already waiting its turn
        this.requestCount++;
        const h = {
          Authorization: `Bearer ${this.token}`,
          // Force 64-bit IDs to strings so JS never mangles them.
          Accept: 'application/json+canvas-string-ids, application/json',
          ...(headers || {}),
        };
        let payload;
        if (body !== undefined) {
          h['Content-Type'] = 'application/json';
          payload = JSON.stringify(body);
        }
        const limit = method === 'GET' ? this.readTimeoutMs : this.timeoutMs;
        let res;
        let text = '';
        let answered = false;
        try {
          // A read can be cut off when its call stops. A write never is: it either reaches Canvas whole or not at all.
          res = await this.fetch(url, { method, headers: h, body: payload, signal: limitFor(limit, stop, method === 'GET') });
          answered = true;
          // Read here, so an answer that breaks off part way counts as a failed try.
          if (!res.ok) text = await res.text().catch(() => '');
          else if (expectJson) text = await res.text();
        } catch (e) {
          checkStopped(stop);
          if (attempt <= retries && !pointless(e) && (idempotent || (!answered && neverSent(e)))) { await sleep(500 * attempt); continue; }
          const problem = networkError(e, { url, base: this.base, attempts: attempt, timeoutMs: limit });
          if (method !== 'GET' && (answered || !(neverSent(e) || badCertificate(e)))) problem.message += ' Canvas\'s answer was lost, so this may have gone through. Look in Canvas before trying it again.';
          throw problem;
        }

        const cost = res.headers.get('x-request-cost');
        const remaining = res.headers.get('x-rate-limit-remaining');
        if (cost) this.lastCost = Number(cost);
        if (remaining) this.lastRemaining = Number(remaining);

        const throttled = res.status === 429 || (res.status === 403 && remaining && Number(remaining) <= 0);
        if (throttled && attempt <= retries) {
          const after = Number(res.headers.get('retry-after'));
          await sleep(after > 0 ? Math.min(after, 60) * 1000 : 1500 * attempt * attempt);
          continue;
        }
        if (res.status >= 500 && idempotent && attempt <= retries) { await sleep(1000 * attempt); continue; }

        if (!res.ok) {
          throw new CanvasError(explainStatus(res.status, url, text, { base: this.base }), { status: res.status, url, body: text, ...(tokenRejected(res.status, text) ? { code: 'TOKEN' } : {}) });
        }

        if (!expectJson) return { res, data: null, link: res.headers.get('link') };
        let data = null;
        if (text) {
          try { data = JSON.parse(text); }
          catch { throw new CanvasError(`Canvas sent back a web page instead of data. The school address probably points at a login page; it should look like https://yourschool.instructure.com. (${shortPath(url)})`, { url, body: text.slice(0, 200) }); }
        }
        return { res, data, link: res.headers.get('link') };
      }
    }, { read: method === 'GET' });
  }

  remember(key, entry, ttl) {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
    this.cache.set(key, { at: now, until: now + ttl, ...entry });
  }

  // A time window that ends "now" would make every address new, so times count to the minute here.
  cacheKey(method, p, params) { return `${method} ${this.buildUrl(p, params).replace(/(T\d\d(?:%3A|:)\d\d)(?:%3A|:)\d\d\.\d{3}Z/g, '$1')}`; }

  async get(p, params, { ttl } = {}) {
    const key = this.cacheKey('GET', p, params);
    const useTtl = ttl === undefined ? this.ttl : ttl;
    if (useTtl > 0) {
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.at < useTtl) return hit.data;
    }
    const { data } = await this.raw('GET', p, { params });
    if (useTtl > 0) this.remember(key, { data }, useTtl);
    return data;
  }

  /**
   * Follow rel="next" Link headers until exhausted or `max` items collected.
   * Header names are not case-guaranteed, so parsing is case-insensitive. `until(item)` ends a newest-first list at the
   * first page whose last item is old enough.
   */
  async paginate(p, params, { max = 500, ttl, quiet = false, until } = {}) {
    const key = `PAGES ${this.cacheKey('GET', p, params)}|${max}`;
    const useTtl = ttl === undefined ? this.ttl : ttl;
    // A list that stops at `max` or the page limit while Canvas has more is noted on the tool call, so its answer
    // can say so. `quiet` is for callers that page on purpose and say so themselves.
    const noteCut = (count) => { if (!quiet) callContext.getStore()?.cut?.push({ path: String(p), count }); };
    if (useTtl > 0) {
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.at < useTtl) { if (hit.cut) noteCut(hit.data.length); return hit.data; }
    }
    const out = [];
    let next = this.buildUrl(p, { per_page: 100, ...(params || {}) });
    let guard = 0;
    while (next && out.length < max && guard < 25) {
      guard++;
      const { data, link } = await this.raw('GET', next);
      if (Array.isArray(data)) out.push(...data);
      else if (data) { out.push(data); break; }
      next = parseNextLink(link);
      if (until && out.length && until(out[out.length - 1])) next = null;
    }
    const sliced = out.slice(0, max);
    const cut = out.length > max || (Boolean(next) && (out.length >= max || guard >= 25));
    if (cut) noteCut(sliced.length);
    if (useTtl > 0) this.remember(key, { data: sliced, cut }, useTtl);
    return sliced;
  }

  // Any change drops the whole cache, so the next read after a submit, post or edit always sees the new state. It is
  // dropped again at the end, because a read already waiting in the queue stores the old state in between.
  async change(method, p, options) {
    this.cache.clear();
    try { return (await this.raw(method, p, options)).data; } finally { this.cache.clear(); }
  }
  async post(p, body, params, options) { return this.change('POST', p, { body, params, ...options }); }
  async put(p, body, params) { return this.change('PUT', p, { body, params }); }
  async del(p, params) { return this.change('DELETE', p, { params }); }
}
