import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import type { EditorState, Job } from '../../shared/model.js';

test(
  'imports a streamed MP4 above 2 GiB and serves it for playback',
  { timeout: 180000 },
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-large-import-'));
    const previousDataDir = process.env.VIDEO_EDITOR_DATA_DIR;
    const previousNoDemo = process.env.VIDEO_EDITOR_NO_DEMO;
    let backend:
      Awaited<ReturnType<typeof import('../../server/app.js').startEditorServer>> | undefined;
    try {
      process.env.VIDEO_EDITOR_DATA_DIR = path.join(directory, 'data');
      process.env.VIDEO_EDITOR_NO_DEMO = '1';
      const source = path.join(directory, 'source.mp4');
      await promisify(execFile)(
        process.env.FFMPEG_PATH ?? 'ffmpeg',
        [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:s=320x180:d=0.5:r=24',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          source,
        ],
        { windowsHide: true }
      );
      const video = await fs.readFile(source);
      // A valid MP4 free atom pads a small playable video without allocating a huge source buffer.
      const atomSize = 2 * 1024 * 1024 * 1024 + 1024;
      const atom = Buffer.alloc(8);
      atom.writeUInt32BE(atomSize);
      atom.write('free', 4, 'ascii');
      const boundary = 'opencutstudio-large-import-test';
      const chunk = Buffer.alloc(1024 * 1024);
      async function* multipart() {
        yield Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="large.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
        );
        yield video;
        yield atom;
        for (let remaining = atomSize - atom.length; remaining > 0;) {
          const length = Math.min(remaining, chunk.length);
          yield chunk.subarray(0, length);
          remaining -= length;
        }
        yield Buffer.from(`\r\n--${boundary}--\r\n`);
      }
      const { startEditorServer } = await import('../../server/app.js');
      backend = await startEditorServer({ port: 0 });
      const response = await fetch(`${backend.url}/api/media/import`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: Readable.toWeb(Readable.from(multipart())) as ReadableStream<Uint8Array>,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      assert.equal(response.status, 202, await response.clone().text());
      const jobs: Job[] = await response.json();
      assert.equal(jobs.length, 1);
      let state: EditorState | undefined;
      for (let attempt = 0; attempt < 600; attempt++) {
        state = await (await fetch(`${backend.url}/api/state`)).json();
        const job = state!.jobs.find((job) => job.id === jobs[0].id)!;
        if (['done', 'failed', 'cancelled'].includes(job.status)) {
          assert.equal(job.status, 'done', job.error);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(state!.jobs.find((job) => job.id === jobs[0].id)!.status, 'done');
      const registered = state!.project.media.find((m) => m.name === 'large.mp4')!;
      assert(registered, 'Registration completes before optional preparation');
      for (let attempt = 0; attempt < 600; attempt++) {
        state = await (await fetch(`${backend.url}/api/state`)).json();
        if (state!.project.media.find((m) => m.id === registered.id)?.preparation === 'ready')
          break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const media = state!.project.media.find((media) => media.name === 'large.mp4')!;
      assert(media, 'The imported file is in the library');
      assert.equal(media.size, video.length + atomSize);
      assert.equal(media.kind, 'video');
      assert(Math.abs(media.duration - 0.5) < 0.1);
      assert(media.thumbnail, 'A thumbnail is generated');
      const thumbnail = await fetch(`${backend.url}/media/${media.thumbnail}`);
      assert.equal(thumbnail.status, 200);
      assert((await thumbnail.arrayBuffer()).byteLength > 0);
      const playback = await fetch(`${backend.url}/media/${media.file}`, {
        headers: { Range: 'bytes=-16' },
      });
      assert.equal(playback.status, 206);
      assert.equal(
        playback.headers.get('content-range'),
        `bytes ${media.size - 16}-${media.size - 1}/${media.size}`
      );
      assert.deepEqual(Buffer.from(await playback.arrayBuffer()), Buffer.alloc(16));
      assert.deepEqual(await fs.readdir(path.join(directory, 'data', 'temp')), []);
    } finally {
      await backend?.close();
      if (previousDataDir === undefined) delete process.env.VIDEO_EDITOR_DATA_DIR;
      else process.env.VIDEO_EDITOR_DATA_DIR = previousDataDir;
      if (previousNoDemo === undefined) delete process.env.VIDEO_EDITOR_NO_DEMO;
      else process.env.VIDEO_EDITOR_NO_DEMO = previousNoDemo;
      if (
        path.dirname(directory) === os.tmpdir() &&
        path.basename(directory).startsWith('opencutstudio-large-import-')
      )
        await fs.rm(directory, { recursive: true, force: true });
    }
  }
);
