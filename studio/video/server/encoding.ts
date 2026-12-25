import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acceleration, encoderArgs } from './acceleration.js';
import {
  exportPresets,
  presetArgs,
  type ExportOptions,
  type exportSettings,
} from '../shared/export.js';

type Settings = ReturnType<typeof exportSettings>;
export const audioExportArgs = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];

export function videoExportArgs(options: ExportOptions, settings: Settings, gpu: boolean) {
  const args = encoderArgs(options.quality, gpu);
  if (settings.videoBitrate !== undefined) {
    // CRF/CQ would override or constrain the requested average bitrate.
    for (const flag of ['-crf', '-cq', '-b:v']) {
      const index = args.indexOf(flag);
      if (index >= 0) args.splice(index, 2);
    }
    args.push('-b:v', String(settings.videoBitrate));
  }
  return [...args, '-profile:v', 'main', '-g', String(settings.gop)];
}

export function exportEncodingArgs(
  options: ExportOptions,
  settings: Settings,
  gpu: boolean,
  gpuFrames = false
) {
  if ((options.preset ?? 'mp4') === 'mp4')
    return [
      ...videoExportArgs(options, settings, gpu),
      ...(gpuFrames ? [] : ['-pix_fmt', 'yuv420p']),
      ...audioExportArgs,
      '-movflags',
      '+faststart',
    ];
  const args = presetArgs(options, gpu, acceleration.device);
  // FFmpeg's thread limit does not constrain x265's separate Linux worker pool.
  if (process.platform === 'linux' && !gpu && options.preset === 'hevc')
    args.push('-x265-params', 'pools=2');
  const pixelFormat = args.indexOf('-pix_fmt');
  if (gpuFrames && pixelFormat !== -1) args.splice(pixelFormat, 2);
  return args;
}

type Runner = (binary: string, args: string[], signal?: AbortSignal) => Promise<string>;
const checked = new Set<string>();

// Exercise the requested dimensions, encoders and muxer before rendering the timeline.
export async function checkExportEncoding(
  run: Runner,
  binary: string,
  directory: string,
  options: ExportOptions,
  settings: Settings,
  gpu: boolean,
  signal: AbortSignal
) {
  if (signal.aborted) throw Error('Cancelled');
  const preset = options.preset ?? 'mp4';
  const { extension } = exportPresets[preset];
  const encodingArgs = exportEncodingArgs(options, settings, gpu);
  const key = JSON.stringify([
    binary,
    extension,
    settings.width,
    settings.height,
    settings.fps,
    encodingArgs,
  ]);
  if (checked.has(key)) return;
  const output = path.join(directory, `encode-probe-${randomUUID()}.${extension}`);
  const timeout = AbortSignal.timeout(10_000);
  const frames = preset === 'mp4' ? 30 : Math.ceil(settings.fps / 10);
  try {
    await run(
      binary,
      [
        '-y',
        '-v',
        'error',
        ...(preset === 'wav'
          ? []
          : [
              '-f',
              'lavfi',
              '-i',
              `testsrc2=s=${settings.width}x${settings.height}:r=${settings.fps}`,
            ]),
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo',
        ...(preset === 'wav' ? [] : ['-frames:v', String(frames)]),
        '-t',
        String(frames / settings.fps),
        ...encodingArgs,
        output,
      ],
      AbortSignal.any([signal, timeout])
    );
    if (signal.aborted) throw Error('Cancelled');
    checked.add(key);
  } catch (error) {
    if (timeout.aborted && !signal.aborted)
      throw Error(`${gpu ? 'NVENC' : 'Software encoder'} capability check timed out.`);
    throw error;
  } finally {
    await fs.rm(output, { force: true });
  }
}
