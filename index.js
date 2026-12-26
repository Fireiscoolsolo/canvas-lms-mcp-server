#!/usr/bin/env node
/**
 * Canvas LMS MCP Server, Remote Edition
 * -------------------------------------
 * The same student tools as the Local Edition (they live in core/), served over Streamable HTTP so any device can
 * use them: an OAuth login gated by one password, a status page, download links, phone alerts, and the
 * /internal/* endpoints supervisor.js uses to run on several computers with failover.
 *
 * Config (environment variables, loaded from .env in the settings folder). See core/config.js for the Canvas ones:
 *   CANVAS_API_TOKEN, CANVAS_BASE_URL and the rest
 *   CANVAS_MCP_HOST      optional  HTTP bind host. Default: 127.0.0.1 (loopback only)
 *   CANVAS_MCP_PORT      optional  HTTP bind port. Default: 3939
 *   CANVAS_MCP_PUBLIC_URL optional Public HTTPS URL this server is reachable at (e.g. an
 *                                  ngrok domain). When set together with CANVAS_MCP_PASSWORD,
 *                                  enables OAuth so any device can connect, not just this PC.
 *   CANVAS_MCP_PASSWORD  optional  Password required once per device via the OAuth login page.
 *                                  No effect unless CANVAS_MCP_PUBLIC_URL is also set.
 *   CANVAS_MCP_TOTP_SECRET optional Turns on two-factor codes on the login and status pages
 *                                  (set it up with `canvas-lms-mcp-remote totp-setup`).
 *   CANVAS_MCP_OAUTH_STORE_PATH optional  Where OAuth clients/tokens persist. Default: ./oauth-store.json
 *   CANVAS_MCP_CLUSTER_SECRET optional  Shared secret protecting the /internal/* endpoints used by
 *                                  supervisor.js for active/standby handoff between two machines
 *                                  running this same server. Must be identical on both machines.
 *   CANVAS_MCP_ALLOWED_ORIGINS optional  Websites that may call /mcp from a browser, separated by commas. Your own
 *                                  address and programs on this computer always may.
 *   CANVAS_MCP_TRUST_PROXY optional Which proxies to trust for the visitor's address (rate limits).
 *                                  Default: loopback. Docker setups use "uniquelocal".
 *   CANVAS_MCP_TRANSPORT optional  "stdio" (or the --stdio flag) serves over stdin/stdout instead of
 *                                  HTTP, for directories and sandboxes that inspect servers over
 *                                  stdio. No HTTP listener, OAuth or tunnel. Default: http
 *
 * Design notes:
 *   - Runs as a persistent local Streamable HTTP server so it stays available
 *     regardless of whether any MCP client is open. Reachable locally via the
 *     mcp-remote stdio<->HTTP bridge, and from any device via a public tunnel
 *     once CANVAS_MCP_PUBLIC_URL/CANVAS_MCP_PASSWORD are set (see oauth-provider.js).
 *   - Requests are stateless, so the app can't be asked a question mid-request: actions other people see use the
 *     confirm=true dry run here (stdio mode can ask the app directly).
 */

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { createOAuthMetadata, mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { createCanvasServer } from './core/index.js';
import { createOAuthProvider, loadStore } from './oauth-provider.js';
import { startAlerts, alertSettings, describeAlerts } from './alerts.js';
import { createFileShare } from './file-share.js';
import { createStatusRouter } from './status-page.js';
import { clusterRequestOk } from './cluster-auth.js';
import { publicAddress, startupProblems, tunnelKind } from './startup-check.js';

// The MCP SDK's HTTP transport uses the global crypto, which Node 18 only has behind a flag.
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

dotenv.config({ quiet: true });

const DIR = process.cwd();
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const HOST = process.env.CANVAS_MCP_HOST || '127.0.0.1';
const PORT = Number(process.env.CANVAS_MCP_PORT || 3939);
const PUBLIC_URL = publicAddress(process.env.CANVAS_MCP_PUBLIC_URL);
const MCP_PASSWORD = process.env.CANVAS_MCP_PASSWORD || '';
const AUTH_ENABLED = Boolean(PUBLIC_URL && MCP_PASSWORD);
const OAUTH_STORE_PATH = process.env.CANVAS_MCP_OAUTH_STORE_PATH || path.join(DIR, 'oauth-store.json');
const CLUSTER_SECRET = process.env.CANVAS_MCP_CLUSTER_SECRET || '';
const TOTP_SECRET = process.env.CANVAS_MCP_TOTP_SECRET || '';
const TRUST_PROXY = process.env.CANVAS_MCP_TRUST_PROXY || 'loopback';
const STDIO = process.argv.includes('--stdio') || process.env.CANVAS_MCP_TRANSPORT === 'stdio';
const START_TIME = new Date().toISOString();
const PORT_PROBLEM_EXIT = 43; // supervisor.js waits longer before it tries again

// The last few hundred log lines (secrets already removed) feed "Recent problems" on the status page.
const recent = [];
const write = (line) => {
  process.stderr.write(`[canvas-mcp] ${line}\n`);
  recent.push({ at: new Date().toISOString(), line });
  if (recent.length > 300) recent.shift();
};

const files = AUTH_ENABLED ? createFileShare({ publicUrl: PUBLIC_URL }) : null;
const built = createCanvasServer({
  env: process.env,
  version: VERSION,
  defaultDownloadDir: path.join(DIR, 'canvas-downloads'),
  stateDir: DIR,
  log: write,
  elicitation: STDIO,
  ...(files ? { fileLink: files.link } : {}),
  secrets: [MCP_PASSWORD, CLUSTER_SECRET, TOTP_SECRET],
  missingTokenHelp: 'Add it to the .env file in your settings folder. On Windows and Mac, the Canvas MCP Installer Assistant can set it up for you: https://fireiscoolsolo.github.io/canvas-lms-mcp-local/app/',
});
const { server, registry, cfg, tokenWatch } = built;
const log = built.log;

// Computers in the group, from their heartbeats (see supervisor.js). Forgotten after 10 quiet minutes.
const members = new Map();
function clusterList() {
  const self = { hostname: os.hostname(), state: 'active', version: VERSION, last_seen: new Date().toISOString(), self: true };
  const others = [...members.values()].filter((m) => Date.now() - Date.parse(m.last_seen) < 10 * 60000);
  return [self, ...others];
}

const humanDuration = (ms) => {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  return `${Math.floor(h / 24)} days`;
};

// The largest MCP request accepted, the same as the MCP SDK's own limit when it reads a request itself. A long essay
// for submit_assignment_text is well over the 100 KB Express allows by default.
const MCP_BODY_LIMIT = '4mb';

// How long a stop waits for tool calls that are being answered. Shorter than supervisor.js waits for this program.
const FINISH_MS = 10000;
let answering = 0;
let listener = null;
/** Stop taking requests, let the ones in progress finish, then exit. */
function finish(code, last = () => {}) {
  listener?.close();
  const until = Date.now() + FINISH_MS;
  setInterval(() => { if (!answering || Date.now() > until) { last(); process.exit(code); } }, 50);
}

/** The supervisor asks this program to stop, and when the supervisor is killed this one doesn't stay behind, nor the tunnel. */
function followSupervisor() {
  let tunnel = null;
  process.on('message', (m) => { if (m === 'stop') finish(0); else tunnel = m?.tunnel || null; });
  process.on('disconnect', () => finish(0, () => { if (tunnel) try { process.kill(tunnel); } catch { /* already gone */ } }));
}

const IS_MCP = /^\/mcp\/?$/i;

/**
 * Whether a browser page from this website may call /mcp, as the MCP standard asks servers to check. Apps that aren't
 * websites send no Origin, or one like vscode-file://, and are let through: their token decides.
 */
const ALLOWED_ORIGINS = String(process.env.CANVAS_MCP_ALLOWED_ORIGINS || '').split(',').map((o) => o.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
function originAllowed(origin) {
  if (!origin) return true;
  if (origin === 'null') return AUTH_ENABLED; // a page without an address, which some desktop apps are too
  if (!/^https?:/i.test(origin)) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  return (PUBLIC_URL && u.origin === new URL(PUBLIC_URL).origin) || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || ALLOWED_ORIGINS.includes(u.origin);
}

/** The SDK's createMcpExpressApp, except that /mcp reads its own body, after the sign-in check. */
function createApp({ host, allowedHosts }) {
  const app = express();
  app.set('env', 'production'); // or Express shows strangers file paths when something fails
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    if (PUBLIC_URL.startsWith('https:')) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  if (allowedHosts) app.use(hostHeaderValidation(allowedHosts));
  else if (['127.0.0.1', 'localhost', '::1'].includes(host)) app.use(localhostHostValidation());
  // The body is read after the Host check, so a request for the wrong host is refused without reading it.
  const json = express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }); // as sent, for its signature
  app.use((req, res, next) => (IS_MCP.test(req.path) ? next() : json(req, res, next)));
  return app;
}

/** The last word on every request that failed: one plain sentence, never a stack trace. */
function answerErrors(app) {
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const tooBig = err.type === 'entity.too.large';
    if (!tooBig && err.type !== 'entity.parse.failed') {
      const status = err.status >= 400 && err.status < 500 ? err.status : 500;
      if (status === 500) log(`request failed: ${err.stack || err.message}`);
      return res.status(status).type('text').send(status === 500 ? 'Something went wrong on the server. Its log says what.' : 'This request can\'t be read.');
    }
    const message = tooBig
      ? `This request is bigger than the ${MCP_BODY_LIMIT.toUpperCase().replace('MB', ' MB')} this server accepts. Send less at once, for example a file through submit_assignment_file instead of pasting it.`
      : 'This request is not valid JSON.';
    res.status(tooBig ? 413 : 400).json(IS_MCP.test(req.path)
      ? { jsonrpc: '2.0', id: null, error: { code: tooBig ? -32600 : -32700, message } }
      : { error: tooBig ? 'too_large' : 'invalid_json', message });
  });
}

function readSupervisorState() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'supervisor-state.json'), 'utf8')); } catch { return null; }
}

async function main() {
  if (!STDIO) {
    const { errors, warnings } = startupProblems(process.env);
    for (const w of warnings) log(`WARNING: ${w}`);
    for (const e of errors) log(`Can't start: ${e.message}`);
    if (errors.length) { process.exitCode = 1; return; }
  }

  built.start();

  // stdio mode: lets directories and sandboxes that only speak stdio (for
  // example through mcp-proxy) start and inspect this server. Everything
  // below (HTTP listener, OAuth, handoff endpoints) is skipped.
  if (STDIO) {
    await server.connect(new StdioServerTransport());
    log('ready on stdio');
    return;
  }

  // Stateless Streamable HTTP: the SDK needs a fresh transport for every
  // request, and a server can only be connected to one transport at a time.
  // So every request gets its own server, with the same tools registered on
  // it (newServer() in core/index.js). They share one Canvas client, cache,
  // confirmation tokens and state, and Canvas calls still go out one at a
  // time, but a slow tool on one device never holds up a request from
  // another. When the app stops waiting, its server closes, and a tool that
  // only reads stops before its next Canvas request.
  async function processMcp(req, res) {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const one = built.newServer();
    res.on('close', () => { one.close().catch(() => {}); });
    try {
      await one.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      log(`mcp request failed: ${e.stack || e.message}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } });
    }
  }

  // When fronted by a public tunnel, the forwarded Host header is the tunnel's
  // hostname, not 127.0.0.1 — the default DNS-rebinding check would reject it.
  // Allow that hostname explicitly instead of disabling the check.
  const allowedHosts = AUTH_ENABLED ? [new URL(PUBLIC_URL).hostname, 'localhost', '127.0.0.1'] : undefined;
  const app = createApp({ host: HOST, allowedHosts });
  // The tunnel forwards from a proxy and sets X-Forwarded-For to the real
  // visitor IP; trust it (loopback only by default) so rate limiting below
  // keys on the actual client, not the tunnel's local forwarding address.
  app.set('trust proxy', TRUST_PROXY);

  let alerts = null;
  let auth = null;
  let mcpAuthMiddleware = (_req, _res, next) => next();

  async function statusData() {
    // Someone opens this to see what is wrong, so a Canvas that doesn't answer can't hold it up.
    const slow = Symbol('slow');
    const me = await Promise.race([
      built.canvas.get('/users/self', null, { ttl: 600000 }).catch(() => null),
      new Promise((r) => { setTimeout(r, 3000, slow).unref(); }),
    ]);
    const token = tokenWatch.info();
    return {
      hostname: os.hostname(), public_url: PUBLIC_URL, version: VERSION, tools: registry.length,
      profile: cfg.profile, profile_title: cfg.profileTitle,
      started_at: START_TIME, uptime: humanDuration(Date.now() - Date.parse(START_TIME)),
      tunnel: tunnelKind(process.env),
      base_url: cfg.base, canvas_user: me?.name || null, canvas_slow: me === slow || undefined,
      token: token ? { expires_at: token.expires_at, days_left: token.expires_at ? Math.floor((Date.parse(token.expires_at) - Date.now()) / 86400000) : null } : null,
      alerts: { ...describeAlerts(alertSettings(process.env)), failing: alerts?.failing() || [] },
      sessions: auth ? auth.listSessions() : [],
      logins: auth ? auth.loginHistory(15) : [],
      cluster: clusterList(),
      problems: recent.filter((r) => /error|fail|warn|could not|couldn't|refus|denied|expired|rejected/i.test(r.line)).slice(-15),
    };
  }

  /** Phone alerts about sign-ins and lockouts, when the "security" alert type is on. */
  function securityAlert(e) {
    if (!alerts) return;
    if (e.flood) {
      alerts.notify({ type: 'security', title: 'Many wrong passwords', message: `${e.tries} wrong passwords were entered on your server in the last hour, from different places. Every try now has to wait a few seconds. If your password is short, change it to a long one.`, url: `${PUBLIC_URL}/status` }).catch(() => {});
    } else if (e.ok) {
      alerts.notify({ type: 'security', title: 'New sign-in to your Canvas server', message: `${e.app || 'An app'} connected from ${e.ip}. If that wasn't you, open the status page, sign it out and change your password.`, url: `${PUBLIC_URL}/status` }).catch(() => {});
    } else if (e.locked) {
      alerts.notify({ type: 'security', title: 'Wrong password: address locked out', message: `Someone entered the wrong password 5 times from ${e.ip}. That address is locked out for 15 minutes.`, url: `${PUBLIC_URL}/status` }).catch(() => {});
    }
  }

  if (AUTH_ENABLED) {
    const resourceUrl = new URL(`${PUBLIC_URL}/mcp`);
    const issuerUrl = new URL(PUBLIC_URL);
    const changes = registry.filter((t) => t.write && !t.local);
    const canDo = changes.some((t) => t.confirm) ? 'It can read your courses, grades and messages, and submit work, post and send messages for you after showing a preview.'
      : changes.length ? 'It can read your courses, grades and messages, and change things only you see, such as planner notes. It can\'t submit, post or send anything.'
        : 'It can read your courses, grades and messages. It can\'t change anything.';
    auth = createOAuthProvider({ password: MCP_PASSWORD, storePath: OAUTH_STORE_PATH, historyPath: path.join(DIR, 'login-history.json'), totpSecret: TOTP_SECRET, resourceUrl: resourceUrl.href, issuer: issuerUrl.href, canDo, onLogin: securityAlert, log });
    app.get('/authorize', auth.unknownApp);
    const routes = {
      provider: auth.provider,
      issuerUrl,
      resourceServerUrl: resourceUrl,
      scopesSupported: ['canvas'],
      resourceName: 'Canvas LMS',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 }, // or apps with a secret stop working after 30 days
    };
    // The SDK's own answer, plus the promise that sign-in answers name this server (RFC 9207), and offline_access: every
    // sign-in here lasts anyway, but Claude and ChatGPT ask for that only where it's offered.
    app.get('/.well-known/oauth-authorization-server', (_req, res) => {
      res.set('Access-Control-Allow-Origin', '*').json({ ...createOAuthMetadata(routes), scopes_supported: ['canvas', 'offline_access'], authorization_response_iss_parameter_supported: true });
    });
    app.use(mcpAuthRouter(routes));
    // The password forms are the one unthrottled surface an internet visitor
    // can hit directly — cap attempts per IP so they aren't a free online
    // brute force against the only thing gating Canvas write access.
    const loginLimiter = [rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 10,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'too_many_attempts', message: 'Too many login attempts. Try again in 15 minutes.' },
    }), (req, res, next) => auth.slowDown(req, res, next)];
    app.post('/authorize/approve', loginLimiter, express.urlencoded({ extended: true }), auth.approveHandler);
    const fmt = (t) => {
      if (!t) return '';
      try { return new Date(t).toLocaleString('en-US', { timeZone: cfg.tz, dateStyle: 'medium', timeStyle: 'short' }); } catch { return new Date(t).toISOString(); }
    };
    app.use('/status', createStatusRouter({ password: MCP_PASSWORD, totpSecret: TOTP_SECRET, getStatus: statusData, revokeClient: (id) => auth.revokeClient(id), checkPassword: auth.passwordAttempt, limiter: loginLimiter, fmt }));
    app.get('/files/:key/:name', files.handler);
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
    const bearer = requireBearerAuth({ verifier: auth.provider, requiredScopes: ['canvas'], resourceMetadataUrl });
    mcpAuthMiddleware = (req, res, next) => {
      if (req.headers.authorization) return bearer(req, res, next);
      // Nothing was wrong with a token that wasn't sent, so this only says where to sign in and what to ask for.
      res.set('WWW-Authenticate', `Bearer scope="canvas", resource_metadata="${resourceMetadataUrl}"`);
      res.status(401).json({ error: 'unauthorized', error_description: 'Sign in first.' });
    };
    // Tidy sign-ins at start and once a day: expired tokens, apps that never finished signing in, unused apps.
    const tidy = () => {
      const r = auth.prune();
      if (r.removed_apps || r.removed_tokens) log(`tidied sign-ins: removed ${r.removed_apps} unused app(s) and ${r.removed_tokens} expired token(s)`);
    };
    tidy();
    setInterval(tidy, 86400000).unref();
    log(`OAuth enabled: issuer=${PUBLIC_URL}${TOTP_SECRET ? ' (with two-factor codes)' : ''}; status page at ${PUBLIC_URL}/status`);
  } else {
    log(`OAuth disabled: nobody has to sign in, so any program or account on this computer can use your Canvas through this server${cfg.allowWrites ? ', including handing in work' : ''}. Set CANVAS_MCP_PUBLIC_URL and CANVAS_MCP_PASSWORD to turn sign-in on.`);
  }

  // ---------------------------------------------------------------------
  // Active/standby handoff (see supervisor.js). These are NOT protected by
  // OAuth — they're machine-to-machine, gated by a separate shared secret,
  // since the standby instance calls them before it has any OAuth token.
  // The setup app and the command line use them too, for status and sessions.
  // Wrong guesses get locked out. Right answers don't count, so heartbeats never trip it.
  // ---------------------------------------------------------------------
  app.use('/internal', rateLimit({ windowMs: 15 * 60 * 1000, max: 20, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'too_many_attempts' } }));

  function requireClusterSecret(req, res, next) {
    res.set('X-Cluster-Time', String(Date.now())); // for a computer whose clock is off
    if (!clusterRequestOk({ secret: CLUSTER_SECRET, headers: req.headers, method: req.method, path: req.originalUrl, body: req.rawBody?.toString() })) {
      return res.status(403).json({ error: 'forbidden' });
    }
    next();
  }

  // Who is answering the public address. A computer that is serving asks this through the public address too: when
  // another computer answers, both are serving, and active_since says which one took over more recently.
  app.get('/internal/whoami', requireClusterSecret, (_req, res) => {
    const sup = readSupervisorState();
    res.json({ hostname: os.hostname(), pid: process.pid, startedAt: START_TIME, active_since: sup?.state === 'active' ? sup.since : null, version: VERSION });
  });

  app.post('/internal/heartbeat', requireClusterSecret, (req, res) => {
    const { hostname, state, version } = req.body || {};
    const name = String(hostname || '').slice(0, 100);
    if (name && name !== os.hostname()) members.set(name, { hostname: name, state: String(state || 'standby').slice(0, 20), version: String(version || '').slice(0, 20), last_seen: new Date().toISOString() });
    // A standby fetches the sign-ins only when this changes.
    let store = null;
    try { store = crypto.createHash('sha256').update(fs.readFileSync(OAUTH_STORE_PATH)).digest('hex'); } catch { /* none yet */ }
    res.json({ hostname: os.hostname(), pid: process.pid, startedAt: START_TIME, version: VERSION, store });
  });

  app.get('/internal/cluster', requireClusterSecret, (_req, res) => res.json({ members: clusterList() }));

  app.get('/internal/status', requireClusterSecret, async (_req, res) => {
    res.json({ ...(await statusData()), supervisor: readSupervisorState() });
  });

  app.get('/internal/sessions', requireClusterSecret, (_req, res) => res.json({ sessions: auth ? auth.listSessions() : [] }));
  app.delete('/internal/sessions/:id', requireClusterSecret, (req, res) => res.json({ signed_out: Boolean(auth?.revokeClient(req.params.id)) }));
  app.delete('/internal/sessions', requireClusterSecret, (_req, res) => res.json({ signed_out: auth ? auth.revokeAll() : 0 }));
  app.post('/internal/prune', requireClusterSecret, (_req, res) => res.json(auth ? auth.prune() : { removed_apps: 0, removed_tokens: 0 }));

  app.get('/internal/handoff', requireClusterSecret, (_req, res) => {
    // No sign-ins here is not the same as nobody signed in: an empty answer would wipe the other computer's good copy.
    let store = null;
    try { store = loadStore(OAUTH_STORE_PATH, log); } catch (e) { log(`could not read the sign-ins: ${e.message}`); }
    if (store) res.json(store);
    else res.status(503).json({ error: 'no_sign_ins_here' });
  });

  // A request can name the computer it is meant for. When two computers share the public address it can land on
  // either one, so the other refuses it. One that names nobody (takeover, older versions) steps down whoever gets it.
  app.post('/internal/step-down', requireClusterSecret, (req, res) => {
    const { hostname, pid } = req.body || {};
    if (hostname !== undefined && (String(hostname) !== os.hostname() || Number(pid) !== process.pid)) {
      res.status(409).json({ error: 'not_me', hostname: os.hostname(), pid: process.pid });
      return;
    }
    log('received step-down request; exiting for handoff');
    res.json({ ok: true });
    setTimeout(() => finish(42), 200);
  });

  // GET opens a standalone, long-lived SSE stream for server-initiated push
  // notifications (spec-optional). This server never pushes anything to the
  // client, and a request designed to stay open forever would hold a server
  // open for nothing. Reject it fast instead of letting it hang.
  // DELETE ends a session, and there are none here.
  const onlyPost = (_req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method Not Allowed: this server only answers POST' } });
  };
  app.get('/mcp', onlyPost);
  app.delete('/mcp', onlyPost);
  app.use('/mcp', (req, res, next) => (originAllowed(req.headers.origin) ? next()
    : res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This website may not use this server. Its owner can add it to CANVAS_MCP_ALLOWED_ORIGINS.' } })));
  app.post('/mcp', mcpAuthMiddleware, express.json({ limit: MCP_BODY_LIMIT }), (_req, res, next) => { answering++; res.on('close', () => { answering--; }); next(); }, processMcp);
  // Public, so the setup app and uptime checkers can see the server is up. It says nothing about your account.
  // Anyone can call this, so through the tunnel it only says the server is up. The version and whether sign-in is on
  // are for doctor and status on this computer: a loopback connection that no proxy forwarded.
  const fromThisComputer = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'] && !req.headers.forwarded;
  app.get('/healthz', (req, res) => res.json(fromThisComputer(req)
    ? { ok: true, tools: registry.length, auth_enabled: AUTH_ENABLED, version: VERSION, profile: cfg.profile }
    : { ok: true, tools: registry.length }));
  app.get('/', (_req, res) => res.type('text').send(`This is a Canvas MCP server, and it is running. AI apps connect to this address with /mcp at the end.${AUTH_ENABLED ? ' To see how it is doing, open /status.' : ''}\n`));
  answerErrors(app);

  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => finish(0));
  if (process.channel) followSupervisor();
  listener = app.listen(PORT, HOST, (err) => {
    if (err) {
      log(err.code === 'EADDRINUSE'
        ? `Can't start: port ${PORT} is already used by another program, most likely an older copy of this server. Stop it (canvas-lms-mcp-remote stop, or restart the computer), or set CANVAS_MCP_PORT to another number.`
        : `Can't start: could not listen on ${HOST}:${PORT} (${err.message})`);
      process.exit(PORT_PROBLEM_EXIT);
    }
    log(`ready on http://${HOST}:${PORT}/mcp`);
    // Only the computer that is serving runs this, so phone alerts are never sent twice.
    if (cfg.token && cfg.api) alerts = startAlerts({ canvas: built.canvas, log, baseUrl: cfg.base });
  });
}

// When the app that started this closes, writing to it fails. Without these, reporting that failure fails too, forever.
for (const pipe of [process.stdout, process.stderr]) pipe.on('error', () => {});
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e?.stack || e}`));

main().catch((e) => { log(`fatal: ${e.stack || e.message}`); process.exit(1); });
