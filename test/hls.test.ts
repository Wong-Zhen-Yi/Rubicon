import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { attachHlsMse } from '../web/hls.js';

// attachHlsMse runs against fake MediaSource, SourceBuffer, <video> and fetch objects. Each fake segment is
// 4 seconds long, and its single byte is its index, so the fake SourceBuffer knows where its media lands.

const SEG_S = 4;
const BASE = 'http://localhost/api/play/s/';

class FakeTimeRanges {
  ranges: [number, number][];
  constructor(ranges: [number, number][]) { this.ranges = ranges; }
  get length() { return this.ranges.length; }
  start(i: number) { return this.ranges[i][0]; }
  end(i: number) { return this.ranges[i][1]; }
}

class FakeSourceBuffer extends EventTarget {
  updating = false;
  ranges: [number, number][] = [];
  get buffered() { return new FakeTimeRanges(this.ranges); }
  private finish(change: () => void) {
    this.updating = true;
    setTimeout(() => {
      change();
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    }, 0);
  }
  appendBuffer(bytes: Uint8Array) {
    this.finish(() => {
      if (bytes[0] === 255) return; // init segment
      this.add(bytes[0] * SEG_S, bytes[0] * SEG_S + SEG_S);
    });
  }
  remove(start: number, end: number) {
    this.finish(() => {
      this.ranges = this.ranges
        .flatMap(([s, e]): [number, number][] => (e <= start || s >= end ? [[s, e]] : [[s, start], [end, e]]))
        .filter(([s, e]) => e - s > 0.001);
    });
  }
  private add(s: number, e: number) {
    const all = [...this.ranges, [s, e] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const r of all) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 0.001) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    this.ranges = merged;
  }
}

class FakeMediaSource extends EventTarget {
  static isTypeSupported() { return true; }
  readyState = 'closed';
  sb = new FakeSourceBuffer();
  ended = false;
  addSourceBuffer() { return this.sb; }
  endOfStream() { this.ended = true; this.readyState = 'ended'; }
}

class FakeVideo extends EventTarget {
  currentTime = 0;
  paused = true;
  ended = false;
  set src(_url: string) {
    const ms = lastMediaSource!;
    setTimeout(() => {
      ms.readyState = 'open';
      ms.dispatchEvent(new Event('sourceopen'));
    }, 0);
  }
}

let lastMediaSource: FakeMediaSource | null = null;

/** A server whose playlist the test rewrites, recording every segment index the player fetches. */
function fakeServer() {
  const server = { mediaSequence: 0, last: 0, ended: false, fetched: [] as number[] };
  const playlist = () => {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${SEG_S}`,
      `#EXT-X-MEDIA-SEQUENCE:${server.mediaSequence}`, '#EXT-X-MAP:URI="init.mp4"'];
    for (let i = server.mediaSequence; i <= server.last; i++) lines.push(`#EXTINF:${SEG_S}.000000,`, `seg${i}.m4s`);
    if (server.ended) lines.push('#EXT-X-ENDLIST');
    return lines.join('\n');
  };
  const fetch = async (url: string) => {
    const name = new URL(url).pathname.split('/').pop()!;
    if (name === 'index.m3u8') return new Response(playlist());
    if (name === 'init.mp4') return new Response(new Uint8Array([255]));
    const m = /^seg(\d+)\.m4s$/.exec(name);
    if (!m) return new Response('{}', { status: 404 });
    const idx = Number(m[1]);
    if (idx < server.mediaSequence || idx > server.last) return new Response('{"error":"gone"}', { status: 404 });
    server.fetched.push(idx);
    return new Response(new Uint8Array([idx]));
  };
  return { server, fetch };
}

const saved = {
  fetch: globalThis.fetch,
  MediaSource: (globalThis as any).MediaSource,
  createObjectURL: URL.createObjectURL,
};
const controllers: { destroy(): void }[] = [];

function setup() {
  const { server, fetch } = fakeServer();
  globalThis.fetch = fetch as typeof globalThis.fetch;
  (globalThis as any).MediaSource = class extends FakeMediaSource {
    constructor() { super(); lastMediaSource = this; }
  };
  URL.createObjectURL = () => 'blob:fake';
  const video = new FakeVideo();
  const errors: unknown[] = [];
  const hls = attachHlsMse(video as any, BASE + 'index.m3u8', {
    fallbackMime: 'video/mp4; codecs="avc1.640028, mp4a.40.2"',
    onError: (info: unknown) => errors.push(info),
  });
  controllers.push(hls);
  return { server, video, hls, errors, ms: () => lastMediaSource! };
}

afterEach(() => {
  for (const c of controllers.splice(0)) c.destroy();
  globalThis.fetch = saved.fetch;
  (globalThis as any).MediaSource = saved.MediaSource;
  URL.createObjectURL = saved.createObjectURL;
  lastMediaSource = null;
});

async function until(predicate: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for ' + what);
}

test('MSE playback follows the media sequence when the server prunes watched segments', async () => {
  const { server, errors, ms } = setup();
  server.last = 3;
  await until(() => server.fetched.length === 4, 'the first four segments');

  // The server deleted segments 0-1 and moved the playlist window forward while ffmpeg wrote 4-7.
  server.mediaSequence = 2;
  server.last = 7;
  server.ended = true;
  await until(() => ms().ended, 'the end of the stream');

  assert.deepEqual(server.fetched, [0, 1, 2, 3, 4, 5, 6, 7], 'every segment loads once, in order');
  assert.deepEqual(ms().sb.ranges, [[0, 32]]);
  assert.deepEqual(errors, []);
});

test('MSE playback jumps the hole left when the server pruned segments it had not loaded yet', async () => {
  const { server, video, errors, ms } = setup();
  server.last = 1;
  await until(() => server.fetched.length === 2, 'the first two segments');

  // Segments 2-4 were pruned before this player fetched them.
  server.mediaSequence = 5;
  server.last = 6;
  server.ended = true;
  await until(() => ms().ended, 'the end of the stream');
  assert.deepEqual(server.fetched, [0, 1, 5, 6]);
  assert.deepEqual(ms().sb.ranges, [[0, 8], [20, 28]]);

  // Playback reaches the end of the first range and stalls in front of a 12-second hole.
  video.currentTime = 8;
  video.dispatchEvent(new Event('waiting'));
  assert.ok(video.currentTime > 20 && video.currentTime < 21, `jumped to ${video.currentTime}`);
  assert.deepEqual(errors, []);
});

test('seekTo moves to segments ffmpeg already wrote instead of needing a new conversion', async () => {
  const { server, video, hls, errors } = setup();
  server.last = 40;
  // 60 seconds of buffer ahead: the player stops after 15 segments and waits for playback to catch up.
  await until(() => server.fetched.length === 15, 'the buffer to fill');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.fetched.length, 15);

  assert.equal(hls.seekTo(30 * SEG_S + 1), true);
  assert.equal(video.currentTime, 30 * SEG_S + 1);
  await until(() => server.fetched.includes(30), 'segment 30');
  assert.equal(server.fetched[15], 30, 'the seek target loads next');

  assert.equal(hls.seekTo(100 * SEG_S), false, 'segments ffmpeg has not written need a restart');
  assert.deepEqual(errors, []);
});
