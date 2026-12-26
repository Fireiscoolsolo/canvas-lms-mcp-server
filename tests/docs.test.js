// The guides quote commands and log lines; these checks keep them true.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const guide = read('MULTI_DEVICE.md');
const cli = read('cli.js');

test('every command in the guides exists', () => {
  const usage = /const usage = `([\s\S]*?)`;/.exec(cli)[1];
  const known = new Set(usage.match(/[a-z][a-z-]+/g));
  for (const f of ['MULTI_DEVICE.md', 'README.md', 'SECURITY.md', 'docs/index.html']) {
    for (const [, cmd] of read(f).matchAll(/(?:`|^|<code>|npx (?:-y )?)canvas-lms-mcp-remote ([a-z][a-z-]+)/gm)) assert.ok(known.has(cmd), `${f}: ${cmd}`);
  }
});

test('the log lines in the multi-computer guide are ones the program prints', () => {
  const code = read('supervisor.js') + read('startup-check.js');
  for (const line of ['heartbeat failed (', 'active instance appears to be gone — taking over', 'becoming active', 'active and serving at ', 'is already active and healthy — syncing data and starting in standby', 'could not sync session data', 'failed to start']) {
    assert.ok(guide.includes(line), `the guide no longer says "${line}"`);
    assert.ok(code.includes(line), `the program no longer prints "${line}"`);
  }
  assert.doesNotMatch(guide, /whoami check failed/);
});

test('the multi-computer guide uses the built-in commands', () => {
  assert.doesNotMatch(guide, /Stop-Process|Stop-ScheduledTask|Register-ScheduledTask|pkill|launchctl/, 'no scripts that end programs by hand');
  assert.doesNotMatch(guide, /auth_enabled/, 'the public health check only says ok and tools');
  assert.doesNotMatch(guide, /delete `oauth-store\.json`|WinGet\\Links/);
  assert.match(guide, /npm install -g canvas-lms-mcp-remote@latest/);
  for (const c of ['install-service', 'doctor', 'cluster', 'takeover', 'stop', 'restart', 'logs', 'rotate-password', 'sessions sign-out-all']) assert.ok(guide.includes(`canvas-lms-mcp-remote ${c}`), c);
});
