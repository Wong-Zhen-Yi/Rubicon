import path from 'node:path';
import {
  clipSourceDuration,
  clipSourceTime,
  clipSpeed,
  isTrackVisualVisible,
  type Project,
} from '../shared/model.js';
import { ffmpeg, run } from './process.js';
import { mediaDir } from './store.js';

export type SilenceSpan = { start: number; end: number; duration: number };

/** Detect silent intervals in a clip (or the first audible clip) using FFmpeg silencedetect. */
export async function detectClipSilence(
  project: Project,
  clipId: string,
  options: { noiseDb?: number; minDuration?: number } = {},
  signal?: AbortSignal
): Promise<SilenceSpan[]> {
  const clip = project.clips.find((c) => c.id === clipId);
  if (!clip) throw Error('Clip not found.');
  const media = project.media.find((m) => m.id === clip.mediaId);
  if (!media || !media.hasAudio) throw Error('This clip has no audio stream.');
  const noiseDb = options.noiseDb ?? -35;
  const minDuration = options.minDuration ?? 0.4;
  const speed = clipSpeed(clip);
  const srcDuration = clipSourceDuration(clip);
  let stderr = '';
  await run(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-ss',
      String(clip.in),
      '-t',
      String(srcDuration),
      '-i',
      path.join(mediaDir, media.file),
      '-vn',
      '-af',
      `silencedetect=noise=${noiseDb}dB:d=${minDuration * speed}`,
      '-f',
      'null',
      '-',
    ],
    signal,
    undefined,
    {
      stderr: (chunk) => {
        stderr += chunk;
      },
    }
  );
  const spans: SilenceSpan[] = [];
  let currentStart: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = /silence_start:\s*([0-9.]+)/.exec(line);
    if (startMatch) currentStart = Number(startMatch[1]);
    const endMatch = /silence_end:\s*([0-9.]+)/.exec(line);
    if (endMatch && currentStart !== null) {
      const end = Number(endMatch[1]);
      const tlStart = clip.start + currentStart / speed;
      const tlEnd = Math.min(clip.start + clip.duration, clip.start + end / speed);
      if (tlEnd > tlStart + 0.05) {
        spans.push({
          start: Number(tlStart.toFixed(3)),
          end: Number(tlEnd.toFixed(3)),
          duration: Number((tlEnd - tlStart).toFixed(3)),
        });
      }
      currentStart = null;
    }
  }
  if (currentStart !== null) {
    const tlStart = clip.start + currentStart / speed;
    const tlEnd = clip.start + clip.duration;
    if (tlEnd > tlStart + minDuration) {
      spans.push({
        start: Number(tlStart.toFixed(3)),
        end: Number(tlEnd.toFixed(3)),
        duration: Number((tlEnd - tlStart).toFixed(3)),
      });
    }
  }
  return spans;
}

/** Detect scene-cut timestamps within a video clip using FFmpeg scdet. */
export async function detectClipScenes(
  project: Project,
  clipId: string,
  threshold = 12,
  signal?: AbortSignal
): Promise<number[]> {
  const clip = project.clips.find((c) => c.id === clipId);
  if (!clip || clip.kind !== 'video') throw Error('Choose a video clip for scene detection.');
  const media = project.media.find((m) => m.id === clip.mediaId);
  if (!media) throw Error('Media not found.');
  const speed = clipSpeed(clip);
  const srcDuration = clipSourceDuration(clip);
  let stderr = '';
  await run(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-ss',
      String(clip.in),
      '-t',
      String(srcDuration),
      '-i',
      path.join(mediaDir, media.file),
      '-an',
      '-vf',
      `scdet=threshold=${threshold}`,
      '-f',
      'null',
      '-',
    ],
    signal,
    undefined,
    {
      stderr: (chunk) => {
        stderr += chunk;
      },
    }
  );
  const cuts: number[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const match = /lavfi\.scd\.time:\s*([0-9.]+)/.exec(line);
    if (match) {
      const localSrc = Number(match[1]);
      if (localSrc > 0.25 && localSrc < srcDuration - 0.25) {
        const tlTime = Number((clip.start + localSrc / speed).toFixed(3));
        if (!cuts.length || tlTime - cuts[cuts.length - 1] > 0.25) cuts.push(tlTime);
      }
    }
  }
  return cuts;
}

/** Extract a JPEG preview frame of the topmost visible media clip at `time` (base64). */
export async function extractFrameAt(
  project: Project,
  time: number,
  maxWidth = 640,
  signal?: AbortSignal
): Promise<{ mimeType: 'image/jpeg'; base64: string; time: number; clipId?: string }> {
  const active = project.clips
    .filter(
      (c) =>
        (c.kind === 'video' || c.kind === 'image') &&
        isTrackVisualVisible(project, c.trackId) &&
        time >= c.start &&
        time < c.start + c.duration
    )
    .sort(
      (a, b) =>
        project.tracks.findIndex((t) => t.id === a.trackId) -
          project.tracks.findIndex((t) => t.id === b.trackId) || b.start - a.start
    );
  const top = active[0];
  const chunks: Buffer[] = [];
  if (!top) {
    await run(
      ffmpeg,
      [
        '-hide_banner',
        '-f',
        'lavfi',
        '-i',
        `color=c=black:s=${maxWidth}x${Math.round((maxWidth * project.settings.height) / project.settings.width)}:d=0.1`,
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      signal,
      undefined,
      { binary: (b) => chunks.push(b) }
    );
    return { mimeType: 'image/jpeg', base64: Buffer.concat(chunks).toString('base64'), time };
  }
  const media = project.media.find((m) => m.id === top.mediaId);
  if (!media) throw Error('Source media not found.');
  const sourceTime = top.kind === 'image' ? 0 : clipSourceTime(top, time);
  await run(
    ffmpeg,
    [
      '-hide_banner',
      ...(top.kind === 'video' ? ['-ss', String(sourceTime)] : []),
      '-i',
      path.join(mediaDir, media.file),
      '-frames:v',
      '1',
      '-vf',
      `scale='min(${maxWidth},iw)':-2`,
      '-q:v',
      '4',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ],
    signal,
    undefined,
    { binary: (b) => chunks.push(b) }
  );
  return {
    mimeType: 'image/jpeg',
    base64: Buffer.concat(chunks).toString('base64'),
    time,
    clipId: top.id,
  };
}
