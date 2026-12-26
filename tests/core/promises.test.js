// What SECURITY.md promises has to be what the test workflow does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

test('SECURITY.md names the Node versions the tests really run on', () => {
  const run = /^\s+node: \[([\d, ]+)\]/m.exec(read('.github', 'workflows', 'test.yml'))[1].split(',').map(Number);
  const said = /tested on Node ([\d, and]+), on/.exec(read('SECURITY.md'))[1].match(/\d+/g).map(Number);
  assert.deepEqual(said, run);
});
