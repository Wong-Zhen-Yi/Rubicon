import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { heavyTurn, type HeavyTurnOptions } from '../src/heavy-turn.ts';
import type { SystemMemorySnapshot } from '../src/job-queue.ts';
import { createMcpHandler } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';

const memory = (availableMb: number, source: SystemMemorySnapshot['source'] = 'proc_meminfo') => (): SystemMemorySnapshot => ({
  totalMb: 16_384, availableMb, freeMb: availableMb, usedPct: 0, swapTotalMb: 0, swapFreeMb: 0, hasSwap: false, cpus: 8, source,
});
const RENDER = ['render_3d_model', { path: 'made-up.glb' }] as const;

function setup(t: { after(fn: () => void): void }): HeavyTurnOptions & { folder: string } {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-turn-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return { folder, memorySampler: memory(12_000), pollMs: 5 };
}

test('heavy work takes turns, and work that is light or runs elsewhere does not wait', async (t) => {
  const opts = setup(t);
  const first = await heavyTurn(...RENDER, opts);
  let waited = '';
  let started = false;
  const second = heavyTurn(...RENDER, { ...opts, turnWaitMs: 60_000, onWait: (reason) => { waited = reason; } })
    .then((done) => { started = true; return done; });
  await heavyTurn('studio3d_pipe', { pipe: 'box 1 1 1' }, opts);
  await heavyTurn('compute_offload_3d', { device: 'other-pc' }, opts);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(started, false);
  assert.match(waited, /another heavy job/);
  first();
  (await second)();
  assert.deepEqual(fs.readdirSync(opts.folder), []);
});

test('a long job holds up the next one only for a while', async (t) => {
  const opts = setup(t);
  const first = await heavyTurn(...RENDER, opts);
  const second = await heavyTurn(...RENDER, { ...opts, turnWaitMs: 30 });
  second();
  assert.equal(fs.readdirSync(opts.folder).length, 1, 'the place still belongs to the first job');
  first();
});

test('work waits for memory, and is refused only when it would not fit at all', async (t) => {
  const opts = setup(t);
  const waits: string[] = [];
  let available = 1000;
  setTimeout(() => { available = 12_000; }, 40);
  (await heavyTurn(...RENDER, { ...opts, memorySampler: () => memory(available)(), onWait: (reason) => waits.push(reason) }))();
  assert.match(waits[0], /waiting for memory/);

  (await heavyTurn(...RENDER, { ...opts, memorySampler: memory(1000), memoryWaitMs: 20 }))();
  await assert.rejects(heavyTurn(...RENDER, { ...opts, memorySampler: memory(300), memoryWaitMs: 20 }), /Not enough free memory.*job_submit/);
  // Free memory means something else on other systems, and the job queue has checked already.
  (await heavyTurn(...RENDER, { ...opts, memorySampler: memory(300, 'os') }))();
  (await heavyTurn(...RENDER, { ...opts, memorySampler: memory(300), memoryChecked: true }))();
  await assert.rejects(heavyTurn(...RENDER, { ...opts, memorySampler: memory(300), signal: AbortSignal.abort() }));
});

test('direct tool calls of two agents take turns', async (t) => {
  const opts = setup(t);
  let running = 0;
  let most = 0;
  const session = {
    render: async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 40));
      running--;
      throw new Error('made-up failure');
    },
    close: async () => {},
  } as unknown as ModelRenderSession;
  const cleanups: (() => Promise<void>)[] = [];
  const agent = () => createMcpHandler(session, { heavyTurns: opts, onCleanup: (fn) => cleanups.push(fn) });
  const call = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params: { name: RENDER[0], arguments: RENDER[1] } };
  const answers = await Promise.all([agent()(call), agent()(call), agent()(call)]);
  assert.equal(most, 1);
  assert.match(JSON.stringify(answers), /made-up failure/);
  assert.deepEqual(fs.readdirSync(opts.folder), [], 'a failed call gives its place back');
  await Promise.all(cleanups.map((fn) => fn()));
});
