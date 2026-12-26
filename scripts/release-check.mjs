// Before publishing: every file that names the version agrees, the changelog has a section for it, and if this
// commit is tagged, the tag is that version. The publish workflow runs it; it's safe to run any time.
//   node scripts/release-check.mjs [repo folder]
//   node scripts/release-check.mjs --release   also: this commit has the version's tag, and both are on GitHub
//   node scripts/release-check.mjs --notes     prints this version's part of the changelog, for the GitHub release
// The same file is in both editions' repos.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const ROOT = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const has = (file) => fs.existsSync(path.join(ROOT, file));
const json = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

const pkg = json('package.json');
const version = pkg.version;
const problems = [];

if (args.includes('--notes')) {
  const text = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n');
  const part = text.split(/^(?=## )/m).find((p) => p.split('\n')[0].trim() === `## ${version}`);
  if (!part) { console.error(`CHANGELOG.md has no "## ${version}" section.`); process.exit(1); }
  console.log(part.slice(part.indexOf('\n')).trim());
  process.exit(0);
}

if (has('package-lock.json')) {
  const lock = json('package-lock.json');
  if (lock.version !== version || lock.packages?.['']?.version !== version) problems.push(`package-lock.json says ${lock.version}`);
}
if (has('server.json')) {
  const server = json('server.json');
  if (server.version !== version) problems.push(`server.json says ${server.version}`);
  for (const p of server.packages || []) {
    if (p.identifier === pkg.name && p.version !== version) problems.push(`the npm package in server.json says ${p.version}`);
  }
}
if (has(path.join('mcpb', 'manifest.json'))) {
  const manifest = json(path.join('mcpb', 'manifest.json'));
  if (manifest.version !== version) problems.push(`the Claude Desktop extension (mcpb/manifest.json) says ${manifest.version}`);
}
const changelog = has('CHANGELOG.md') ? fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8') : '';
if (!new RegExp(`^## ${version.replace(/[.]/g, '\\.')}\\s*$`, 'm').test(changelog)) problems.push(`CHANGELOG.md has no "## ${version}" section`);

const git = (...a) => { try { return execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } }; // '' outside a git checkout
const tags = git('tag', '--points-at', 'HEAD').split(/\s+/).filter(Boolean);
if (tags.length && !tags.includes(`v${version}`)) problems.push(`this commit is tagged ${tags.join(', ')}, not v${version}`);

if (args.includes('--release')) {
  const head = git('rev-parse', 'HEAD');
  const online = Object.fromEntries(git('ls-remote', 'origin', 'refs/heads/main', `refs/tags/v${version}`, `refs/tags/v${version}^{}`).split('\n').map((l) => l.split(/\s+/).reverse()));
  const tagged = online[`refs/tags/v${version}^{}`] || online[`refs/tags/v${version}`]; // ^{} is the commit behind an annotated tag
  if (!tags.includes(`v${version}`)) problems.push(`this commit isn't tagged v${version}`);
  else if (tagged !== head) problems.push(`the tag v${version} isn't on GitHub for this commit; push it`);
  if (online['refs/heads/main'] !== head) problems.push("this commit isn't what main is on GitHub; push it, or pull first");
}

if (problems.length) {
  console.error(`Not ready to publish ${pkg.name} ${version}: ${problems.join('; ')}.`);
  process.exit(1);
}
console.log(`${pkg.name} ${version}: every version agrees${tags.includes(`v${version}`) ? `, and this commit is tagged v${version}` : ''}.`);
