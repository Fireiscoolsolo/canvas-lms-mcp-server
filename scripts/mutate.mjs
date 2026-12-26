// Breaks sign-in, licence or delete code on purpose, one fault at a time, each in its own copy of the project, and runs
// the test that should notice. A fault that no test notices means the check for it is missing. The faults are in
// mutations.json as [name, file, text, broken text, test file]. Run it before a release: npm run mutate
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', '.git', 'docs', 'dist', 'dist-release', 'graphify-out']);
const faults = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'mutations.json'), 'utf8'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mutate-'));

async function attempt([name, file, text, broken, test], i) {
  const dir = path.join(work, String(i));
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(dir);
  // Files of the project only: a .env or a sign-in store lying around here has no business in a copy.
  for (const f of fs.readdirSync(ROOT)) if (!SKIP.has(f) && !/^\.env|\.(json|log)$/.test(f) || /^package(-lock)?\.json$/.test(f)) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), modules, 'junction');
  const target = path.join(dir, file);
  const code = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
  let result;
  if (code.split(text).length !== 2) result = 'OUT OF DATE (the text is not there exactly once)';
  else {
    fs.writeFileSync(target, code.replace(text, () => broken));
    const status = await new Promise((done) => { spawn(process.execPath, ['--test', '--test-force-exit', test], { cwd: dir, stdio: 'ignore' }).on('exit', done); });
    result = status ? 'noticed' : 'NOT NOTICED';
  }
  fs.unlinkSync(modules); // the link first, so clearing the copy can't reach the real folder
  console.log(`${result}: ${name}`);
  return result === 'noticed';
}

let next = 0;
let missed = 0;
try {
  await Promise.all([0, 1, 2].map(async () => { while (next < faults.length) { const i = next++; if (!(await attempt(faults[i], i))) missed += 1; } }));
} finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
console.log(missed ? `${missed} of ${faults.length} need a look.` : `All ${faults.length} faults were noticed.`);
process.exitCode = missed ? 1 : 0;
