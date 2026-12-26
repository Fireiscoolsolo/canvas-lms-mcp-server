// Server settings from environment variables, shared by the Local and Remote servers.
//
//   CANVAS_API_TOKEN       Personal access token (Canvas > Settings > New Access Token)
//   CANVAS_API_TOKEN_FILE  Or: path to a file that holds only the token
//   CANVAS_TOKEN_STORE     Or: "keychain" to read it from Windows Credential Manager / macOS Keychain / secret-tool
//   CANVAS_BASE_URL        e.g. https://yourschool.instructure.com (with or without /api/v1)
//   CANVAS_ALLOW_WRITES    false (or 0, no, off) removes every tool that changes Canvas. personal keeps only the changes
//                          nobody else sees (planner notes, stars, marking as read). Default: true
//   CANVAS_PROFILE         Which tools to turn on, by name or number (core/profiles.js). Default: full, every tool
//   CANVAS_TOOLS           Only these groups or tool names, comma-separated, e.g. "grades,planning,whoami"
//   CANVAS_DISABLE_TOOLS   Leave out these groups or tool names, comma-separated
//   CANVAS_CACHE_TTL       Cache lifetime in seconds. Default: 60
//   CANVAS_TIMEZONE        IANA time zone for dates. Default: this computer's
//   CANVAS_DOWNLOAD_DIR    Where download tools save files
//   CANVAS_MAX_RESPONSE_CHARS  Longest answer a tool returns before it is cut, in characters. Default: 100000
//   CANVAS_IP_FAMILY       4 or 6 uses only that kind of address. Default: both
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeBase } from './canvas-client.js';
import { accountName, readStoredToken, storeName } from './token-store.js';
import { resolveProfile, profileById, profileChoices, FALLBACK_PROFILE, isUnset as blank } from './profiles.js';

const list = (v) => {
  const items = String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return items.length ? new Set(items) : null;
};

/** Where the token comes from, and the token itself. Never throws: problems come back as `tokenError`. */
export function resolveToken(env = process.env, options = {}) {
  const found = findToken(env, options);
  // Anything else would end up inside a network error, together with the token.
  if (/[^\x21-\x7e]/.test(found.token)) return { ...found, token: '', tokenError: 'The Canvas token has a space, a line break or a special character in it, so it was copied wrong. Copy it again from Canvas, with nothing before or after it.' };
  return found;
}

/** The values of CANVAS_TOKEN_STORE that mean the password store. */
export const STORE_NAMES = /^(keychain|keyring|credential-?manager|os)$/i;

function findToken(env, { readStore = readStoredToken } = {}) {
  if (env.CANVAS_API_TOKEN) return { token: String(env.CANVAS_API_TOKEN).trim(), tokenSource: 'env' };
  if (env.CANVAS_API_TOKEN_FILE) {
    const tokenFile = path.resolve(env.CANVAS_API_TOKEN_FILE);
    try {
      return { token: fs.readFileSync(tokenFile, 'utf8').trim(), tokenSource: 'file', tokenFile };
    } catch (e) {
      return { token: '', tokenSource: 'file', tokenError: `Couldn't read CANVAS_API_TOKEN_FILE (${env.CANVAS_API_TOKEN_FILE}): ${e.code || e.message}` };
    }
  }
  if (STORE_NAMES.test(String(env.CANVAS_TOKEN_STORE || ''))) {
    try {
      const token = readStore({ account: accountName(env.CANVAS_ACCOUNT) });
      return token ? { token, tokenSource: 'keychain' } : { token: '', tokenSource: 'keychain', tokenError: `No Canvas token is saved in ${storeName()}. Run: npx canvas-lms-mcp-local setup` };
    } catch (e) {
      return { token: '', tokenSource: 'keychain', tokenError: e.message };
    }
  }
  return { token: '', tokenSource: 'none' };
}

export const ipFamilyFrom = (env = process.env) => (['4', '6'].includes(String(env.CANVAS_IP_FAMILY).trim()) ? Number(env.CANVAS_IP_FAMILY) : null);

const YES = new Set(['true', '1', 'yes', 'on']);
const NO = new Set(['false', '0', 'no', 'off']);

/**
 * The settings that restrict what the server may do. A value nobody can read must never mean "no restriction", so it
 * falls back to the safe choice and is reported: tools refuse with the message, and Remote won't start.
 * Changes are on only when CANVAS_ALLOW_WRITES and the profile both allow them: the stricter one wins.
 */
function readLimits(env) {
  const problems = [];
  const writes = String(env.CANVAS_ALLOW_WRITES ?? '').trim().toLowerCase();
  const personal = writes === 'personal';
  const writesOn = blank(env.CANVAS_ALLOW_WRITES) || YES.has(writes) || personal;
  if (!writesOn && !NO.has(writes)) problems.push(`CANVAS_ALLOW_WRITES is set to "${env.CANVAS_ALLOW_WRITES}", which this server can't read. Use true, personal or false.`);
  const chosen = resolveProfile(env.CANVAS_PROFILE);
  if (!chosen) problems.push(`CANVAS_PROFILE is set to "${env.CANVAS_PROFILE}", which this server can't read. Use one name or number: ${profileChoices()}.`);
  const profile = chosen || profileById(FALLBACK_PROFILE);
  return {
    allowWrites: writesOn && profile.writes,
    writesSetting: writesOn,
    personalOnly: personal && profile.writes,
    profile: profile.id,
    profileNumber: profile.number,
    profileTitle: profile.title,
    profileTools: profile.tools === 'all' ? null : new Set(profile.tools),
    settingsProblem: problems.join(' '),
  };
}

/** The time zone for dates. A name the system doesn't know ("Eastern Time") would silently show every time in UTC. */
function readTimeZone(env) {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const wanted = String(env.CANVAS_TIMEZONE || '').trim();
  if (!wanted) return { tz: own };
  try { new Intl.DateTimeFormat('en-US', { timeZone: wanted }); return { tz: wanted }; } catch {
    return { tz: own, tzProblem: `CANVAS_TIMEZONE is "${wanted}", which isn't a time zone name, so this computer's zone (${own}) is used. Use a name like America/New_York.` };
  }
}

/**
 * The folder to save into. `~` is the home folder, as people expect from a terminal. A relative folder goes next to the
 * usual one, because AI apps start this server from a folder nobody chose.
 */
function downloadFolder(wanted, usual) {
  const full = String((blank(wanted) ? '' : wanted) || usual || '').trim().replace(/^~(?=$|[\\/])/, () => os.homedir());
  return full && path.resolve(usual ? path.dirname(usual) : '.', full);
}

export function readConfig(env = process.env, { defaultDownloadDir, readStore } = {}) {
  const base = normalizeBase(env.CANVAS_BASE_URL);
  const upgraded = /^http:\/\//i.test(String(env.CANVAS_BASE_URL || '').trim()) && base.startsWith('https://');
  return {
    ...resolveToken(env, { readStore }),
    base,
    baseNote: upgraded ? `CANVAS_BASE_URL starts with http://, so ${base} (https://) is used instead, to keep the token encrypted. Change it in your settings to stop this note.` : '',
    api: base ? `${base}/api/v1` : '',
    ...readLimits(env),
    tools: list(env.CANVAS_TOOLS),
    disabled: list(env.CANVAS_DISABLE_TOOLS) || new Set(),
    cacheTtl: (Number.isFinite(parseFloat(env.CANVAS_CACHE_TTL)) ? Math.max(0, parseFloat(env.CANVAS_CACHE_TTL)) : 60) * 1000, // "60s" means 60
    ...readTimeZone(env),
    downloadDir: downloadFolder(env.CANVAS_DOWNLOAD_DIR, defaultDownloadDir),
    maxChars: Math.max(5000, Number(env.CANVAS_MAX_RESPONSE_CHARS) || 100000),
    ipFamily: ipFamilyFrom(env),
  };
}
