// Read and change values in the settings folder's .env without disturbing the other lines or comments.
// Every change backs the file up first (.env.backup-<time>). The newest three copies stay.
// Used by rotate-password, totp-setup and profile.
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

export const readEnv = (file) => (fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file, 'utf8')) : null);

/**
 * Write a file that holds secrets or sign-ins: whole or not at all (a temp file, then a rename, so a crash never leaves
 * half a file), and readable only by you on Linux and macOS. Windows ignores the mode; there the folder's own
 * permissions apply, which is why the settings folder belongs in your user profile.
 */
export function writePrivate(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600); // in case an old temp file had a looser mode
  fs.renameSync(tmp, file);
}

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const KEEP_COPIES = 3;

/** Write KEY=value in the first way that reads back as the same value: dotenv changes some characters inside quotes. */
function lineFor(key, value) {
  const v = String(value);
  const ways = [...(/[\s#"'`=]/.test(v) ? [] : [v]), `"${v}"`, `'${v}'`, `\`${v}\``];
  const way = ways.find((w) => { const read = dotenv.parse(`${key}=${w}\nEND=1`); return read[key] === v && read.END === '1'; });
  if (way === undefined) throw new Error(`This value for ${key} can't be saved in .env. Leave out one of its quote characters. Nothing was changed.`);
  return `${key}=${way}`;
}

/**
 * Set (or with value null, remove) keys in a .env file. Returns the backup's path.
 * values: { KEY: 'new value' | null }
 */
export function setEnvValues(file, values, now = new Date()) {
  const lineOf = new Map(Object.entries(values).map(([k, v]) => [k, v === null || v === undefined ? null : lineFor(k, v)]));
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const backup = before ? path.join(path.dirname(file), `.env.backup-${stamp(now)}`) : null;
  if (backup) writePrivate(backup, before);
  const lines = before.split(/\r?\n/);
  const left = new Map(lineOf);
  const out = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && left.has(m[1])) {
      if (left.get(m[1])) out.push(left.get(m[1]));
      left.delete(m[1]);
      continue;
    }
    out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  for (const line of left.values()) if (line) out.push(line);
  writePrivate(file, `${out.join('\n')}\n`);
  // Each copy holds a token and a password, so old ones don't pile up for years.
  const copies = fs.readdirSync(path.dirname(file)).filter((f) => /^\.env\.backup-\d{8}-\d{6}$/.test(f)).sort();
  for (const old of copies.slice(0, -KEEP_COPIES)) fs.rmSync(path.join(path.dirname(file), old), { force: true });
  return backup;
}
