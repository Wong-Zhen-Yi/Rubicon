import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recordingSchema } from '../shared/recording.js';
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencut-recording-'));
process.env.VIDEO_EDITOR_DATA_DIR = directory;
delete process.env.VIDEO_EDITOR_ALLOW_RECORDING;
const { captureArgs, Recorder } = await import('../server/recording.js');
const { EditorStore } = await import('../server/store.js');
const { JobQueue } = await import('../server/process.js');
after(() => fs.rm(directory, { recursive: true, force: true }));

test('recording options never accept arbitrary FFmpeg inputs, paths or unbounded durations', () => {
  const defaults = recordingSchema.parse({});
  assert.deepEqual(defaults, { source: 'desktop', seconds: 3600, fps: 30, audio: false });
  for (const bad of [
    { source: 'camera' },
    { seconds: 0 },
    { seconds: 21601 },
    { seconds: 1.1 },
    { fps: 120 },
    { audio: 'mic' },
    { output: '/tmp/capture' },
  ])
    assert.equal(recordingSchema.safeParse(bad).success, false);
  const windows = captureArgs(defaults, 'test.mp4', undefined, 'win32');
  assert.ok(windows.includes('gdigrab') && windows.includes('desktop'));
  assert.ok(!windows.includes('dshow'));
  const options = recordingSchema.parse({ source: 'editor', seconds: 2, audio: true, fps: 60 });
  assert.throws(() => captureArgs(options, 'out.mp4', undefined, 'linux', ':5'), /desktop editor/);
  const linux = captureArgs(options, 'out.mp4', 1042, 'linux', ':5', 'monitor');
  assert.deepEqual(linux.slice(linux.indexOf('-window_id'), linux.indexOf('-c:a')), [
    '-window_id',
    '1042',
    '-i',
    ':5',
    '-f',
    'pulse',
    '-i',
    'monitor',
  ]);
  const win = captureArgs(options, 'out.mp4', 1042, 'win32', undefined, 'Stereo Mix');
  assert.ok(win.includes('hwnd=1042') && win.includes('audio=Stereo Mix'));
  assert.throws(() => captureArgs(options, 'out.mp4', 1042, 'win32', undefined, ''), /DirectShow/);
});

test('capture requires authorization and declining the desktop prompt leaves no files', async () => {
  const store = new EditorStore();
  store.ffmpegAvailable = true;
  const queue = new JobQueue(store);
  const server = new Recorder(store, queue);
  assert.ok(server.state.unavailable);
  await assert.rejects(server.start({}));
  const recorder = new Recorder(store, queue, { confirm: async () => false, windowId: () => 1 });
  if (!recorder.state.unavailable) {
    await assert.rejects(recorder.start({}), /declined/);
    assert.equal(recorder.active, false);
    assert.equal(recorder.state.status, 'failed');
  }
  await assert.rejects(recorder.stop(), /no active/);
  assert.deepEqual(await fs.readdir(path.join(directory, 'temp')), []);
  assert.equal(store.project.media.length, 0);
});

test('audio-only sources do not request a display and use trusted inputs', async () => {
  const { windowsMicrophone } = await import('../server/recording.js');
  const mic = recordingSchema.parse({ source: 'microphone' });
  const playback = recordingSchema.parse({ source: 'system' });
  const linux = captureArgs(mic, 'take.wav', undefined, 'linux', '', '');
  assert.ok(linux.includes('pulse') && linux.includes('default'));
  assert.ok(linux.includes('pcm_s16le') && !linux.includes('x11grab'));
  assert.ok(
    captureArgs(playback, 'test.wav', undefined, 'linux', '', '').includes('@DEFAULT_MONITOR@')
  );
  const device = windowsMicrophone(
    '[dshow] "Stereo Mix" (audio)\r\n[dshow] "USB Microphone (Headset)" (audio)'
  );
  assert.equal(device, 'USB Microphone (Headset)');
  assert.equal(windowsMicrophone('"Mic" (video)\n"Stereo Mix" (audio)'), undefined);
  const win = captureArgs(mic, 'take.wav', undefined, 'win32', '', device);
  assert.ok(win.includes('audio=' + device) && !win.includes('gdigrab'));
  assert.throws(() => captureArgs(mic, 'take.wav', undefined, 'win32', '', ''), /MICROPHONE_INPUT/);
  delete process.env.VIDEO_EDITOR_ALLOW_MICROPHONE;
  const store = new EditorStore();
  store.ffmpegAvailable = true;
  const queue = new JobQueue(store);
  const server = new Recorder(store, queue);
  await assert.rejects(server.start(mic));
  await assert.rejects(server.start(playback));
  if (process.platform === 'linux') {
    const recorder = new Recorder(store, queue, {
      windowId: () => {
        throw Error('No window');
      },
      confirm: async (options) => {
        assert.equal(options.source, 'microphone');
        return false;
      },
    });
    await assert.rejects(recorder.start(mic), /declined/);
  }
});
