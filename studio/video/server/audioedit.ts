import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { audioEditSchema, audioRegion, audioPreviewSeconds } from '../shared/audioedit.js';
import { audioFilters } from '../shared/audio.js';
import { ffmpeg, importFile, run, type JobQueue } from './process.js';
import { mediaDir, tempDir, type EditorStore } from './store.js';

function plan(store: EditorStore, input: unknown) {
  if (!store.ffmpegAvailable) throw Error('Install FFmpeg and ffprobe to edit audio.');
  const edit = audioEditSchema.parse(input);
  const media = store.project.media.find((m) => m.id === edit.mediaId && m.hasAudio);
  if (!media) throw Error('Choose audio or a video with sound in the active project.');
  const directory = fs.realpathSync(mediaDir);
  const file = fs.realpathSync(path.join(directory, media.file));
  if (path.dirname(file) !== directory) throw Error('Choose a file in the project media folder.');
  const { sourceDuration, duration } = audioRegion(edit, media.duration);
  const filters = audioFilters(
    { ...edit, duration, volume: 10 ** (edit.gainDb / 20) },
    sourceDuration,
    edit.speed
  );
  const args = [
    '-v',
    'error',
    '-n',
    '-ss',
    String(edit.start),
    '-i',
    file,
    '-map',
    '0:a:0',
    '-vn',
    '-map_metadata',
    '-1',
    '-af',
    filters.join(','),
  ];
  const name = path.parse(media.name).name.slice(0, 170) + ' · Edited.' + edit.format;
  return { name, args, duration, format: edit.format };
}

export async function previewAudio(store: EditorStore, input: unknown, signal: AbortSignal) {
  const { args } = plan(store, input);
  const chunks: Buffer[] = [];
  await run(
    ffmpeg,
    [...args, '-t', String(audioPreviewSeconds), '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'],
    signal,
    undefined,
    { binary: (chunk) => chunks.push(chunk) }
  );
  const wav = Buffer.concat(chunks);
  if (wav.length < 100) throw Error('No audio in this range.');
  return wav;
}

export function editAudio(store: EditorStore, queue: JobQueue, input: unknown) {
  const { name, args, duration, format } = plan(store, input);
  const project = store.project.id;
  const output = path.join(tempDir, randomUUID() + '.' + format);
  const encoding =
    format === 'mp3'
      ? ['-c:a', 'libmp3lame', '-b:a', '192k']
      : format === 'flac'
        ? ['-c:a', 'flac']
        : ['-c:a', 'pcm_s16le', '-rf64', 'auto'];
  const job = queue.enqueue(
    'import',
    name,
    async (signal, progress) => {
      await run(ffmpeg, [...args, ...encoding, '-progress', 'pipe:1', output], signal, (chunk) => {
        const us = chunk.match(/out_time_us=(\d+)/)?.[1];
        if (us) progress(Math.min(95, Math.round((Number(us) / 1e6 / duration) * 95)));
      });
      signal.throwIfAborted();
      if (store.project.id !== project) throw Error('The project changed.');
      const media = await importFile(output, name, signal, undefined, undefined, {
        move: true,
        registerOnly: true,
      });
      store.addMedia(media, project);
      job.savedTo = path.join(mediaDir, media.file);
      queue.prepare(media.id);
      return media.id;
    },
    () => fs.rmSync(output, { force: true })
  );
  return job;
}
