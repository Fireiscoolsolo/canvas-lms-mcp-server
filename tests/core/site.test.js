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
