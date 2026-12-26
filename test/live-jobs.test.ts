// Tests for cross-process Live Build Jobs (LiveJobReporter, MCP/CLI sync, SSE /api/jobs/events,
// artifact preview security & locked-folder blocking, and live GUI rendering in headless Chrome).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  LiveJobReporter,
  liveJobsDirFor,
  makeFileArtifact,
  readExternalLiveJobs,
  sanitizeLiveJobForHttp,
} from '../src/live-jobs.ts';
import { startServer } from '../src/main.ts';
import { createMcpHandler } from '../src/mcp.ts';
import type { ModelRenderSession } from '../src/model-render.ts';
import { findBobBinary } from '../src/studio3d/engine.ts';
import { chrome, openChrome, PRELUDE, SOFTWARE_WEBGL } from './chrome.ts';
import { cleanupStack } from './cleanup.ts';
import { glbTriangle } from './model-fixtures.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('LiveJobReporter publishes atomic snapshots, tracks parts/artifacts, and reader handles dead PIDs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-jobs-unit-'));
  try {
    const dir = liveJobsDirFor(tmp);
    const glb = path.join(tmp, 'helmet.glb');
    fs.writeFileSync(glb, glbTriangle([0.2, 0.7, 0.9]));

    const reporter = new LiveJobReporter({ dir, source: 'mcp' });
    const started = reporter.startJob({
      kind: 'studio3d_build_parts',
      label: 'Build parts: armor',
      lane: 'local_heavy',
      estimatedMemMb: 1024,
    });
    reporter.addPart(started.id, {
      name: 'helmet',
      status: 'built',
      triangles: 480,
      closed: true,
      ms: 42,
      file: glb,
    }, 1, 3);

    const aliveRead = readExternalLiveJobs(dir, { isAlive: () => true });
    assert.equal(aliveRead.length, 1);
    assert.equal(aliveRead[0].status, 'running');
    assert.equal(aliveRead[0].progressDone, 1);
    assert.equal(aliveRead[0].progressTotal, 3);
    assert.equal(aliveRead[0].parts?.length, 1);
    assert.equal(aliveRead[0].artifacts?.length, 1);

    // HTTP sanitization strips raw filesystem paths and assigns a safe API URL.
    const { publicJob, artifactPaths } = sanitizeLiveJobForHttp(aliveRead[0]);
    assert.equal(publicJob.parts?.[0]?.file, undefined);
    assert.equal(publicJob.artifacts?.[0]?.path, undefined);
    assert.match(publicJob.artifacts?.[0]?.url ?? '', /^\/api\/jobs\/.+\/artifacts\/.+$/);
    assert.equal(artifactPaths.get(publicJob.artifacts![0].id), path.resolve(glb));

    // When the owning PID is no longer alive, running jobs are downgraded cleanly instead of hanging forever.
    const deadRead = readExternalLiveJobs(dir, { isAlive: () => false, pruneStale: false });
    assert.equal(deadRead.length, 1);
    assert.equal(deadRead[0].status, 'failed');
    assert.match(deadRead[0].error ?? '', /Process exited/i);

    reporter.finishJob(started.id, 'done', { summary: '3/3 built' });
    const doneRead = readExternalLiveJobs(dir, { isAlive: () => true });
    assert.equal(doneRead[0].status, 'done');
    assert.equal(doneRead[0].summary, '3/3 built');
    reporter.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GET /api/jobs, SSE /api/jobs/events, and artifact serving enforce local-only and locked folders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-jobs-http-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const openDir = path.join(tmp, 'open');
  const secretDir = path.join(tmp, 'secret');
  fs.mkdirSync(openDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  const openGlb = path.join(openDir, 'plate.glb');
  const secretGlb = path.join(secretDir, 'hidden.glb');
  fs.writeFileSync(openGlb, glbTriangle([0.9, 0.6, 0.2]));
  fs.writeFileSync(secretGlb, glbTriangle([0.9, 0.1, 0.1]));

  const srv = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true });
  cleanup.defer(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'rubicon-test' };

  // Lock the secret folder so any job artifact pointing into it must be rejected with 404.
  const lockRes = await fetch(`${base}/api/lock/folders`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path: secretDir, pin: '654321' }),
  });
  assert.equal(lockRes.status, 200);

  // Publish an external live job with both an open artifact and a locked-folder artifact.
  const reporter = new LiveJobReporter({ dir: liveJobsDirFor(dataDir), source: 'mcp' });
  cleanup.defer(() => reporter.close());
  const job = reporter.startJob({
    kind: 'studio3d_build_parts',
    label: 'Build parts: gauntlet',
    lane: 'local_heavy',
    estimatedMemMb: 1024,
  });
  const openArt = reporter.addArtifact(job.id, openGlb, 'plate.glb')!;
  const secretArt = reporter.addArtifact(job.id, secretGlb, 'hidden.glb')!;
  assert.ok(openArt && secretArt);

  // Verify GET /api/jobs merges external live job and updates active counts.
  const listRes = await fetch(`${base}/api/jobs`, { headers });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json() as any;
  assert.equal(listJson.active.total, 1);
  assert.equal(listJson.active.localHeavy, 1);
  const found = listJson.jobs.find((j: any) => j.id === job.id);
  assert.ok(found, 'external live job appears in GET /api/jobs');
  assert.equal(found.source, 'mcp');
  assert.equal(found.artifacts.every((a: any) => a.path === undefined && typeof a.url === 'string'), true);

  // Open artifact serves cleanly on localhost.
  const openFetch = await fetch(`${base}${found.artifacts.find((a: any) => a.id === openArt.id).url}`, { headers });
  assert.equal(openFetch.status, 200);
  assert.equal(openFetch.headers.get('content-type'), 'model/gltf-binary');
  assert.ok((await openFetch.arrayBuffer()).byteLength > 20);

  // Locked-folder artifact is blocked with 404 even on localhost.
  const secretFetch = await fetch(`${base}${found.artifacts.find((a: any) => a.id === secretArt.id).url}`, { headers });
  assert.equal(secretFetch.status, 404);

  // Verify SSE /api/jobs/events delivers initial snapshot and live completion event.
  const sseEvents: any[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port: srv.port,
      path: '/api/jobs/events',
      headers: { Accept: 'text/event-stream' },
    }, (res) => {
      assert.equal(res.statusCode, 200);
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine.slice(6));
          sseEvents.push(parsed);
          if (sseEvents.length === 1) {
            reporter.finishJob(job.id, 'done', { summary: 'All done' });
          } else if (parsed.jobs.find((j: any) => j.id === job.id)?.status === 'done') {
            req.destroy();
            resolve();
          }
        }
      });
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET') resolve();
      else reject(err);
    });
    setTimeout(() => {
      req.destroy();
      reject(new Error(`SSE timed out with ${sseEvents.length} events`));
    }, 5000).unref();
  });

  assert.ok(sseEvents.length >= 2);
  assert.equal(sseEvents[0].jobs.find((j: any) => j.id === job.id)?.status, 'running');
  assert.equal(sseEvents[sseEvents.length - 1].jobs.find((j: any) => j.id === job.id)?.status, 'done');
});

/** What a server sends on GET /api/events, event by event. `at` says when each block of text arrived. */
async function pageEvents(port: number, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers, signal: abort.signal });
  assert.equal(res.status, 200);
  const blocks: string[] = [];
  const read = (async () => {
    let text = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (text + chunk).split('\n\n');
      text = parts.pop()!;
      blocks.push(...parts);
    }
  })().catch(() => {});
  const jobs = () => blocks.filter((b) => /^event: jobs$/m.test(b));
  const until = async (fn: () => unknown, what: string) => {
    for (let i = 0; i < 200 && !fn(); i++) await wait(25);
    assert.ok(fn(), `${what}: ${blocks.join(' | ').slice(0, 400)}`);
  };
  return { blocks, jobs, until, close: async () => { abort.abort(); await read; } };
}

test('GET /api/events carries build jobs to this computer only, each server its own', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-jobs-merged-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const start = async (name: string) => {
    const dataDir = path.join(tmp, name);
    const app = await startServer({ dataDir, host: '127.0.0.1', port: 0, quiet: true, controlToken: 'tray' });
    cleanup.defer(() => app.close());
    const reporter = new LiveJobReporter({ dir: liveJobsDirFor(dataDir), source: 'mcp' });
    cleanup.defer(() => reporter.close());
    return { app, reporter, job: reporter.startJob({ kind: 'test', label: `Build ${name}`, lane: 'local_light', estimatedMemMb: 1 }) };
  };
  const [a, b] = [await start('first'), await start('second')];

  const [onA, onB] = [await pageEvents(a.app.port), await pageEvents(b.app.port)];
  for (const [s, own, other] of [[onA, 'first', 'second'], [onB, 'second', 'first']] as const) {
    await s.until(() => s.jobs().length, 'the first jobs');
    assert.match(s.blocks[0], /^retry: 5000\nid: \d+\nevent: ready\ndata: .*"jobs":true/);
    assert.ok(s.jobs()[0].includes(`Build ${own}`) && !s.jobs()[0].includes(`Build ${other}`));
  }
  a.reporter.finishJob(a.job.id, 'done', { summary: 'All done' });
  await onA.until(() => onA.jobs().at(-1)!.includes('All done'), 'the finished job');
  assert.ok(onA.jobs().every((f) => !/^id:/m.test(f)), 'an id would hide missed watch state from a client that reconnects');
  assert.ok(!onB.blocks.join().includes('Build first'));
  await onA.close();
  await onB.close();

  const head = await fetch(`http://127.0.0.1:${a.app.port}/api/events`, { method: 'HEAD' });
  assert.equal(head.status, 200);

  // A browser on this computer that must pair like any other, and so is not trusted with the jobs.
  const post = (p: string, body: object, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${a.app.port}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rubicon-test', ...headers }, body: JSON.stringify(body),
  });
  const { code } = await (await post('/api/control/pair', {}, { Authorization: 'Bearer tray' })).json() as any;
  a.app.store.update({ trustLocal: false });
  const Cookie = (await post('/api/pair/redeem', { code })).headers.get('set-cookie')!.split(';')[0];
  const paired = await pageEvents(a.app.port, { Cookie });
  await paired.until(() => paired.blocks.length, 'ready');
  await wait(2000); // Those who get jobs get them at once.
  assert.equal(paired.blocks.length, 1);
  assert.doesNotMatch(paired.blocks[0], /jobs/);
  assert.equal((await fetch(`http://127.0.0.1:${a.app.port}/api/jobs/events`, { headers: { Cookie } })).status, 403);
  await paired.close();
});

test('jobs are sent when they change, and otherwise only now and then', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-jobs-idle-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = await startServer({ dataDir: tmp, host: '127.0.0.1', port: 0, quiet: true });
  cleanup.defer(() => app.close());
  const reporter = new LiveJobReporter({ dir: liveJobsDirFor(tmp), source: 'mcp' });
  cleanup.defer(() => reporter.close());
  const job = reporter.startJob({ kind: 'test', label: 'Build slowly', lane: 'local_light', estimatedMemMb: 1 });
  const data = (block: string) => JSON.parse(block.slice(block.indexOf('data: ') + 6));

  const first = await pageEvents(app.port);
  cleanup.defer(() => first.close());
  await first.until(() => first.jobs().length, 'the first jobs');
  const opened = performance.now();
  await wait(5000); // Three checks.
  assert.equal(first.jobs().length, 1, 'a running job that reports nothing new is not sent again');

  const second = await pageEvents(app.port);
  cleanup.defer(() => second.close());
  await second.until(() => second.jobs().length, 'the first jobs of a page that opens later');
  assert.equal(data(second.jobs()[0]).jobs[0].label, 'Build slowly');
  assert.ok(data(second.jobs()[0]).memory.totalMb > 0);
  assert.equal(first.jobs().length, 1);

  const changed = performance.now();
  reporter.updateJob(job.id, { progress: 'Half way' });
  for (const s of [first, second]) await s.until(() => s.jobs().length > 1, 'the progress');
  assert.ok(performance.now() - changed < 3000, 'at once, or at the next check');
  for (const s of [first, second]) assert.equal(data(s.jobs()[1]).jobs[0].progress, 'Half way');

  const refreshes = first.jobs().length;
  while (first.jobs().length === refreshes && performance.now() - opened < 30_000) await wait(100);
  assert.ok(performance.now() - changed > 10_000, 'nothing is sent in between');
  assert.equal(data(first.jobs().at(-1)!).jobs[0].progress, 'Half way');
  assert.ok(first.jobs().length > refreshes, 'the memory reading is brought up to date');
});

test('a new memory reading redraws nothing on Live Builds, and changed jobs keep keyboard focus', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-focus-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const page = await openChrome(`http://127.0.0.1:${app.port}/#/studio/live`, '1200,900', path.join(tmp, 'chrome'));
  cleanup.defer(() => page.close());
  const seen = await page.run(`${PRELUDE}
    await wait(() => document.querySelector('.lj-mem-head')?.textContent.includes('RAM'), 'the memory reading');
    const { pageStream, getLiveJobsState } = await import('/live-jobs.js');
    const start = getLiveJobsState().snapshot;
    const send = (patch) => pageStream.received({ ...start, ...patch });
    const memory = (gb) => ({ ...start.memory, totalMb: 64 * 1024, availableMb: gb * 1024, usedPct: 50 });
    const job = (id) => ({ id, label: 'Build ' + id, kind: 'test', source: 'server', lane: 'local_light', status: 'running', cancellable: true,
      estimatedMemMb: 1, createdAt: '2026-01-01T00:00:0' + id + '.000Z', startedAt: '2026-01-01T00:00:00.000Z' });
    const jobs = (...ids) => ({ jobs: ids.map(job), active: { ...start.active, total: ids.length } });
    const cancel = (id) => [...document.querySelectorAll('[data-job-id="' + id + '"] button')].find((b) => b.textContent === 'Cancel');
    const pill = () => [...document.querySelectorAll('.lj-board .st3-pill')].find((b) => b.textContent.startsWith('All'));

    const kept = [];
    for (const el of [pill(), document.querySelector('.st3-toolbar input'), document.querySelector('.lj-stage-body a')]) {
      el.focus();
      send({ memory: memory(11) });
      kept.push(document.activeElement === el);
    }
    const page = document.querySelector('.lj-page');
    let added = 0;
    const count = (list) => { for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) added++; };
    const watcher = new MutationObserver(count);
    watcher.observe(page, { childList: true, subtree: true });
    send({ memory: memory(12) });
    count(watcher.takeRecords());
    watcher.disconnect();
    const text = [...page.querySelectorAll('.lj-mem-head, .st3-toolbar .lj-meta-pill')].map((el) => el.textContent);

    pill().focus();
    send(jobs(1));
    const onPill = document.activeElement === pill();
    cancel(1).focus();
    send(jobs(2, 1));
    const onCancel = document.activeElement === cancel(1);
    send(jobs(2));
    return { kept, added, text, onPill, onCancel, onOther: document.activeElement === cancel(2) };`);
  assert.deepEqual(seen.kept, [true, true, true]);
  assert.equal(seen.added, 0);
  assert.equal(seen.text.length, 2);
  assert.ok(seen.text.every((line: string) => line.includes('12.0')), seen.text.join());
  assert.deepEqual([seen.onPill, seen.onCancel, seen.onOther], [true, true, false], 'never on another job’s Cancel');
});

test('a page holds one stream, and none on the Compute page of a paired device', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-one-stream-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true, controlToken: 'tray' });
  cleanup.defer(() => app.close());
  const reporter = new LiveJobReporter({ dir: liveJobsDirFor(dataDir), source: 'mcp' });
  cleanup.defer(() => reporter.close());
  reporter.startJob({ kind: 'test', label: 'Build one stream', lane: 'local_light', estimatedMemMb: 1 });
  const base = `http://127.0.0.1:${app.port}`;
  const asked: string[] = [];
  app.server.on('request', (req) => { if (/^\/api\/(events|jobs)/.test(req.url!)) asked.push(req.url!); });

  const page = await openChrome(`${base}/#/studio/live`, '1200,900', path.join(tmp, 'chrome'));
  cleanup.defer(() => page.close());
  await page.run(`${PRELUDE}
    await wait(() => document.querySelector('.lj-job-card')?.textContent.includes('Build one stream'), 'the job');`);
  assert.deepEqual(asked, ['/api/events']);

  const { code } = await (await fetch(`${base}/api/control/pair`, {
    method: 'POST', headers: { Authorization: 'Bearer tray', 'X-Requested-With': 'rubicon-test', 'Content-Type': 'application/json' }, body: '{}',
  })).json() as any;
  app.store.update({ trustLocal: false });
  await page.run(`await fetch('/api/pair/redeem', { method: 'POST', headers: { 'X-Requested-With': 'rubicon', 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify({ code }))} });
    location.hash = '#/studio/compute'; location.reload();`);
  asked.length = 0;
  await page.run(`${PRELUDE} await wait(() => document.querySelector('.stc-root .lj-board, .stc-live-span'), 'the Compute page'); await settle();`);
  await wait(500);
  assert.ok(asked.includes('/api/events'));
  assert.ok(!asked.includes('/api/jobs/events'), asked.join(' '));
});

test('MCP studio3d_build_parts publishes live part progress and artifacts into liveJobsDir', { skip: !findBobBinary() && 'needs Bob binary' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-live-parts-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const outDir = path.join(tmp, 'out');
  const combined = path.join(tmp, 'all.glb');
  const liveDir = liveJobsDirFor(dataDir);

  const cleanups: (() => Promise<void>)[] = [];
  const handle = createMcpHandler({ close: async () => {} } as unknown as ModelRenderSession, {
    onCleanup: (fn) => cleanups.push(fn),
    liveJobsDir: liveDir,
  });
  cleanup.defer(() => Promise.allSettled(cleanups.map((fn) => fn())));

  const resp = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'studio3d_build_parts',
      arguments: {
        out_dir: outDir,
        combined,
        parts: [
          { name: 'base', pipe: 'b = box(0.2, 0.2, 0.1)' },
          { name: 'cap', pipe: 'c = sphere(0.08)' },
        ],
      },
    },
  });
  assert.ok(resp && resp.result && !(resp.result as any).isError);

  const external = readExternalLiveJobs(liveDir, { isAlive: () => true });
  assert.equal(external.length, 1);
  assert.equal(external[0].kind, 'studio3d_build_parts');
  assert.equal(external[0].status, 'done');
  assert.equal(external[0].progressDone, 2);
  assert.equal(external[0].progressTotal, 2);
  assert.equal(external[0].parts?.length, 2);
  assert.ok(external[0].artifacts?.some((a) => a.name === 'all.glb'));
});

test('GUI shows live-building jobs across rail, Compute & Link, 3D Studio, Activity, and live 3D modal', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-live-jobs-e2e-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const glbPath = path.join(tmp, 'chest_plate.glb');
  fs.writeFileSync(glbPath, glbTriangle([0.9, 0.65, 0.2]));

  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;

  // Publish an active multi-part live build into the isolated server's live-jobs folder.
  const reporter = new LiveJobReporter({ dir: liveJobsDirFor(dataDir), source: 'mcp' });
  cleanup.defer(() => reporter.close());
  const live = reporter.startJob({
    kind: 'studio3d_build_parts',
    label: 'Build parts: mech_armor',
    lane: 'local_heavy',
    estimatedMemMb: 1024,
  });
  reporter.addPart(live.id, {
    name: 'chest_plate',
    status: 'built',
    triangles: 320,
    closed: true,
    ms: 35,
    file: glbPath,
  }, 1, 3);

  const page = await openChrome(`${base}/#/studio/compute`, '1360,900', path.join(tmp, 'chrome-profile'), SOFTWARE_WEBGL);
  cleanup.defer(() => page.close());

  await page.run(`
    window.__e2eErrors = [];
    window.addEventListener('error', (e) => window.__e2eErrors.push(e.message || String(e)));
    window.addEventListener('unhandledrejection', (e) => window.__e2eErrors.push(String(e.reason)));
    ${PRELUDE}
    location.hash = '#/studio/compute';
  `);

  // 1. Verify always-visible Live Builds nav link + floating bottom-right dock on Home (#/)
  const homeDockCheck = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/';
    for (let i = 0; i < 60; i++) {
      const dock = document.querySelector('.lj-dock');
      if (dock && !dock.hidden) break;
      await wait(120);
    }
    const navLink = document.querySelector('.rail a[data-path="/studio/live"]');
    const dock = document.querySelector('.lj-dock');
    const dockVisibleOnHome = Boolean(dock && !dock.hidden);
    const dockText = dock?.textContent || '';
    const watchBtn = dock?.querySelector('a[href="#/studio/live"]');
    watchBtn?.click();
    for (let i = 0; i < 60; i++) {
      if (location.hash === '#/studio/live' && document.querySelector('.lj-stage-body canvas.st3-canvas')) break;
      await wait(120);
    }
    return {
      hasNavLink: Boolean(navLink),
      dockVisibleOnHome,
      dockText,
      landedHash: location.hash,
      dockHiddenOnLivePage: Boolean(document.querySelector('.lj-dock')?.hidden),
      hasInline3dStage: Boolean(document.querySelector('.lj-stage-body canvas.st3-canvas')),
    };
  `);
  assert.equal(homeDockCheck.hasNavLink, true, JSON.stringify(homeDockCheck));
  assert.equal(homeDockCheck.dockVisibleOnHome, true, JSON.stringify(homeDockCheck));
  assert.match(homeDockCheck.dockText, /Build parts: mech_armor/);
  assert.equal(homeDockCheck.landedHash, '#/studio/live');
  assert.equal(homeDockCheck.dockHiddenOnLivePage, true);
  assert.equal(homeDockCheck.hasInline3dStage, true, 'split-screen Live Builds stage renders 3D canvas automatically');

  // 2. Verify rail indicator + Compute & Link live build card + part progress + 3D preview modal
  const computeCheck = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/compute';
    for (let i = 0; i < 60; i++) {
      if (document.querySelector('.stc-grid .lj-job-card.is-running')) break;
      await wait(120);
    }
    const pill = document.querySelector('.rail [data-live-jobs-pill]');
    const badge = document.querySelector('.rail [data-live-jobs-badge]');
    const card = document.querySelector('.lj-job-card.is-running');
    const partChip = document.querySelector('.lj-part-chip');
    // Open the interactive 3D preview modal from the live job card
    const previewBtn = [...document.querySelectorAll('.lj-artifacts button')].find((b) => b.textContent?.includes('Preview'));
    previewBtn?.click();
    let hasModalCanvas = false;
    for (let i = 0; i < 40; i++) {
      if (document.querySelector('.lj-modal-overlay canvas.st3-canvas')) {
        hasModalCanvas = true;
        break;
      }
      await wait(100);
    }
    document.querySelector('.lj-modal-overlay button')?.click();
    // Close modal via Close button
    const closeBtn = [...document.querySelectorAll('.lj-modal-head button')].find((b) => b.textContent?.includes('Close'));
    closeBtn?.click();
    return {
      pillVisible: Boolean(pill && !pill.hidden),
      pillText: pill?.textContent || '',
      badgeText: badge?.textContent || '',
      cardText: card?.textContent || '',
      partText: partChip?.textContent || '',
      hasModalCanvas,
    };
  `);
  assert.equal(computeCheck.pillVisible, true, JSON.stringify(computeCheck));
  assert.match(computeCheck.pillText, /Building 1 job/i);
  assert.equal(computeCheck.badgeText, '1');
  assert.match(computeCheck.cardText, /Build parts: mech_armor/);
  assert.match(computeCheck.cardText, /1\/3 parts/);
  assert.match(computeCheck.partText, /chest_plate/);
  assert.equal(computeCheck.hasModalCanvas, true);

  // 2. Verify 3D Studio shows live builds button and drawer
  const studioCheck = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/studio/3d';
    for (let i = 0; i < 60; i++) {
      const btn = [...document.querySelectorAll('.st3-toolbar button')].find((b) => b.textContent?.includes('Live Build'));
      if (btn && !btn.hidden) {
        btn.click();
        await wait(120);
        const drawer = document.querySelector('.st3-live-drawer');
        return {
          btnText: btn.textContent || '',
          drawerOpen: Boolean(drawer && !drawer.hidden),
          drawerText: drawer?.textContent || '',
        };
      }
      await wait(120);
    }
    return { btnText: '', drawerOpen: false, drawerText: '' };
  `);
  assert.match(studioCheck.btnText, /1 Live Build/i);
  assert.equal(studioCheck.drawerOpen, true);
  assert.match(studioCheck.drawerText, /Build parts: mech_armor/);

  // 3. Verify Activity shows Live build & compute jobs, and live SSE completion updates UI to Done!
  const activityBefore = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    location.hash = '#/activity';
    for (let i = 0; i < 40; i++) {
      if (document.querySelector('.lj-job-card.is-running')) break;
      await wait(120);
    }
    return { text: document.querySelector('.lj-board')?.textContent || '' };
  `);
  assert.match(activityBefore.text, /Build parts: mech_armor/);

  reporter.finishJob(live.id, 'done', {
    summary: '3 built, 0 failed',
    artifacts: [makeFileArtifact(glbPath, 'chest_plate.glb')!],
  });

  const afterDone = await page.run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 40; i++) {
      const card = document.querySelector('.lj-job-card[data-status="done"]');
      const pill = document.querySelector('.rail [data-live-jobs-pill]');
      if (card && pill?.hidden) {
        return { doneText: card.textContent || '', pillHidden: Boolean(pill.hidden) };
      }
      await wait(150);
    }
    return { doneText: '', pillHidden: false };
  `);
  assert.match(afterDone.doneText, /Done/);
  assert.equal(afterDone.pillHidden, true);

  const errors = await page.run(`return window.__e2eErrors;`);
  assert.deepEqual(errors, [], `unexpected browser errors: ${JSON.stringify(errors)}`);
});
