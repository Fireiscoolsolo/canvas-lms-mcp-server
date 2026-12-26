// People's own prompts and their CANVAS_TOOLS settings use these names, so renaming or removing a tool or an input, or
// asking for a new one, has to be a decision. After deciding: UPDATE_TOOLS=1 node --test tests/core/tool-names.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connect } from './fake-canvas.js';

const FILE = new URL('./tool-names.json', import.meta.url);

test('no tool or input that people use is gone or renamed', async () => {
  const { client, close } = await connect();
  try {
    const { tools } = await client.listTools();
    const now = Object.fromEntries(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties || {}).map((k) => (t.inputSchema.required?.includes(k) ? `${k}!` : k)).sort()]).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (process.env.UPDATE_TOOLS) fs.writeFileSync(FILE, `{\n${Object.entries(now).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}\n`);
    const before = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const broken = Object.entries(before).flatMap(([name, inputs]) => {
      if (!now[name]) return [`${name} is gone`];
      const has = now[name].map((k) => k.replace('!', ''));
      return [...inputs.filter((k) => !has.includes(k.replace('!', ''))).map((k) => `${name} lost ${k}`), ...now[name].filter((k) => k.endsWith('!') && !inputs.includes(k)).map((k) => `${name} now needs ${k}`)];
    });
    assert.deepEqual(broken, []);
    assert.deepEqual(Object.keys(now).filter((n) => !before[n]), [], 'a new tool belongs in tool-names.json too');
  } finally { await close(); }
});
