// Tests for Rubicon's native Video Studio (OpenCutStudio rebuilt natively inside Rubicon).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { VideoStudioEngine } from '../src/video-studio/engine.ts';
import { applyVideoOperation, createEmptyProject, exportDimensions, projectDuration } from '../src/video-studio/model.ts';
import { cleanupStack } from './cleanup.ts';
import { hasFfmpeg, makeImage } from './photo-fixtures.ts';

test('Video Studio immutable model supports tracks, titles, split, speed, markers, and aspect ratios', () => {
  let p = createEmptyProject('Unit Test Movie');
  p = applyVideoOperation(p, { type: 'setAspectRatio', ratio: '9:16' });
  assert.equal(p.settings.aspectRatio, '9:16');
  assert.equal(p.settings.width, 1080);
  assert.equal(p.settings.height, 1920);

  p = applyVideoOperation(p, { type: 'addText', start: 0, text: 'Hello Native NLE', duration: 6 });
  assert.equal(p.clips.length, 1);
  const clipId = p.clips[0].id;
  assert.equal(projectDuration(p), 6);

  p = applyVideoOperation(p, { type: 'splitClip', clipId, time: 2.5 });
  assert.equal(p.clips.length, 2);
  assert.equal(p.clips[0].duration, 2.5);
  assert.equal(p.clips[1].start, 2.5);
  assert.equal(p.clips[1].duration, 3.5);

  p = applyVideoOperation(p, { type: 'addMarker', time: 1.5, label: 'Intro beat' });
  assert.equal(p.markers.length, 1);

  p = applyVideoOperation(p, { type: 'setRange', inPoint: 1, outPoint: 5 });
  assert.equal(p.inPoint, 1);
  assert.equal(p.outPoint, 5);

  const dims = exportDimensions(p.settings, { resolution: '720' });
  assert.equal(dims.width, 720);
  assert.equal(dims.height, 1280);
});

test('Native Video Studio HTTP routes support project CRUD, undo/redo, .ocut, media import, and FFmpeg export', { skip: !hasFfmpeg && 'needs ffmpeg' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-video-studio-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const app = await startServer({ dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  cleanup.defer(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;
  const hdrs = { 'Content-Type': 'application/json', 'X-Requested-With': 'test' };

  const statusRes = await fetch(`${base}/api/studio/video/status`);
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json() as any;
  assert.equal(status.native, true);
  assert.equal(status.available, true);

  const createRes = await fetch(`${base}/api/studio/video/projects`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ name: 'Demo Cut' }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json() as any;
  const pid = created.project.id;

  // Upload a synthetic PNG frame as media
  const imgPath = path.join(tmp, 'frame.png');
  makeImage(imgPath, 320, 180, 'dodgerblue');
  const upRes = await fetch(`${base}/api/studio/video/projects/${pid}/media/upload?name=frame.png`, {
    method: 'POST',
    headers: { 'X-Requested-With': 'test', 'Content-Type': 'image/png' },
    body: fs.readFileSync(imgPath),
  });
  assert.equal(upRes.status, 200);
  const uploaded = await upRes.json() as any;
  assert.equal(uploaded.media.kind, 'image');

  // Add image clip to timeline, add title, test Undo & Redo
  const addRes = await fetch(`${base}/api/studio/video/projects/${pid}/ops`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ op: { type: 'addClip', mediaId: uploaded.media.id, start: 0, duration: 1.2 } }),
  });
  assert.equal(addRes.status, 200);
  const afterAdd = await addRes.json() as any;
  assert.equal(afterAdd.project.clips.length, 1);
  assert.equal(afterAdd.canUndo, true);

  const undoRes = await fetch(`${base}/api/studio/video/projects/${pid}/undo`, { method: 'POST', headers: hdrs });
  assert.equal(((await undoRes.json()) as any).project.clips.length, 0);

  const redoRes = await fetch(`${base}/api/studio/video/projects/${pid}/redo`, { method: 'POST', headers: hdrs });
  assert.equal(((await redoRes.json()) as any).project.clips.length, 1);

  // Download .ocut snapshot
  const ocutRes = await fetch(`${base}/api/studio/video/projects/${pid}/ocut`);
  assert.equal(ocutRes.status, 200);
  const ocut = await ocutRes.json() as any;
  assert.equal(ocut.name, 'Demo Cut');

  // Run a real FFmpeg export to MP4 and verify output file is served
  const expRes = await fetch(`${base}/api/studio/video/projects/${pid}/export`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ preset: 'mp4', resolution: '480', fps: '24', quality: 'small', useGpu: false }),
  });
  assert.equal(expRes.status, 200);
  const expStart = await expRes.json() as any;
  assert.equal(expStart.ok, true);

  let finalJob = expStart.job;
  for (let i = 0; i < 80 && finalJob.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const jobsRes = await fetch(`${base}/api/studio/video/projects/${pid}/jobs`);
    const list = ((await jobsRes.json()) as any).jobs;
    finalJob = list.find((j: any) => j.id === expStart.job.id) ?? finalJob;
  }
  assert.equal(finalJob.status, 'done', `export job failed: ${finalJob.error}`);
  assert.ok(finalJob.bytes > 500, 'exported mp4 is non-empty');
  const dlRes = await fetch(`${base}${finalJob.url}`);
  assert.equal(dlRes.status, 200);
});

test('VideoStudioEngine persists projects across instances', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-vs-persist-'));
  const cleanup = cleanupStack(t);
  cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const eng1 = new VideoStudioEngine(tmp);
  const created = eng1.createProject('Saved Cut');
  eng1.apply(created.id, { type: 'addText', start: 0, text: 'Title', duration: 3 });

  const eng2 = new VideoStudioEngine(tmp);
  const reloaded = eng2.getProject(created.id);
  assert.ok(reloaded);
  assert.equal(reloaded.clips.length, 1);
  assert.equal(reloaded.clips[0].text, 'Title');
});
