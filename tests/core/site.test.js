// What the websites in docs/ must say and link to. Both editions run this on their own pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const docs = fileURLToPath(new URL('../../docs/', import.meta.url));
const pages = fs.readdirSync(docs, { recursive: true }).map(String).filter((f) => f.endsWith('.html')).map((f) => f.replace(/\\/g, '/'));
const read = (f) => fs.readFileSync(path.join(docs, f), 'utf8');
// The pages people decide on: the home page, and the app's page where there is one.
const landing = pages.filter((f) => f === 'index.html' || f === 'app/index.html');

test('people learn whether it can work at their school before they set anything up', () => {
  for (const f of landing) {
    const html = read(f);
    const step0 = html.indexOf('id="check-first"');
    assert.ok(step0 > 0, `${f} has the check`);
    assert.match(html.slice(step0, step0 + 500), /New Access Token[\s\S]*won't work for you/, f);
    assert.ok(step0 < html.indexOf('<section'), `${f} says it at the top`);
  }
});

test('the pages say who sees your data, that the AI can be wrong, and link the privacy page', () => {
  for (const f of landing) {
    const html = read(f);
    assert.match(html, /company behind your AI app/, f);
    assert.match(html, /can be wrong/, f);
    assert.match(html, /href="[^"]*privacy\/"/, f);
    assert.match(html, /about a month/, `${f}: how long a token lasts`);
  }
});

test('the pages load nothing from other companies', () => {
  for (const f of pages) assert.doesNotMatch(read(f), /<(?:link|script|img|iframe)\b[^>]*(?:src|href)="https?:\/\/(?!fireiscoolsolo\.github\.io)/, f);
});

test('every tool count on the pages is the real one', async () => {
  const { profileRows } = await import('../../scripts/profile-table.mjs');
  const count = profileRows().find((p) => p.id === 'full').tools;
  for (const f of pages) for (const m of read(f).matchAll(/(\d{3})(?:<\/b><span>| )(?:student )?tools/g)) assert.equal(Number(m[1]), count, `${f}: ${m[0]}`);
});

test('links inside the site go somewhere', () => {
  for (const f of pages) {
    const html = read(f);
    for (const [, link] of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
      if (/^(?:https?|mailto):/.test(link)) continue;
      const [file, hash] = link.replace(/\?[^#]*/, '').split('#');
      let target = path.posix.join(path.posix.dirname(f), file);
      if (!file) target = f;
      else if (file.endsWith('/')) target = path.posix.join(target, 'index.html');
      assert.ok(fs.existsSync(path.join(docs, target)), `${f} links to ${link}`);
      if (hash) assert.match(read(target), new RegExp(`id="${hash}"`), `${f} links to ${link}`);
    }
  }
});

test('the pages can be used with a keyboard and a screen reader', () => {
  for (const f of landing) {
    const html = read(f);
    assert.match(html, /<a class="skip" href="#main">/, f);
    assert.match(html, /<main id="main">[\s\S]*<\/main>/, f);
    assert.match(html, /id="theme"[^>]*aria-label="Dark mode"[^>]*aria-pressed=/, f);
  }
});

const base = () => /<loc>([^<]+)<\/loc>/.exec(read('sitemap.xml'))[1];
const addressOf = (f) => base() + f.replace(/index\.html$/, '');

test('search engines get one address per page, and a sitemap with all of them', () => {
  const listed = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
  const wanted = pages.filter((f) => f !== '404.html' && !/name="robots" content="noindex"/.test(read(f)));
  assert.deepEqual(listed, wanted.map(addressOf).sort());
  for (const f of wanted) {
    assert.ok(read(f).includes(`<link rel="canonical" href="${addressOf(f)}">`), `${f} names its own address`);
    assert.match(read(f), /<meta name="description" content="[^"]{50,}">/, f);
    assert.match(/<title>([^<]+)/.exec(read(f))[1], /Canvas/, f);
  }
});

test('a shared link has its own title and a described picture', () => {
  for (const f of pages.filter((p) => /og:image"/.test(read(p)))) {
    for (const tag of ['property="og:image:alt"', 'name="twitter:title"', 'name="twitter:description"']) assert.match(read(f), new RegExp(`<meta ${tag} content="[^"]{10,}">`), `${f}: ${tag}`);
  }
});

test('the front pages say what MCP is and start with a student, not with GitHub', () => {
  for (const f of landing) {
    assert.match(read(f), /MCP is how Claude and ChatGPT connect to other apps/, f);
    const hero = read(f).slice(read(f).indexOf('class="hero"'), read(f).indexOf('</header>'));
    assert.doesNotMatch(hero, /View on GitHub/, f);
    assert.doesNotMatch(read(f), /Nuclear option/, f);
  }
});

test('tabs work with arrow keys and name their panel, and moving pages respect "reduce motion"', () => {
  for (const f of pages) {
    const html = read(f);
    for (const [tag] of html.matchAll(/<button role="tab"[^>]*>/g)) {
      const id = /aria-controls="([^"]+)"/.exec(tag)?.[1];
      assert.ok(id, `${f}: ${tag}`);
      assert.match(html, new RegExp(`role="tabpanel"[^>]*id="${id}"|id="${id}"[^>]*role="tabpanel"`), `${f}: ${id}`);
      assert.match(html, /ArrowRight/, f);
    }
    if (/scroll-behavior:\s*smooth/.test(html)) assert.match(html, /@media \(prefers-reduced-motion:\s*no-preference\)\s*\{\s*html\{scroll-behavior:smooth\}/, f);
  }
});

test('the long reference parts of the home page start closed', () => {
  const html = read('index.html');
  for (const id of ['config', 'tools', 'help', 'multi'].filter((x) => html.includes(`<section id="${x}"`))) {
    const at = html.indexOf(`id="${id}"`);
    assert.match(html.slice(at, at + 1200), /<details class="more"[^>]*>/, id);
  }
});

test('the README starts with its own title and four badges, and says how to help', () => {
  const readme = fs.readFileSync(path.join(docs, '..', 'README.md'), 'utf8');
  assert.ok(readme.indexOf('\n# ') < readme.indexOf('[!TIP]'), 'the other edition comes after the title');
  assert.ok((readme.match(/^\[!\[/gm) || []).length <= 4);
  assert.match(readme, /\]\(CONTRIBUTING\.md\)/);
});

test('every command of this edition named on the pages and in the README exists', () => {
  const root = path.join(docs, '..');
  const name = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
  const known = new Set(fs.readFileSync(path.join(root, 'cli.js'), 'utf8').split('\n').filter((l) => l.startsWith(`  ${name}`) || l.startsWith(`  npx ${name}`)).join(' ').match(/[a-z][a-z-]+/g));
  for (const [f, text] of [...pages.map((p) => [p, read(p)]), ['README.md', fs.readFileSync(path.join(root, 'README.md'), 'utf8')]]) {
    for (const [, cmd] of text.matchAll(new RegExp(`(?:<code>|<\\/button>|\`|^)(?:npx (?:-y )?)?${name}(?:@latest)? ([a-z][a-z-]+)`, 'gm'))) assert.ok(known.has(cmd), `${f}: ${name} ${cmd}`);
  }
});

test('commands to copy hold no <placeholder>, which PowerShell refuses, and every setup step has a way to ask for help', () => {
  const html = read('index.html');
  for (const [, block] of html.matchAll(/<pre>([\s\S]*?)<\/pre>/g)) assert.doesNotMatch(block, /&lt;/, block.slice(0, 120));
  const setup = html.slice(html.indexOf('<section id="setup">'), html.indexOf('</section>', html.indexOf('<section id="setup">')));
  assert.ok(setup.split('Stuck here?').length - 1 >= 3);
});
