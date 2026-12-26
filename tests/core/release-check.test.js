// Before a publish: every file that names the version agrees, and the changelog has that version. Runs the release
// check in each repo against itself and against made-up folders. No network, no publishing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release-check.mjs');
const check = (dir) => spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });

/** A made-up repo folder at version 1.0.0, with whatever changes `edit` makes. */
function repo(edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-release-'));
  const files = {
    'package.json': { name: 'demo-pkg', version: '1.0.0' },
    'server.json': { name: 'io.github.demo/demo', version: '1.0.0', packages: [{ registryType: 'npm', identifier: 'demo-pkg', version: '1.0.0' }] },
    'mcpb/manifest.json': { name: 'demo', version: '1.0.0' },
  };
  edit(files);
  for (const [name, data] of Object.entries(files)) {
    if (name === 'changelog') continue;
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  }
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), files.changelog ?? '# Changelog\n\n## 1.0.0\n- First.\n');
  return dir;
}

test('the release check ships in this repo', () => {
  assert.ok(fs.existsSync(SCRIPT), 'scripts/release-check.mjs is missing');
});

test('the changelog has its title once, so nothing was pasted into the middle of it', () => {
  // A text replace once turned `$`` into the whole file header, in the middle of a sentence. Count every copy, not
  // only the ones at the start of a line.
  const text = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.equal(text.split('# Changelog').length - 1, 1, 'CHANGELOG.md has "# Changelog" more than once');
});

test('this repo is ready to publish as far as versions go', () => {
  const r = check(ROOT);
  assert.equal(r.status, 0, r.stderr);
});

test('matching versions pass', () => {
  const dir = repo();
  try { assert.equal(check(dir).status, 0); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a version that disagrees anywhere stops the publish', () => {
  for (const [what, edit] of [
    ['package-lock.json', (f) => { f['package-lock.json'] = { name: 'demo-pkg', version: '0.9.0', packages: { '': { version: '0.9.0' } } }; }],
    ['server.json', (f) => { f['server.json'].version = '0.9.0'; }],
    ['the npm package in server.json', (f) => { f['server.json'].packages[0].version = '0.9.0'; }],
    ['the Claude Desktop extension', (f) => { f['mcpb/manifest.json'].version = '0.9.0'; }],
    ['the changelog', (f) => { f.changelog = '# Changelog\n\n## Unreleased\n- Something.\n\n## 0.9.0\n'; }],
  ]) {
    const dir = repo(edit);
    try {
      const r = check(dir);
      assert.equal(r.status, 1, what);
      assert.match(r.stderr, /Not ready to publish demo-pkg 1\.0\.0/, what);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('publishing needs the version\'s tag on the commit that is main on GitHub', { skip: spawnSync('git', ['--version']).status !== 0 && 'git is not installed' }, () => {
  const dir = repo();
  const github = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-github-'));
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const release = () => spawnSync(process.execPath, [SCRIPT, '--release', dir], { encoding: 'utf8' });
  try {
    spawnSync('git', ['init', '--bare', '-q', github]);
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', github);
    git('add', '.');
    git('commit', '-qm', 'first');
    git('push', '-q', 'origin', 'main');
    assert.match(release().stderr, /isn't tagged v1\.0\.0/);
    git('tag', 'v1.0.0');
    assert.match(release().stderr, /tag v1\.0\.0 isn't on GitHub/);
    git('push', '-q', 'origin', 'v1.0.0');
    assert.equal(release().status, 0, release().stderr);
    git('commit', '-q', '--allow-empty', '-m', 'not pushed');
    git('tag', '-f', 'v1.0.0');
    assert.match(release().stderr, /isn't what main is on GitHub/);
    assert.equal(check(dir).status, 0, 'without --release only the versions are compared');
  } finally { for (const d of [dir, github]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('the release notes are this version\'s part of the changelog', () => {
  const dir = repo((f) => { f.changelog = '# Changelog\n\n## 1.0.0\n\n### New\n- First.\n\n## 0.9.0\n- Older.\n'; });
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--notes', dir], { encoding: 'utf8' });
    assert.equal(r.stdout.trim(), '### New\n- First.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
