#!/usr/bin/env node
// Command-line entry for the npm package. Run it from the folder that holds your .env.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.cwd();
const ENV_FILE = path.join(DIR, '.env');
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version;
const args = process.argv.slice(2);
// Options that take a value: the value after them is never the command, so `--log-file supervisor.log` alone starts it.
const VALUE_OPTIONS = new Set(['--log-file', '--name', '--lines', '--password']);
const positional = args.filter((a, i) => !a.startsWith('-') && !VALUE_OPTIONS.has(args[i - 1]));
const cmd = positional[0] || 'start';
const rest = positional.slice(1);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const stdio = flag('--stdio') || cmd === 'stdio' || process.env.CANVAS_MCP_TRANSPORT === 'stdio';

const usage = `canvas-lms-mcp-remote ${VERSION}: self-hosted Canvas LMS MCP server

Run these from the folder that holds your .env (it also stores logins and logs):

Running it
  canvas-lms-mcp-remote init              Create a .env template here
  canvas-lms-mcp-remote                   Start the supervisor: server + tunnel + failover (add --log-file supervisor.log)
  canvas-lms-mcp-remote serve             Start only the HTTP server on 127.0.0.1 (no tunnel)
  canvas-lms-mcp-remote install-service   Start it automatically when you sign in (Windows, Linux or macOS)
  canvas-lms-mcp-remote uninstall-service Stop starting it automatically
  canvas-lms-mcp-remote stop | restart    Stop the running supervisor, or stop and start it again
  canvas-lms-mcp-remote uninstall         Stop it, remove the startup service and say how to remove the package
  canvas-lms-mcp-remote profile [name]    Show the tool profiles, or switch to one (then restart)

Checking on it
  canvas-lms-mcp-remote status            Is it running, which computer is serving, who is signed in
  canvas-lms-mcp-remote logs [-f]         Show the end of the log (-f keeps following it)
  canvas-lms-mcp-remote doctor            Check the settings, token, tunnel and startup service, and say how to fix problems
  canvas-lms-mcp-remote test-alert        Send a test phone alert using the alert settings in .env

Security and sign-ins
  canvas-lms-mcp-remote sessions                 List signed-in apps
  canvas-lms-mcp-remote sessions sign-out <id>   Sign one app out (or: sessions sign-out-all)
  canvas-lms-mcp-remote rotate-password          Make a new password and sign every app out (--password asks for one of your own)
  canvas-lms-mcp-remote totp-setup | totp-off    Turn two-factor codes on or off for the login page

Several computers
  canvas-lms-mcp-remote cluster           List the computers in your group and which one is serving
  canvas-lms-mcp-remote takeover          Make this computer the one that serves

  canvas-lms-mcp-remote --stdio           Serve over stdin/stdout (for directory checks)

Guide: https://github.com/Fireiscoolsolo/canvas-lms-mcp-server#quick-start`;

const say = (s = '') => console.log(s);
const fail = (msg) => { console.error(msg); process.exit(1); };

async function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) fail(`There is no .env in ${DIR}. Run this from your settings folder, or run "canvas-lms-mcp-remote init".`);
  (await import('dotenv')).default.config({ path: ENV_FILE, quiet: true });
  return process.env;
}

/** Call the serving computer's /internal endpoint through the public address. */
async function internal(env, pathname, method = 'GET') {
  const { callCluster } = await import('./cluster-auth.js');
  const { ngrokTrouble, publicAddress } = await import('./startup-check.js');
  const base = publicAddress(env.CANVAS_MCP_PUBLIC_URL);
  if (!base || !env.CANVAS_MCP_CLUSTER_SECRET) throw new Error('CANVAS_MCP_PUBLIC_URL and CANVAS_MCP_CLUSTER_SECRET must be set in .env.');
  const res = await callCluster(base, env.CANVAS_MCP_CLUSTER_SECRET, pathname, { method, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  const trouble = res.ok ? null : ngrokTrouble(res.headers, text);
  if (trouble) throw new Error(trouble);
  if (res.status === 403) throw new Error('The server refused the cluster secret. CANVAS_MCP_CLUSTER_SECRET must match on every computer.');
  if (res.status === 429) throw new Error('The server is locked for this address after too many wrong cluster secrets. Fix CANVAS_MCP_CLUSTER_SECRET, wait 15 minutes and try again.');
  if (!res.ok) throw new Error(`The server answered HTTP ${res.status}. Is it running? Try "canvas-lms-mcp-remote status".`);
  try { return JSON.parse(text); } catch { throw new Error(`Something else answers at ${base}, not this server. Check CANVAS_MCP_PUBLIC_URL.`); }
}

const readState = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'supervisor-state.json'), 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const when = (t) => (t ? new Date(t).toLocaleString() : 'never');

/** Whether the supervisor from the state file is still there: after a crash or a power cut the file still says "active". */
function isRunning(s) {
  if (!s || s.state === 'stopped') return false;
  if (!s.pid) return true; // written by a version that didn't say
  try { process.kill(s.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } // there, but another account's
}

/** Ask for something without showing what is typed. */
function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const rl = readline.createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true });
    rl.question('', (answer) => { rl.close(); say(); resolve(answer); });
  });
}

/** Ask the local supervisor to stop (it watches for stop.flag) and wait until it has. */
async function stopLocal() {
  if (!isRunning(readState())) return false;
  fs.writeFileSync(path.join(DIR, 'stop.flag'), new Date().toISOString());
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    if (readState()?.state === 'stopped') return true;
  }
  fs.rmSync(path.join(DIR, 'stop.flag'), { force: true });
  const byHand = { win32: 'End the "Node.js" task in Task Manager', darwin: 'Quit "node" in Activity Monitor' }[process.platform] || 'Stop it with: pkill -f supervisor.js';
  throw new Error(`The supervisor didn't stop within 20 seconds (it may be an older version that doesn't know "stop"). ${byHand}, then try again.`);
}

/** Restart the server from this folder through its startup service, and wait until it answers. False when it can't. */
async function restartHere() {
  if (!isRunning(readState())) return false;
  const { serviceInfo, startService } = await import('./service.js');
  const name = option('--name');
  const svc = serviceInfo({ name });
  if (!svc.installed || (svc.dir && path.resolve(svc.dir) !== path.resolve(DIR))) return false;
  say('Restarting the server...');
  await stopLocal();
  if (!startService({ name })) return false;
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    const s = readState();
    if (s?.state === 'active' && Date.now() - Date.parse(s.since) > 15000) return true; // the tunnel had time to come up
  }
  return false;
}

const commands = {
  async init() {
    if (fs.existsSync(ENV_FILE)) return say(`.env already exists in ${DIR}, leaving it unchanged.`);
    const { writePrivate } = await import('./env-file.js');
    writePrivate(ENV_FILE, fs.readFileSync(path.join(PKG_DIR, '.env.example'), 'utf8'));
    say(`Created ${ENV_FILE}\nFill in your Canvas token, ngrok domain, password and cluster secret, then run: canvas-lms-mcp-remote\nOn Windows and Mac, the Canvas MCP Installer Assistant can do all of this for you: https://fireiscoolsolo.github.io/canvas-lms-mcp-local/app/`);
  },

  async 'test-alert'() {
    await loadEnv();
    const { sendTestAlert } = await import('./alerts.js');
    const { channels, failed, problems } = await sendTestAlert();
    say(`Sent a test alert via ${channels.join(', ')}. Check your phone.`);
    for (const f of failed) say(`Not sent: ${f}`);
    for (const p of problems) say(`! ${p}`);
  },

  async status() {
    const env = await loadEnv();
    const s = readState();
    say(`This computer: ${s && !isRunning(s) ? `not running${s.state === 'stopped' ? '' : ' (it ended without stopping properly; start it again)'}` : s ? `${s.state} since ${when(s.since)} (version ${s.version}, tunnel ${s.tunnel})` : 'the supervisor has not run from this folder yet'}`);
    try {
      const local = await fetch(`http://127.0.0.1:${env.CANVAS_MCP_PORT || 3939}/healthz`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
      say(`Local server: running, ${local.tools} tools${local.profile ? ` (profile ${local.profile})` : ''}`);
    } catch { say('Local server: not running on this computer'); }
    try {
      const st = await internal(env, '/internal/status');
      say(`\nPublic address: ${st.public_url} (served by ${st.hostname}, up ${st.uptime})`);
      say(`Canvas: ${st.canvas_slow ? 'not answering right now' : st.canvas_user ? `signed in as ${st.canvas_user}` : 'not connected'}${st.token?.days_left != null ? `, token expires in ${st.token.days_left} days` : ''}`);
      say(`Phone alerts: ${st.alerts.on ? `on via ${st.alerts.channels.join(', ')}` : 'off'}${st.alerts.failing?.length ? ` (not arriving on ${st.alerts.failing.join('; ')})` : ''}`);
      say(`Signed-in apps: ${st.sessions.filter((x) => x.signed_in).map((x) => x.app).join(', ') || 'none'}`);
      if (st.cluster.length > 1) say(`Computers: ${st.cluster.map((m) => `${m.hostname} (${m.state})`).join(', ')}`);
      if (st.problems.length) say(`\nRecent problems:\n${st.problems.slice(-5).map((p) => `  ${when(p.at)}  ${p.line}`).join('\n')}`);
      say(`\nStatus page: ${st.public_url}/status`);
    } catch (e) { say(`\nPublic address: not reachable (${e.message})`); }
  },

  async logs() {
    const file = readState()?.log_file || path.resolve(DIR, process.env.CANVAS_MCP_LOG_FILE || 'supervisor.log');
    if (!fs.existsSync(file)) fail(`There is no ${file}. The server writes a log when it is started with --log-file supervisor.log, as install-service does.${process.platform === 'linux' ? ' If you made the service yourself, try: journalctl --user -u canvas-mcp-remote' : ''}`);
    const lines = Number(option('--lines') || 60);
    say(fs.readFileSync(file, 'utf8').split('\n').slice(-lines - 1).join('\n'));
    if (!flag('-f') && !flag('--follow')) return;
    let size = fs.statSync(file).size;
    fs.watchFile(file, { interval: 1000 }, (cur) => {
      if (cur.size < size) size = 0; // rotated
      if (cur.size > size) {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(cur.size - size);
        fs.readSync(fd, buf, 0, buf.length, size);
        fs.closeSync(fd);
        process.stdout.write(buf.toString('utf8'));
        size = cur.size;
      }
    });
  },

  async doctor() {
    const { runDoctor } = await import('./doctor.js');
    process.exitCode = await runDoctor({ dir: DIR, version: VERSION });
  },

  async 'install-service'() {
    const { installService } = await import('./service.js');
    const r = installService({ dir: DIR, name: option('--name') });
    say(`Installed the ${r.kind}${r.name ? ` "${r.name}"` : ''}. ${r.note}\nIt writes supervisor.log in ${DIR} and rotates it at 5 MB.`);
  },

  async 'uninstall-service'() {
    const { removeService } = await import('./service.js');
    say(removeService({ name: option('--name') }));
  },

  async stop() {
    say((await stopLocal()) ? 'Stopped.' : 'It is not running from this folder.');
  },

  async restart() {
    await stopLocal();
    const { startService } = await import('./service.js');
    if (startService({ name: option('--name') })) say('Restarted through the startup service.');
    else say('Stopped. There is no startup service to start it again; run "canvas-lms-mcp-remote" (or install-service) to start it.');
  },

  async uninstall() {
    await stopLocal().catch((e) => say(e.message));
    const { removeService } = await import('./service.js');
    say(`${removeService({ name: option('--name') })}\nTo remove the program: npm uninstall -g canvas-lms-mcp-remote\nYour settings folder (${DIR}) still holds .env, logins and logs; delete it when you no longer need it.\nAlso remove the Canvas connector from your AI apps, and delete the Canvas token in Canvas (Account > Settings).`);
  },

  async sessions() {
    const env = await loadEnv();
    const [action, id] = rest;
    if (action === 'sign-out' && id) return say((await internal(env, `/internal/sessions/${encodeURIComponent(id)}`, 'DELETE')).signed_out ? 'Signed out.' : 'No app with that ID.');
    if (action === 'sign-out-all') return say(`Signed out ${(await internal(env, '/internal/sessions', 'DELETE')).signed_out} app(s).`);
    if (action === 'tidy') { const r = await internal(env, '/internal/prune', 'POST'); return say(`Removed ${r.removed_apps} unused app(s) and ${r.removed_tokens} expired token(s).`); }
    const { sessions } = await internal(env, '/internal/sessions');
    if (!sessions.length) return say('No apps have signed in.');
    for (const s of sessions) say(`${s.signed_in ? '●' : '○'} ${s.app}  last used ${when(s.last_used)}  id ${s.client_id}`);
    say('\nSign one out with: canvas-lms-mcp-remote sessions sign-out <id>');
  },

  async 'rotate-password'() {
    const env = await loadEnv();
    const { setEnvValues } = await import('./env-file.js');
    // Typed after the option it would stay in the terminal's history, so without a value it is asked for.
    const own = flag('--password') ? option('--password') || await askHidden('New password (it stays hidden): ') : null;
    const password = own ?? crypto.randomBytes(18).toString('base64url');
    if (password.length < 12) fail('Use a password of at least 12 characters.');
    const backup = setEnvValues(ENV_FILE, { CANVAS_MCP_PASSWORD: password });
    say(`New password saved in .env (old file backed up to ${backup})${own ? '.' : `:\n\n  ${password}\n`}`);
    // The running server knows only the old password. Signing everyone out before it restarts would let someone who
    // has that password straight back in.
    const restarted = await restartHere();
    const signOut = () => internal(env, '/internal/sessions', 'DELETE').then((r) => r.signed_out).catch(() => null);
    const signedOut = flag('--keep-sessions') || !restarted ? null : await signOut();
    if (restarted) say('Restarted the server, so the old password no longer works.');
    else say('\nRestart the server so it uses the new password: canvas-lms-mcp-remote restart');
    if (signedOut !== null) say(`Signed out ${signedOut} app(s); they will ask for the new password.`);
    else if (!flag('--keep-sessions')) say('After that, sign every app out: canvas-lms-mcp-remote sessions sign-out-all');
    say('If you run this on more than one computer, put the same CANVAS_MCP_PASSWORD in each computer\'s .env (the setup app\'s Auto update can do it), or the old password keeps working when another computer takes over.');
  },

  async 'totp-setup'() {
    await loadEnv();
    const { generateSecret, otpauthUrl } = await import('./totp.js');
    const { setEnvValues } = await import('./env-file.js');
    const secret = generateSecret();
    setEnvValues(ENV_FILE, { CANVAS_MCP_TOTP_SECRET: secret });
    say(`Two-factor codes are on. Add this to your authenticator app (Google Authenticator, Microsoft Authenticator, 1Password...):\n\n  Secret: ${secret}\n  Link:   ${otpauthUrl(secret)}\n`);
    say('Restart the server (canvas-lms-mcp-remote restart). After that, signing in and the status page ask for the 6-digit code.');
    say('On other computers in your group, put the same CANVAS_MCP_TOTP_SECRET in their .env.');
  },

  async 'totp-off'() {
    await loadEnv();
    const { setEnvValues } = await import('./env-file.js');
    setEnvValues(ENV_FILE, { CANVAS_MCP_TOTP_SECRET: null });
    say('Two-factor codes are off. Restart the server (canvas-lms-mcp-remote restart) to apply it.');
  },

  async profile() {
    if (!fs.existsSync(ENV_FILE)) fail(`There is no .env in ${DIR}. Run this from your settings folder, or run "canvas-lms-mcp-remote init".`);
    const { readEnv, setEnvValues } = await import('./env-file.js');
    const { PROFILES, resolveProfile, profileIncludes, profileChoices, isUnset } = await import('./core/profiles.js');
    // Read .env itself, not the environment, so a CANVAS_PROFILE set in this terminal can't hide what the file says.
    const env = readEnv(ENV_FILE) || {};
    const current = resolveProfile(env.CANVAS_PROFILE);
    const want = rest[0];
    if (want === undefined) {
      const { createCanvasServer } = await import('./core/index.js');
      const built = createCanvasServer({ env: {}, version: VERSION });
      const all = [...built.registry, ...built.leftOut];
      say(current
        ? `Tool profile: ${current.title} (${current.id}, number ${current.number})${isUnset(env.CANVAS_PROFILE) ? ', because CANVAS_PROFILE is not set' : ''}`
        : `CANVAS_PROFILE is "${env.CANVAS_PROFILE}", which this version can't read, so the server won't start. Pick one below.`);
      say('');
      for (const p of PROFILES) say(`${p.id === current?.id ? '●' : ' '} ${p.number}  ${p.id.padEnd(10)} ${String(all.filter((t) => profileIncludes(p, t)).length).padStart(3)} tools  ${p.summary}`);
      return say('\nSwitch with: canvas-lms-mcp-remote profile <name or number>');
    }
    const chosen = isUnset(want) ? null : resolveProfile(want);
    if (!chosen) fail(`"${want}" isn't a tool profile. Use one name or number: ${profileChoices()}. Nothing was changed.`);
    const saved = chosen.id === 'full' ? isUnset(env.CANVAS_PROFILE) : String(env.CANVAS_PROFILE).trim() === chosen.id;
    if (saved) return say(`Already using ${chosen.title} (${chosen.id}). Nothing to change.`);
    // The name, never the number: it reads clearly in .env, and the full set is the default, so it needs no line.
    const backup = setEnvValues(ENV_FILE, { CANVAS_PROFILE: chosen.id === 'full' ? null : chosen.id });
    say(`Saved ${chosen.title} (${chosen.id}) in .env${backup ? ` (old file backed up to ${backup})` : ''}.`);
    say('Restart the server so it uses it: canvas-lms-mcp-remote restart');
    say('If you run this on more than one computer, use the same profile on each, or the tools change when another computer takes over.');
  },

  async cluster() {
    const env = await loadEnv();
    const { members } = await internal(env, '/internal/cluster');
    for (const m of members) say(`${m.state === 'active' ? '●' : '○'} ${m.hostname}  ${m.state === 'active' ? 'serving' : m.state}  version ${m.version || '?'}  last heard ${when(m.last_seen)}`);
  },

  async takeover() {
    const s = readState();
    if (!isRunning(s)) fail('The supervisor isn\'t running on this computer. Start it first (canvas-lms-mcp-remote, or install-service).');
    if (s.state === 'active') return say('This computer is already the one serving.');
    fs.writeFileSync(path.join(DIR, 'takeover.flag'), new Date().toISOString());
    say('Asked this computer to take over. It will be serving in about 30 seconds; watch with "canvas-lms-mcp-remote logs -f".');
  },
};

if (flag('--help') || flag('-h') || cmd === 'help') {
  say(usage);
} else if (flag('--version') || flag('-v')) {
  say(VERSION);
} else if (stdio) {
  process.env.CANVAS_MCP_TRANSPORT = 'stdio';
  await import('./index.js');
} else if (cmd === 'serve') {
  await import('./index.js');
} else if (cmd === 'start') {
  await import('./supervisor.js');
} else if (commands[cmd]) {
  try {
    await commands[cmd]();
  } catch (e) {
    fail(e.message);
  }
} else {
  console.error(`Unknown command: ${cmd}\n\n${usage}`);
  process.exit(1);
}
