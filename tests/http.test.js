// Starts the server in its normal HTTP mode (no tunnel, no sign-in) and checks the health endpoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('HTTP mode serves /healthz with all tools', { timeout: 30000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-http-')); // no .env from this folder, and none of your settings
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CANVAS|NGROK)/i.test(k)));
  const port = 20000 + (process.pid % 20000);
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    cwd, env: { ...env, CANVAS_API_TOKEN: 'test-token', CANVAS_BASE_URL: 'http://127.0.0.1:9', CANVAS_MCP_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const gone = new Promise((r) => { child.once('exit', r); });
  try {
    await new Promise((resolve, reject) => {
      child.stderr.on('data', (d) => { if (String(d).includes('ready on http://')) resolve(); });
      gone.then((code) => reject(new Error(`server exited early (code ${code})`)));
    });
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.tools > 100);
    assert.equal(body.auth_enabled, false);
  } finally {
    child.kill();
    await gone;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
