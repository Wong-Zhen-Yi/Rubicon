import net from 'node:net';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { EditorState, Job } from '../shared/model.js';

const exec = promisify(execFile),
  base = `http://127.0.0.1:${process.env.VIDEO_EDITOR_TEST_PORT ?? '4329'}`;
let directory: string,
  server: ReturnType<typeof spawn>,
  client: Client,
  logs = '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function api<T = EditorState>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(
    `${base}${route}`,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
  );
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  return data;
}
async function waitJob(id: string): Promise<Job> {
  for (let i = 0; i < 600; i++) {
    const state = await api('/api/state'),
      job = state.jobs.find((j) => j.id === id)!;
    if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
    await sleep(50);
  }
  throw Error('Job timed out');
}
before(
  async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-test-'));
    await exec(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=1920x1080:d=2:r=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-shortest',
        path.join(directory, 'source.mp4'),
      ],
      { windowsHide: true }
    );
    await sharp({ create: { width: 800, height: 600, channels: 3, background: '#d18354' } })
      .png()
      .toFile(path.join(directory, 'image.png'));
    server = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server/index.ts'], {
      env: {
        ...process.env,
        PORT: new URL(base).port,
        VIDEO_EDITOR_DATA_DIR: path.join(directory, 'data'),
        VIDEO_EDITOR_NO_DEMO: '1',
        VIDEO_EDITOR_ALLOWED_MEDIA_DIRS: directory,
        VIDEO_EDITOR_MCP_TOKEN: 'integration-test-token',
        VIDEO_EDITOR_ALLOW_RECORDING: '0',
        VIDEO_EDITOR_ALLOW_MICROPHONE: '0',
      },
      windowsHide: true,
    });
    server.stdout?.on('data', (b) => (logs += b));
    server.stderr?.on('data', (b) => (logs += b));
    for (let i = 0; i < 150; i++) {
      try {
        await api('/api/state');
        break;
      } catch {
        if (i === 149) throw Error(logs);
        await sleep(100);
      }
    }
    client = new Client({ name: 'OpenCutStudio integration test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer integration-test-token' } },
      })
    );
  },
  { timeout: 30000 }
);
after(async () => {
  await client?.close();
  server?.kill();
  if (server && server.exitCode === null)
    await new Promise<void>((resolve) => {
      server.once('close', () => resolve());
      setTimeout(resolve, 3000);
    });
  // Remove only the exact temporary directory created by this test.
  if (
    directory &&
    path.basename(directory).startsWith('opencutstudio-test-') &&
    path.dirname(directory) === os.tmpdir()
  )
    await fs.rm(directory, { recursive: true, force: true });
});

test(
  'media import, shared MCP edits, autosave, undo, reopen, composition and MP4 export work together',
  { timeout: 60000 },
  async () => {
    const form = new FormData();
    form.append(
      'files',
      new Blob([await fs.readFile(path.join(directory, 'source.mp4'))], { type: 'video/mp4' }),
      'source.mp4'
    );
    const response = await fetch(`${base}/api/media/import`, { method: 'POST', body: form });
    assert.equal(response.status, 202);
    const jobs: Job[] = await response.json();
    const imported = await waitJob(jobs[0].id);
    assert.equal(imported.status, 'done', imported.error);
    let state = await api('/api/state');
    const preparation = state.jobs.find(
      (j) => j.kind === 'prepare' && j.mediaId === imported.result
    )!;
    assert(preparation, 'Registration queues separate preview preparation');
    assert.equal((await waitJob(preparation.id)).status, 'done');
    state = await api('/api/state');
    assert.equal(state.project.media.length, 1);
    assert.equal(state.project.media[0].hasAudio, true);
    assert.equal(state.project.media[0].waveform?.length, 100);
    const detail = state.project.media[0].waveformDetail!;
    assert.equal(detail.samplesPerSecond, 100);
    const waveformResponse = await fetch(`${base}/media/${detail.file}`);
    assert.equal(waveformResponse.status, 200);
    assert.equal((await waveformResponse.arrayBuffer()).byteLength, detail.samples);
    assert(state.project.media[0].proxy, 'Large videos receive an optimized preview');
    const track = state.project.tracks.find((t) => t.kind === 'video')!;
    state = await api('/api/operation', {
      type: 'addClip',
      trackId: track.id,
      mediaId: state.project.media[0].id,
      start: 0,
    });
    const clipId = state.project.selectedId!;
    assert.equal(client.getServerVersion()?.name, 'opencutstudio-video-editor');
    const resources = await client.listResources();
    assert(resources.resources.some((resource) => resource.uri === 'opencutstudio://project'));
    const projectResource = await client.readResource({ uri: 'opencutstudio://project' });
    const resourceContent = projectResource.contents[0];
    assert('text' in resourceContent);
    assert.equal(JSON.parse(resourceContent.text).project.id, state.project.id);
    const tools = await client.listTools();
    assert(tools.tools.some((t) => t.name === 'start_export'));
    assert(tools.tools.some((t) => t.name === 'import_media'));
    assert(tools.tools.some((t) => t.name === 'measure_audio'));
    const analysisStart = await client.callTool({ name: 'measure_audio', arguments: {} });
    assert.equal(analysisStart.isError, undefined);
    const analysisJob = await waitJob(JSON.parse((analysisStart.content as any)[0].text).id);
    assert.equal(analysisJob.status, 'done', analysisJob.error);
    assert.equal(analysisJob.audioAnalysis!.clips.length, 1);
    assert.equal(typeof analysisJob.audioAnalysis!.mix.integrated, 'number');
    const matched = await api('/api/audio/match', { jobId: analysisJob.id, clipId, target: -30 });
    assert.notEqual(matched.project.clips[0].volume, 1);
    const staleMatch = await client.callTool({
      name: 'match_audio_level',
      arguments: { jobId: analysisJob.id, clipId, target: -30 },
    });
    assert.equal(staleMatch.isError, true);
    await api('/api/undo', {});
    const mcpMatch = await client.callTool({
      name: 'match_audio_level',
      arguments: { jobId: analysisJob.id, clipId, target: -30 },
    });
    assert.equal(mcpMatch.isError, undefined);
    await api('/api/undo', {});
    const edited = await client.callTool({
      name: 'update_clip',
      arguments: {
        clipId,
        patch: {
          duration: 1.5,
          cropLeft: 5,
          rotation: 4,
          brightness: 0.1,
          contrast: 1.1,
          saturation: 0.8,
          volume: 0.7,
          fadeIn: 0.2,
          fadeOut: 0.2,
        },
      },
    });
    assert.equal(edited.isError, undefined);
    state = await api('/api/state');
    assert.equal(state.project.clips[0].duration, 1.5);
    assert.equal(state.canUndo, true);
    const disk = JSON.parse(
      await fs.readFile(path.join(directory, 'data', 'autosave.json'), 'utf8')
    );
    assert.equal(disk.project.clips[0].rotation, 4);
    const undone = await api('/api/undo', {});
    assert.equal(undone.project.clips[0].duration, 2);
    state = await api('/api/redo', {});
    assert.equal(state.project.clips[0].duration, 1.5);
    state = await api('/api/operation', { type: 'detachAudio', clipId });
    assert.equal(state.project.clips[0].muted, true);
    assert.equal(state.project.clips[1].kind, 'audio');
    await client.callTool({
      name: 'add_text',
      arguments: { text: 'Export verification', start: 0.2, duration: 1 },
    });
    const imageImport = await client.callTool({
      name: 'import_media',
      arguments: { path: path.join(directory, 'image.png') },
    });
    const imageJob = JSON.parse((imageImport.content as any)[0].text);
    assert.equal((await waitJob(imageJob.id)).status, 'done');
    const imageResult = await waitJob(imageJob.id);
    const imagePreparation = (await api('/api/state')).jobs.find(
      (j) => j.kind === 'prepare' && j.mediaId === imageResult.result
    );
    if (imagePreparation) assert.equal((await waitJob(imagePreparation.id)).status, 'done');
    state = await api('/api/state');
    const image = state.project.media.find((m) => m.kind === 'image')!;
    state = await api('/api/operation', {
      type: 'addClip',
      mediaId: image.id,
      trackId: track.id,
      start: 1,
      duration: 1,
    });
    await api('/api/operation', {
      type: 'updateClip',
      clipId: state.project.selectedId!,
      patch: { transition: 'dissolve', transitionDuration: 0.5 },
    });
    const saved = await api('/api/project/save');
    await api('/api/project/new', {});
    const reopened = await api('/api/project/open', saved);
    assert.equal(reopened.project.clips.length, 4);
    const job = await api<Job>('/api/export', {
      resolution: '480',
      fps: '24',
      quality: 'balanced',
      name: 'verification',
    });
    const complete = await waitJob(job.id);
    assert.equal(complete.status, 'done', complete.error);
    const output = path.join(directory, 'data', 'exports', complete.result!);
    const { stdout } = await exec(
      process.env.FFPROBE_PATH ?? 'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', output],
      { windowsHide: true }
    );
    const info = JSON.parse(stdout),
      video = info.streams.find((s: any) => s.codec_type === 'video'),
      audio = info.streams.find((s: any) => s.codec_type === 'audio');
    assert.equal(video.width, 852);
    assert.equal(video.height, 480);
    assert.equal(video.r_frame_rate, '24/1');
    assert.equal(video.codec_name, 'h264');
    assert.equal(audio.codec_name, 'aac');
    assert(Math.abs(Number(info.format.duration) - 2) < 0.15);
    const download = await fetch(`${base}/exports/${complete.result}`);
    assert.equal(download.status, 200);
    assert((await download.arrayBuffer()).byteLength > 1000);
    const overwrite = await api<Job>('/api/export', {
      resolution: '480',
      fps: '24',
      quality: 'balanced',
      name: 'verification',
    });
    assert.equal((await waitJob(overwrite.id)).status, 'failed');
  }
);

test(
  'MCP exports all additional presets through the shared registry',
  { timeout: 60000 },
  async () => {
    for (const [preset, extension] of [
      ['hevc', 'mp4'],
      ['webm', 'webm'],
      ['mov', 'mov'],
      ['wav', 'wav'],
    ] as const) {
      const response = await client.callTool({
        name: 'start_export',
        arguments: {
          preset,
          resolution: '480',
          width: 320,
          height: 180,
          fps: '25',
          quality: 'balanced',
          name: 'mcp-' + preset,
        },
      });
      assert(!response.isError, JSON.stringify(response));
      const job = JSON.parse((response.content as any)[0].text);
      const complete = await waitJob(job.id);
      assert.equal(complete.status, 'done', complete.error);
      assert(complete.result!.endsWith('.' + extension));
      const download = await fetch(base + '/exports/' + complete.result);
      assert.equal(download.status, 200);
      assert(download.headers.get('content-disposition')?.includes('.' + extension));
      await download.arrayBuffer();
    }
  }
);

test('MP4 exports fade only at the selected beginning or end', { timeout: 60000 }, async () => {
  const original = (await api('/api/state')).project;
  const image = original.media.find((m) => m.kind === 'image')!;
  await api('/api/project/open', { ...original, clips: [], selectedId: null });
  let state = await api('/api/operation', {
    type: 'addClip',
    mediaId: image.id,
    trackId: original.tracks.find((t) => t.kind === 'video')!.id,
    start: 0,
    duration: 2,
  });
  const clipId = state.project.selectedId!;
  const redAt = async (file: string, time: number) => {
    const { stdout } = await exec(
      process.env.FFMPEG_PATH ?? 'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        String(time),
        '-i',
        file,
        '-frames:v',
        '1',
        '-vf',
        'crop=2:2:(iw-2)/2:(ih-2)/2',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        '-',
      ],
      { windowsHide: true, encoding: 'buffer' }
    );
    assert.equal(stdout.length, 12);
    return stdout[0];
  };
  for (const edge of ['beginning', 'end']) {
    state = await api('/api/operation', {
      type: 'updateClip',
      clipId,
      patch: {
        transition: edge === 'beginning' ? 'fade' : 'cut',
        transitionDuration: 0.8,
        transitionOut: edge === 'end' ? 'fade' : 'cut',
        transitionOutDuration: 0.6,
      },
    });
    const undone = await api('/api/undo', {});
    assert.notDeepEqual(undone.project.clips[0], state.project.clips[0]);
    await api('/api/redo', {});
    const saved = await api('/api/project/save');
    const reopened = await api('/api/project/open', saved);
    assert.equal(reopened.project.clips[0].transitionOut, edge === 'end' ? 'fade' : 'cut');
    assert.equal(reopened.project.clips[0].transitionOutDuration, 0.6);
    const job = await api<Job>('/api/export', {
      resolution: '480',
      fps: '24',
      quality: 'high',
      name: `fade-${edge}`,
    });
    const complete = await waitJob(job.id);
    assert.equal(complete.status, 'done', complete.error);
    const output = path.join(directory, 'data', 'exports', complete.result!);
    const start = await redAt(output, 0.1);
    const middle = await redAt(output, 1);
    const end = await redAt(output, 1.9);
    assert(middle > 170, `Middle stays visible: ${middle}`);
    assert(
      edge === 'beginning' ? start < 70 && end > 170 : start > 170 && end < 70,
      `${edge} fade: start=${start}, end=${end}`
    );
  }
});

test(
  'image exports retain portrait proportions and reveal lower tracks outside the image',
  { timeout: 60000 },
  async () => {
    const original = (await api('/api/state')).project;
    try {
      await api('/api/project/open', { ...original, clips: [], selectedId: null });
      const form = new FormData();
      for (const asset of [
        { name: 'image-background.png', width: 320, height: 180, background: '#0000ff' },
        { name: 'image-portrait.png', width: 120, height: 240, background: '#ff8000' },
      ]) {
        const bytes = await sharp({
          create: {
            width: asset.width,
            height: asset.height,
            channels: 3,
            background: asset.background,
          },
        })
          .png()
          .toBuffer();
        form.append('files', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), asset.name);
      }
      const response = await fetch(`${base}/api/media/import`, { method: 'POST', body: form });
      assert.equal(response.status, 202);
      for (const job of (await response.json()) as Job[]) {
        const complete = await waitJob(job.id);
        assert.equal(complete.status, 'done', complete.error);
      }
      for (let i = 0; i < 600; i++) {
        const current = await api('/api/state');
        if (!current.jobs.some((j) => j.status === 'queued' || j.status === 'running')) break;
        if (i === 599) throw Error('Image preparation timed out');
        await sleep(50);
      }
      const imported = (await api('/api/state')).project;
      let state = await api('/api/operation', { type: 'addTrack', kind: 'video' });
      const videoTracks = state.project.tracks.filter((t) => t.kind === 'video');
      for (const [name, track] of [
        ['image-background.png', videoTracks.at(-1)!],
        ['image-portrait.png', videoTracks[0]],
      ] as const) {
        state = await api('/api/operation', {
          type: 'addClip',
          mediaId: imported.media.find((m) => m.name === name)!.id,
          trackId: track.id,
          start: 0,
          duration: 0.5,
        });
      }
      const job = await api<Job>('/api/export', {
        resolution: '480',
        fps: '24',
        quality: 'high',
        name: 'image-proportions',
      });
      const complete = await waitJob(job.id);
      assert.equal(complete.status, 'done', complete.error);
      const { stdout } = await exec(
        process.env.FFMPEG_PATH ?? 'ffmpeg',
        [
          '-v',
          'error',
          '-ss',
          '0.2',
          '-i',
          path.join(directory, 'data', 'exports', complete.result!),
          '-frames:v',
          '1',
          '-f',
          'image2pipe',
          '-c:v',
          'png',
          '-',
        ],
        { windowsHide: true, encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 }
      );
      const { data, info } = await sharp(stdout)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixel = (x: number, y: number) => {
        const offset = (y * info.width + x) * info.channels;
        return Array.from(data.subarray(offset, offset + 3));
      };
      const side = pixel(40, 240),
        center = pixel(Math.floor(info.width / 2), 240);
      assert(side[2] > 180 && side[0] < 50, `Lower image remains visible: ${side}`);
      assert(center[0] > 180 && center[2] < 50, `Portrait stays centered: ${center}`);
      let left = info.width,
        right = 0;
      for (let x = 0; x < info.width; x++) {
        const [red, , blue] = pixel(x, 240);
        if (red > 180 && blue < 50) {
          left = Math.min(left, x);
          right = x;
        }
      }
      assert(
        Math.abs((right - left + 1) / info.height - 0.5) < 0.02,
        'Portrait retains its 1:2 aspect ratio'
      );
    } finally {
      for (let i = 0; i < 600; i++) {
        const current = await api('/api/state');
        if (!current.jobs.some((j) => j.status === 'queued' || j.status === 'running')) break;
        await sleep(50);
      }
      await api('/api/project/open', original);
    }
  }
);

test('MCP rejects missing credentials, cross-site writes and paths outside approved roots', async () => {
  const unauthorized = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthorized.status, 401);
  const crossSite = await fetch(`${base}/api/operation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
    body: JSON.stringify({ type: 'rename', name: 'Intrusion' }),
  });
  assert.equal(crossSite.status, 403);
  const unsafe = await client.callTool({
    name: 'import_media',
    arguments: { path: path.resolve('Specifications.md') },
  });
  assert.equal(unsafe.isError, true);
  assert.match((unsafe.content as any)[0].text, /outside/);
});

test('queued export cancellation returns a terminal job without producing a file', async () => {
  const long = await api<Job>('/api/export', {
    resolution: '1080',
    fps: '60',
    quality: 'high',
    name: 'to-cancel',
  });
  await api(`/api/jobs/${long.id}/cancel`, {});
  const cancelled = await waitJob(long.id);
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(fs.stat(path.join(directory, 'data', 'exports', 'to-cancel.mp4')));
});

test('recording requires authentication, validates MCP arguments and is disabled by default on the server', async () => {
  const response = await fetch(base + '/api/recording/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 401);
  const tools = await client.listTools();
  for (const name of ['start_recording', 'get_recording_status', 'stop_recording']) {
    assert.ok(tools.tools.some((tool) => tool.name === name));
  }
  const status = await client.callTool({ name: 'get_recording_status', arguments: {} });
  assert.equal(status.isError, undefined);
  assert.ok((await api('/api/state')).recording?.unavailable);
  for (const args of [{ seconds: -1 }, {}, { source: 'microphone' }, { source: 'system' }]) {
    const result = await client.callTool({ name: 'start_recording', arguments: args });
    assert.ok(result.isError);
  }
});

test('authenticated audio CLI extracts a selection from video as a new MP3', async () => {
  for (const action of ['edit', 'preview']) {
    const r = await fetch(base + '/api/audio/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 401);
  }
  const imported = await client.callTool({
    name: 'import_media',
    arguments: { path: path.join(directory, 'source.mp4') },
  });
  const job = await waitJob(JSON.parse((imported.content as { text: string }[])[0].text).id);
  assert.equal(job.status, 'done', job.error);
  const file = path.join(directory, 'extract.mp3');
  const cli = () =>
    exec(
      process.execPath,
      [
        'scripts/audio.mjs',
        '--id',
        job.result!,
        '--start',
        '0.2',
        '--end',
        '1.7',
        '--fade-out',
        '0.2',
        '--gain-db=-4',
        '--speed',
        '1.5',
        '--output',
        file,
      ],
      {
        env: {
          ...process.env,
          VIDEO_EDITOR_MCP_URL: base + '/mcp',
          VIDEO_EDITOR_MCP_TOKEN: 'integration-test-token',
        },
      }
    );
  const edited = JSON.parse((await cli()).stdout);
  const state = await api('/api/state');
  assert.equal(state.project.media.find((m) => m.id === job.result)?.kind, 'video');
  const audio = state.project.media.find((m) => m.id === edited.mediaId)!;
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.codec, 'mp3');
  assert.ok(Math.abs(audio.duration - 1) < 0.08);
  assert.deepEqual(await fs.readFile(file), await fs.readFile(edited.file));
  await assert.rejects(cli(), /EEXIST/);
});
