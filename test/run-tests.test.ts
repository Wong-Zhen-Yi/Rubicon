// The test runner picks the tests that can notice a change, and all test runs on the computer share its places.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { testPlaces, testsFor } from '../scripts/run-tests.ts';
import { takeSlot } from '../src/machine-slots.ts';

const all = fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`);

test('a change runs the tests that can notice it', () => {
  const mcp = testsFor(['src/mcp.ts'], all)!;
  assert.ok(mcp.includes('test/agent-hardening.test.ts'), 'imports it');
  assert.ok(!mcp.includes('test/parse.test.ts'));
  assert.ok(testsFor(['src/scanner.ts'], all)!.includes('test/server.test.ts'), 'through import() in main.ts');
  assert.deepEqual(testsFor(['test/parse.test.ts'], all), ['test/parse.test.ts']);
  assert.ok(testsFor(['test/chrome.ts'], all)!.includes('test/photos-browser.test.ts'), 'a helper');
  const web = testsFor(['web/styles.css'], all)!;
  for (const f of all) if (fs.readFileSync(f, 'utf8').includes("'./chrome.ts'")) assert.ok(web.includes(f), `${f} opens a page`);
  assert.deepEqual(testsFor(['README.md', 'docs/architecture.md'], all), []);
  assert.equal(testsFor(['package.json'], all), null, 'may matter anywhere');
  assert.equal(testsFor(['src/mcp.ts', 'shaders/cas.glsl'], all), null);
  assert.ok(testsFor(['src/no-longer-there.ts'], all)!.includes('test/server.test.ts'));
});

test('places are shared, given back, and freed when their process has ended', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-slots-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = takeSlot('x', 2, dir)!;
  const b = takeSlot('x', 2, dir)!;
  assert.equal(takeSlot('x', 2, dir), null);
  assert.ok(takeSlot('y', 1, dir), 'another name has its own places');
  a();
  a();
  const c = takeSlot('x', 2, dir);
  assert.ok(c);
  assert.equal(takeSlot('x', 2, dir), null, 'giving back twice frees one place');
  const other = `import { takeSlot } from ${JSON.stringify(new URL('../src/machine-slots.ts', import.meta.url).href)}; console.log(Boolean(takeSlot('x', 2, ${JSON.stringify(dir)})));`;
  const ask = () => spawnSync(process.execPath, ['--input-type=module', '-e', other], { encoding: 'utf8' }).stdout.trim();
  assert.equal(ask(), 'false', 'another process sees them taken');
  b();
  assert.equal(ask(), 'true');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(dir, 'z-0'), String(dead));
  assert.ok(takeSlot('z', 1, dir), 'left behind by a killed process');
});

test('half of the cores, and never fewer than two files at once', () => {
  assert.deepEqual([1, 4, 12, 16].map(testPlaces), [2, 2, 6, 8]);
});
