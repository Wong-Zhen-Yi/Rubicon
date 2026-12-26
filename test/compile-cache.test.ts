// Rubicon's programs start from compiled code kept on disk, and start all the same where it can't be kept.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const HELLO = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';

function start(entry: string, home: string) {
  const { NODE_COMPILE_CACHE: _a, NODE_DISABLE_COMPILE_CACHE: _b, ...env } = process.env;
  const run = spawnSync(process.execPath, [entry], {
    input: HELLO, encoding: 'utf8',
    env: { ...env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CACHE_HOME: path.join(home, 'cache'), RUBICON_LIVE_JOBS: '0' },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim()).result;
}

const files = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;

test('the MCP server keeps its compiled code and answers the same with it', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-compile-cache-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const plain = start('src/mcp.ts', home);
  assert.equal(files(home), 0, 'started directly it keeps nothing');
  const first = start('src/mcp-start.js', home);
  assert.ok(files(home) > 10, 'compiled code is kept');
  assert.deepEqual(first, plain);
  assert.deepEqual(start('src/mcp-start.js', home), plain);
});

test('a folder that cannot be written does not stop the MCP server', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-compile-cache-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // A file where the folder should be.
  fs.writeFileSync(path.join(home, 'cache'), '');
  fs.writeFileSync(path.join(home, 'rubicon'), '');
  assert.equal(start('src/mcp-start.js', home).serverInfo.name, 'rubicon');
});
