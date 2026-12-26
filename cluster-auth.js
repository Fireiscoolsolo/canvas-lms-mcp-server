// How the computers in a group, and the commands on them, prove to the serving computer that they belong to it.
// Each call is signed with CANVAS_MCP_CLUSTER_SECRET, so the secret itself never travels: every call goes through the
// tunnel company, and that one secret gives every sign-in.
import crypto from 'node:crypto';

const MAX_AGE_MS = 5 * 60 * 1000;
const sign = (secret, { time, method, path, body }) => crypto.createHmac('sha256', secret).update([time, method, path, body].join('\n')).digest('hex');
const same = (a, b) => { const [x, y] = [Buffer.from(String(a || '')), Buffer.from(String(b || ''))]; return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Whether a call to /internal/* comes from this group: signed, for exactly this, in the last five minutes. */
export function clusterRequestOk({ secret, headers, method, path, body = '', now = Date.now() }) {
  if (!secret) return false;
  const time = headers['x-cluster-time'];
  if (headers['x-cluster-signature']) return Math.abs(now - Number(time)) <= MAX_AGE_MS && same(headers['x-cluster-signature'], sign(secret, { time, method, path, body }));
  // shortcut: 1.5 and older, and the setup app, send the secret itself. Remove this in the version after 1.6.
  return same(headers['x-cluster-secret'], secret);
}

const skew = new Map(); // how far each server's clock is from this one's
const older = new Set(); // servers from before 1.6, which only know the secret itself

/** Call /internal/* on the serving computer. Returns the response; throws when it can't be reached or redirects. */
export async function callCluster(base, secret, path, { method = 'GET', body, signal, fetchImpl = fetch } = {}) {
  const text = body ? JSON.stringify(body) : '';
  const send = (auth) => fetchImpl(`${base}${path}`, {
    method, signal, redirect: 'error', body: text || undefined,
    headers: { 'ngrok-skip-browser-warning': '1', ...(text ? { 'Content-Type': 'application/json' } : {}), ...auth },
  });
  const signed = () => {
    const time = String(Date.now() + (skew.get(base) || 0));
    return send({ 'X-Cluster-Time': time, 'X-Cluster-Signature': sign(secret, { time, method, path, body: text }) });
  };
  let res = older.has(base) ? await send({ 'X-Cluster-Secret': secret }) : await signed();
  const theirs = Number(res.headers.get('x-cluster-time'));
  if (theirs) {
    older.delete(base);
    const off = theirs - Date.now();
    if (res.status === 403 && Math.abs(off - (skew.get(base) || 0)) > 60000) { skew.set(base, off); res = await signed(); }
  } else if (res.status === 403 && !older.has(base) && (await res.clone().text()).trim() === '{"error":"forbidden"}') {
    older.add(base);
    res = await send({ 'X-Cluster-Secret': secret });
  }
  return res;
}
