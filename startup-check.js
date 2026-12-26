// What the HTTP server refuses to start with. A public address without a real password would put your Canvas on the
// internet, so these stop it with a clear message instead of carrying on. Used by index.js, supervisor.js and doctor.js.
// stdio mode skips this: nothing listens on a port there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfig } from './core/config.js';
import { base32Decode } from './totp.js';

const SETTING = { ngrok: 'CANVAS_MCP_NGROK_PATH', cloudflared: 'CANVAS_MCP_CLOUDFLARED_PATH' };
// Where Homebrew (Apple silicon and Intel), snap, Linuxbrew and hand installs put programs. A launch agent or service
// can start with a PATH that has none of these, so they're checked whatever PATH says.
const USUAL = (home) => ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin', '/home/linuxbrew/.linuxbrew/bin', path.posix.join(home, '.local', 'bin'), path.posix.join(home, 'bin')];

/** Whether a program is there. Ones from the Microsoft Store are aliases that existsSync can't follow. */
export const isThere = (file) => fs.existsSync(file) || Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));

/** The public address without a slash or the /mcp that AI apps ask for, which people paste along with it. */
export const publicAddress = (value) => String(value || '').trim().replace(/\/+$/, '').replace(/\/mcp$/i, '').replace(/\/+$/, '');

/** Which tunnel the settings ask for: ngrok (when not set), cloudflared or none. Null when it can't be read. */
export function tunnelKind(env = process.env) {
  const v = String(env.CANVAS_MCP_TUNNEL || '').trim().toLowerCase();
  return { '': 'ngrok', ngrok: 'ngrok', cloudflare: 'cloudflared', cloudflared: 'cloudflared', none: 'none' }[v] || null;
}

/** What is wrong with a public address, or null. */
function addressProblem(address) {
  if (/^https:\/\/your-/i.test(address)) return 'CANVAS_MCP_PUBLIC_URL is still the example address. Put your own ngrok or Cloudflare address there.';
  let u = null;
  try { u = new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`); } catch { /* not an address at all */ }
  if (u && u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return null; // trying it out on this computer
  if (u && address === `https://${u.host}`) return null;
  return `CANVAS_MCP_PUBLIC_URL is "${address}", which can't work. Write it like this: https://${u?.hostname.includes('.') ? u.host : 'your-name.ngrok-free.dev'}`;
}

/**
 * Where the tunnel program ('ngrok' or 'cloudflared') is: the path in the settings, then on Windows the winget install,
 * then every folder on PATH, then the Microsoft Store's folder or the usual install folders. Returns { path, how }, where how is 'setting', 'found' or
 * 'missing' (path is then what was tried first).
 */
export function findTunnelProgram(kind, { env = process.env, platform = process.platform, exists = isThere, home = os.homedir() } = {}) {
  if (env[SETTING[kind]]) return { path: env[SETTING[kind]], how: 'setting' };
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  const file = windows ? `${kind}.exe` : kind;
  const winget = windows ? p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links', file) : null;
  const store = windows ? p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Microsoft', 'WindowsApps', file) : null;
  const onPath = String(env.PATH || env.Path || '').split(windows ? ';' : ':').filter(Boolean);
  const candidates = [winget, ...onPath.map((d) => p.join(d, file)), store, ...(windows ? [] : USUAL(home).map((d) => p.join(d, file)))].filter(Boolean);
  const found = candidates.find((c) => { try { return exists(c); } catch { return false; } });
  return found ? { path: found, how: 'found' } : { path: winget || kind, how: 'missing' };
}

const NGROK_SAYS = {
  121: 'Your ngrok program is too old. Run: ngrok update',
  725: 'Your ngrok account has used up its traffic for this month, so the address stops working until next month. Cloudflare Tunnel has no such limit (CANVAS_MCP_TUNNEL=cloudflared).',
  727: 'Your ngrok account has used up its requests for this month, so the address stops working until next month. Cloudflare Tunnel has no such limit (CANVAS_MCP_TUNNEL=cloudflared).',
  3200: 'No computer is serving this address right now. Start the server: canvas-lms-mcp-remote (or "canvas-lms-mcp-remote restart").',
  8012: 'The tunnel is up, but the server behind it isn\'t answering. Wait a minute, then look at "canvas-lms-mcp-remote logs".',
};
/** What went wrong when ngrok answers instead of the server, or null. */
export function ngrokTrouble(headers, text = '') {
  const code = /ERR_NGROK_(\d+)/.exec(`${headers.get('ngrok-error-code') || ''} ${text}`)?.[1];
  return code ? NGROK_SAYS[code] || `ngrok answered with an error: https://ngrok.com/docs/errors/err_ngrok_${code}` : null;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const EXAMPLE_VALUE = /^(paste_your|choose_a|generate_a|a_long_random|another_long_random|same_(password|secret)_as)/i; // values .env.example, the guide and the website show, or used to
const GOOD_PASSWORD = 12;
const GOOD_SECRET = 16;

/**
 * How often the computers in a group check on each other. All of it goes through the tunnel, and ngrok's free plan
 * allows 20,000 requests a month before it refuses everyone until the next one, so on ngrok a standby asks every five
 * minutes, and only asks again quickly once an answer is missing. Only one computer can hold an ngrok address, so the
 * one that is serving has no need to check that nobody else is.
 */
export function failoverTiming(env = process.env, tunnel = 'ngrok') {
  const silence = Math.max(10, Number(env.CANVAS_MCP_FAILOVER_SECONDS) || (tunnel === 'ngrok' ? 330 : 50)) * 1000;
  const retryMs = Math.max(5000, Math.min(25000, silence / 2));
  return { watchSelf: tunnel !== 'ngrok', pollMs: Math.max(5000, silence - retryMs), retryMs };
}

/**
 * Returns { errors: [{ key, message }], warnings: [text] }. Any error means don't start. A short password only warns
 * for now: the setup app accepts one, and refusing it outright would take a working server offline during an update.
 */
export function startupProblems(env = process.env) {
  const errors = [];
  const warnings = [];
  const refuse = (key, message) => errors.push({ key, message });
  const host = String(env.CANVAS_MCP_HOST || '127.0.0.1').trim();
  const publicUrl = publicAddress(env.CANVAS_MCP_PUBLIC_URL);
  const password = String(env.CANVAS_MCP_PASSWORD || '').trim();
  const secret = String(env.CANVAS_MCP_CLUSTER_SECRET || '').trim();

  if (!publicUrl && !LOOPBACK.has(host)) {
    refuse('CANVAS_MCP_PUBLIC_URL', `CANVAS_MCP_HOST is ${host}, so other computers can reach this server, but sign-in only turns on with CANVAS_MCP_PUBLIC_URL and CANVAS_MCP_PASSWORD. Set both, or use 127.0.0.1.`);
  }
  if (publicUrl && !password) refuse('CANVAS_MCP_PASSWORD', 'CANVAS_MCP_PUBLIC_URL is set but CANVAS_MCP_PASSWORD is empty, so anyone who finds the address could use your Canvas. Set a password in .env.');
  else if (publicUrl && EXAMPLE_VALUE.test(password)) refuse('CANVAS_MCP_PASSWORD', 'CANVAS_MCP_PASSWORD is still an example value from the instructions, which anyone can look up. "canvas-lms-mcp-remote rotate-password" makes a strong one for you.');
  else if (publicUrl && password.length < GOOD_PASSWORD) warnings.push(`The password is short. Use ${GOOD_PASSWORD} or more characters ("canvas-lms-mcp-remote rotate-password" makes a strong one). A later version will refuse short ones.`);

  const wrongAddress = publicUrl && addressProblem(publicUrl);
  if (wrongAddress) refuse('CANVAS_MCP_PUBLIC_URL', wrongAddress);
  if (!tunnelKind(env)) refuse('CANVAS_MCP_TUNNEL', `CANVAS_MCP_TUNNEL is "${env.CANVAS_MCP_TUNNEL}". It can be ngrok, cloudflared or none.`);
  if (String(env.CANVAS_MCP_TOTP_SECRET || '').trim()) {
    let bytes = 0;
    try { bytes = base32Decode(env.CANVAS_MCP_TOTP_SECRET).length; } catch { /* a character that isn't allowed */ }
    if (bytes < 10) refuse('CANVAS_MCP_TOTP_SECRET', 'CANVAS_MCP_TOTP_SECRET was copied wrong (it only has the letters A to Z and the digits 2 to 7), so nobody could sign in. Make a new one with "canvas-lms-mcp-remote totp-setup", or empty it to turn two-factor codes off.');
  }

  if (secret && EXAMPLE_VALUE.test(secret)) refuse('CANVAS_MCP_CLUSTER_SECRET', 'CANVAS_MCP_CLUSTER_SECRET is still an example value from the instructions, which anyone can look up. Put a long random value in .env, the same on every computer.');
  else if (secret && secret.length < GOOD_SECRET) refuse('CANVAS_MCP_CLUSTER_SECRET', `CANVAS_MCP_CLUSTER_SECRET is too short. Use ${GOOD_SECRET} or more random characters in .env, the same on every computer.`);

  const { settingsProblem } = readConfig(env, { readStore: () => '' });
  if (settingsProblem) refuse('settings', settingsProblem);
  return { errors, warnings };
}
