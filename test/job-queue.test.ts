import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  computeDefaultLimits,
  estimateWorkloadProfile,
  JobQueue,
  sampleSystemMemory,
  type SystemMemorySnapshot,
} from '../src/job-queue.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { findBobBinary } from '../src/studio3d/engine.ts';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMem(overrides: Partial<SystemMemorySnapshot> = {}): SystemMemorySnapshot {
  return {
    totalMb: 16384,
    availableMb: 10000,
    freeMb: 6000,
    swapTotalMb: 0,
    swapFreeMb: 0,
    hasSwap: false,
    usedPercent: 39,
    source: 'proc_meminfo',
    ...overrides,
  };
}

test('sampleSystemMemory and computeDefaultLimits adapt to swapless vs swap hosts', () => {
  const live = sampleSystemMemory();
  assert.ok(live.totalMb > 256, `expected positive totalMb, got ${live.totalMb}`);
  assert.ok(live.availableMb >= 0 && live.availableMb <= live.totalMb);

  const swapless = computeDefaultLimits(makeMem({ totalMb: 15396, hasSwap: false }));
  assert.equal(swapless.maxLocalHeavy, 1, 'swapless 16GB machine must serialize heavy local jobs');
  assert.ok(swapless.reserveMb >= 2048, `expected >= 2048 MiB reserve, got ${swapless.reserveMb}`);

  const bigSwapHost = computeDefaultLimits(makeMem({ totalMb: 32768, swapTotalMb: 16384, swapFreeMb: 16384, hasSwap: true }));
  assert.equal(bigSwapHost.maxLocalHeavy, 2, '32GB machine with swap can run 2 heavy local jobs');
  assert.ok(bigSwapHost.reserveMb >= 1536);
});

test('estimateWorkloadProfile classifies 3D builds, renders, animations, turntables, and offloads', () => {
  const lightBuild = estimateWorkloadProfile('studio3d_pipe', { pipe: 'box 10 10 10', solid: true });
  assert.equal(lightBuild.lane, 'local_light');
  assert.ok(lightBuild.estimatedMemMb <= 512);

  const localRender = estimateWorkloadProfile('studio3d_pipe', { render_path: 'out.png', width: 800, height: 600, spp: 24, execution: 'local' });
  assert.equal(localRender.lane, 'local_heavy');
  assert.ok(localRender.estimatedMemMb >= 768);

  const localAnim = estimateWorkloadProfile('studio3d_pipe', { render_path: 'anim.gif', width: 1024, height: 768, spp: 32, frames: 24, execution: 'local' });
  assert.equal(localAnim.lane, 'local_heavy');
  assert.ok(localAnim.estimatedMemMb >= 1280, 'multi-frame animations reserve extra RAM');
  assert.ok(localAnim.timeoutMs >= 10 * 60_000);

  const autoOffload = estimateWorkloadProfile('studio3d_pipe', {
    render_path: 'anim.gif',
    width: 1920,
    height: 1080,
    spp: 64,
    frames: 12,
    execution: 'auto',
    offload_device: 'room-pc',
  });
  assert.equal(autoOffload.lane, 'offload');
  assert.equal(autoOffload.device, 'room-pc');
  assert.equal(autoOffload.estimatedMemMb, 64);

  const turntable = estimateWorkloadProfile('render_3d_turntable', { path: 'hero.glb' });
  assert.equal(turntable.lane, 'local_heavy');

  const explicitOffload = estimateWorkloadProfile('compute_offload_3d', { device: 'room-pc' });
  assert.equal(explicitOffload.lane, 'offload');
  assert.equal(explicitOffload.device, 'room-pc');
});

test('JobQueue holds heavy local jobs under memory pressure without blocking offload jobs, then resumes when RAM recovers', async () => {
  let availableMb = 2200; // below reserveMb (3277 on 16GB swapless)
  const queue = new JobQueue({
    memorySampler: () => makeMem({ totalMb: 16384, availableMb, hasSwap: false }),
    limits: { pollMs: 30, reserveMb: 3200, maxLocalHeavy: 1, maxOffloadPerDevice: 2 },
  });

  try {
    const heavy = queue.submit({
      kind: 'studio3d_pipe',
      label: 'heavy-anim',
      lane: 'local_heavy',
      estimatedMemMb: 1280,
    }, async () => ({ frames: 24 }));

    const offload = queue.submit({
      kind: 'compute_offload_3d',
      label: 'remote-render',
      lane: 'offload',
      device: 'room-pc',
      estimatedMemMb: 64,
    }, async () => ({ remote: true }));

    // Offload job should complete immediately even while heavy local job is held for RAM.
    const offRes = await queue.wait(offload.id, { timeoutMs: 2000 });
    assert.equal(offRes.completed, true);
    assert.equal(offRes.jobs[0].status, 'done');

    const snapDuringPressure = queue.status();
    assert.equal(snapDuringPressure.underMemoryPressure, true);
    const heldJob = queue.get(heavy.id)!;
    assert.equal(heldJob.status, 'queued');
    assert.match(heldJob.waitReason ?? '', /RAM|memory/i);

    // Simulate memory freeing up; the queue poll should automatically launch the held job.
    availableMb = 9500;
    const heavyRes = await queue.wait(heavy.id, { timeoutMs: 3000 });
    assert.equal(heavyRes.completed, true);
    assert.equal(heavyRes.jobs[0].status, 'done');
    assert.deepEqual(heavyRes.jobs[0].result, { frames: 24 });
  } finally {
    queue.close();
  }
});

test('JobQueue enforces per-lane concurrency, committed RAM budget, and priority ordering', async () => {
  const queue = new JobQueue({
    memorySampler: () => makeMem({ totalMb: 16384, availableMb: 10000, hasSwap: false }),
    limits: { pollMs: 25, reserveMb: 2048, maxLocalHeavy: 1, maxLocalLight: 2 },
  });

  try {
    let activeHeavy = 0;
    let peakHeavy = 0;
    const order: string[] = [];

    const first = queue.submit({ kind: 'studio3d_render', label: 'first', lane: 'local_heavy', priority: 'normal', estimatedMemMb: 1024 }, async () => {
      activeHeavy++;
      peakHeavy = Math.max(peakHeavy, activeHeavy);
      order.push('first');
      await sleep(80);
      activeHeavy--;
      return 'first';
    });

    // Give microtask a tick so `first` starts running before queuing low/high behind it.
    await sleep(15);

    const low = queue.submit({ kind: 'studio3d_render', label: 'low', lane: 'local_heavy', priority: 'low', estimatedMemMb: 1024 }, async () => {
      activeHeavy++;
      peakHeavy = Math.max(peakHeavy, activeHeavy);
      order.push('low');
      await sleep(20);
      activeHeavy--;
      return 'low';
    });

    const high = queue.submit({ kind: 'studio3d_render', label: 'high', lane: 'local_heavy', priority: 'high', estimatedMemMb: 1024 }, async () => {
      activeHeavy++;
      peakHeavy = Math.max(peakHeavy, activeHeavy);
      order.push('high');
      await sleep(20);
      activeHeavy--;
      return 'high';
    });

    const settled = await queue.wait([first.id, low.id, high.id], { mode: 'all', timeoutMs: 3000 });
    assert.equal(settled.completed, true);
    assert.equal(peakHeavy, 1, 'heavy local lane must stay serialized at maxLocalHeavy=1');
    assert.deepEqual(order, ['first', 'high', 'low'], 'high priority queued job must run before low priority');

    // Light jobs should run concurrently up to maxLocalLight=2
    let activeLight = 0;
    let peakLight = 0;
    const l1 = queue.submit({ kind: 'photo_edit', lane: 'local_light', estimatedMemMb: 256 }, async () => {
      activeLight++;
      peakLight = Math.max(peakLight, activeLight);
      await sleep(70);
      activeLight--;
      return 1;
    });
    const l2 = queue.submit({ kind: 'photo_edit', lane: 'local_light', estimatedMemMb: 256 }, async () => {
      activeLight++;
      peakLight = Math.max(peakLight, activeLight);
      await sleep(70);
      activeLight--;
      return 2;
    });
    const lDone = await queue.wait([l1.id, l2.id], { mode: 'all', timeoutMs: 3000 });
    assert.equal(lDone.completed, true);
    assert.equal(peakLight, 2, 'two light jobs should run in parallel');
  } finally {
    queue.close();
  }
});

test('JobQueue supports cancellation (queued and running) and per-job timeouts with AbortSignal', async () => {
  const queue = new JobQueue({
    memorySampler: () => makeMem({ totalMb: 16384, availableMb: 12000 }),
    limits: { pollMs: 25, maxLocalHeavy: 1 },
  });

  try {
    let runningAborted = false;
    let queuedRan = false;

    const running = queue.submit({ kind: 'studio3d_render', lane: 'local_heavy', estimatedMemMb: 512 }, async (signal) => {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          runningAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    });

    await sleep(15);

    const queued = queue.submit({ kind: 'studio3d_render', lane: 'local_heavy', estimatedMemMb: 512 }, async () => {
      queuedRan = true;
      return 'should-not-run';
    });

    assert.equal(queue.cancel(queued.id), true);
    assert.equal(queue.get(queued.id)?.status, 'cancelled');
    assert.equal(queue.cancel(running.id), true);

    const done = await queue.wait([running.id, queued.id], { mode: 'all', timeoutMs: 2000 });
    assert.equal(done.completed, true);
    assert.equal(runningAborted, true);
    assert.equal(queuedRan, false);
    assert.equal(queue.get(running.id)?.status, 'cancelled');

    // Timeout enforcement
    let timedOutAborted = false;
    const slow = queue.submit({ kind: 'photo_edit', lane: 'local_light', estimatedMemMb: 128, timeoutMs: 1000 }, async (signal) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 5000);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          timedOutAborted = true;
          reject(new Error('timed out'));
        }, { once: true });
      });
    });
    const slowWait = await queue.wait(slow.id, { timeoutMs: 3000 });
    assert.equal(slowWait.completed, true);
    assert.equal(timedOutAborted, true);
    assert.equal(slowWait.jobs[0].status, 'failed');
    assert.match(slowWait.jobs[0].error ?? '', /timed out/i);
  } finally {
    queue.close();
  }
});

test('MCP job queue tools enqueue batches non-blockingly and settle with results', async () => {
  const names = new Set(MCP_TOOLS.map((t) => t.name));
  for (const expected of ['job_submit', 'job_submit_batch', 'job_status', 'job_list', 'job_wait', 'job_cancel']) {
    assert.ok(names.has(expected), `expected MCP tool ${expected}`);
  }

  const cleanups: (() => Promise<void>)[] = [];
  const stubSession = {
    close: async () => {},
  } as unknown as ModelRenderSession;

  const handle = createMcpHandler(stubSession, {
    onCleanup: (fn) => cleanups.push(fn),
    queueOptions: {
      memorySampler: () => makeMem({ totalMb: 16384, availableMb: 12000 }),
      limits: { pollMs: 25, maxLocalHeavy: 1, maxLocalLight: 2 },
    },
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const resp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(resp && resp.result);
    return resp.result as { isError?: boolean; content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] };
  };

  try {
    // Reject non-queueable tool
    const bad = await call('job_submit', { tool: 'studio3d_spec', args: {} });
    assert.equal(bad.isError, true);

    const listEmpty = await call('job_list', {});
    const emptyJson = JSON.parse((listEmpty.content[0] as { type: 'text'; text: string }).text);
    assert.equal(emptyJson.queued, 0);
    assert.equal(typeof emptyJson.memory.availableMb, 'number');

    if (findBobBinary()) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-q-'));
      try {
        const glb1 = path.join(tmp, 'cube1.glb');
        const glb2 = path.join(tmp, 'cube2.glb');
        const png = path.join(tmp, 'preview.png');
        const submitted = await call('job_submit_batch', {
          jobs: [
            { tool: 'studio3d_pipe', label: 'cube-1', args: { pipe: 'cube = box(0.2, 0.2, 0.2)', solid: true, out_glb: glb1, execution: 'local' } },
            { tool: 'studio3d_pipe', label: 'cube-2', args: { pipe: 'ball = sphere(0.15)', solid: true, out_glb: glb2, execution: 'local' } },
            { tool: 'studio3d_pipe', label: 'render-1', args: { pipe: 'cube = box(0.2, 0.2, 0.2)\ncamera((0.4, -0.5, 0.3), (0,0,0), fov=36)\nrender(size=(160, 120), spp=4)', solid: true, render_path: png, width: 160, height: 120, spp: 4, execution: 'local' } },
          ],
        });
        assert.ok(!submitted.isError);
        const subJson = JSON.parse((submitted.content[0] as { type: 'text'; text: string }).text);
        assert.equal(subJson.count, 3);
        const ids = subJson.jobs.map((j: any) => j.id);

        const waited = await call('job_wait', { job_ids: ids, mode: 'all', timeout_ms: 20_000, return_images: true });
        assert.ok(!waited.isError);
        const waitJson = JSON.parse((waited.content[0] as { type: 'text'; text: string }).text);
        assert.equal(waitJson.completed, true);
        assert.equal(waitJson.jobs.every((j: any) => j.status === 'done'), true);
        assert.ok(fs.existsSync(glb1) && fs.existsSync(glb2) && fs.existsSync(png));
        assert.ok(waited.content.some((c) => c.type === 'image'), 'job_wait should attach inline preview image');

        // job_status should also return the image for the completed render job
        const st = await call('job_status', { job_id: ids[2], return_image: true });
        assert.ok(st.content.some((c) => c.type === 'image'));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } finally {
    await Promise.allSettled(cleanups.map((fn) => fn()));
  }
});

test('HTTP /api/jobs routes submit, inspect, cancel, and pace worker execution', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-http-q-'));
  const srv = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rubicon-test' };

  try {
    const stRes = await fetch(`${base}/api/jobs`, { headers });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json() as any;
    assert.equal(typeof stJson.memory.totalMb, 'number');
    assert.equal(typeof stJson.limits.maxLocalHeavy, 'number');

    const badRes = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'unknown_kind' }),
    });
    assert.equal(badRes.status, 400);

    if (findBobBinary()) {
      const outGlb = path.join(dataDir, 'queued.glb');
      const postRes = await fetch(`${base}/api/jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'studio3d_pipe', label: 'http-cube', pipe: 'cube = box(0.2, 0.2, 0.2)', outGlb, solid: true }),
      });
      assert.equal(postRes.status, 202);
      const postJson = await postRes.json() as any;
      assert.ok(postJson.job?.id);

      // Poll GET /api/jobs/:id until done
      let finalJob: any = null;
      for (let i = 0; i < 60; i++) {
        const g = await fetch(`${base}/api/jobs/${encodeURIComponent(postJson.job.id)}`, { headers });
        assert.equal(g.status, 200);
        finalJob = (await g.json() as any).job;
        if (finalJob.status === 'done' || finalJob.status === 'failed') break;
        await sleep(50);
      }
      assert.equal(finalJob?.status, 'done', `expected done, got ${JSON.stringify(finalJob)}`);
      assert.ok(fs.existsSync(outGlb));

      // Cancel on finished job returns cancelled=false cleanly (200)
      const cancelRes = await fetch(`${base}/api/jobs/${encodeURIComponent(postJson.job.id)}/cancel`, {
        method: 'POST',
        headers,
      });
      assert.equal(cancelRes.status, 200);
      const cancelJson = await cancelRes.json() as any;
      assert.equal(cancelJson.cancelled, false);

      // Also verify /api/compute/worker/execute runs cleanly through the server's JobQueue
      const workerRes = await fetch(`${base}/api/compute/worker/execute`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'studio3d_pipe', pipe: 'cube = box(0.1, 0.1, 0.1)', format: 'glb', solid: true }),
      });
      assert.equal(workerRes.status, 200);
      const workerJson = await workerRes.json() as any;
      assert.equal(workerJson.ok, true);
      assert.ok(typeof workerJson.artifact?.base64 === 'string' && workerJson.artifact.base64.length > 20);
    }
  } finally {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
