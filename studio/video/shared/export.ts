import { z } from 'zod';
import { ratioForDimensions, ratioResolution } from './aspect-ratio.js';

export const exportPresets = {
  mp4: {
    label: 'MP4 compatibility',
    extension: 'mp4',
    video: 'libx264',
    gpu: 'h264_nvenc',
    audio: 'aac',
    quality: true,
    pixelFormat: 'yuv420p',
  },
  hevc: {
    label: 'MP4 smaller files',
    extension: 'mp4',
    video: 'libx265',
    gpu: 'hevc_nvenc',
    audio: 'aac',
    quality: true,
    pixelFormat: 'yuv420p',
  },
  webm: {
    label: 'WebM',
    extension: 'webm',
    video: 'libvpx-vp9',
    gpu: '',
    audio: 'libopus',
    quality: true,
    pixelFormat: 'yuv420p',
  },
  mov: {
    label: 'MOV editing master',
    extension: 'mov',
    video: 'prores_ks',
    gpu: '',
    audio: 'pcm_s16le',
    quality: false,
    pixelFormat: 'yuv422p10le',
  },
  wav: {
    label: 'WAV audio only',
    extension: 'wav',
    video: '',
    gpu: '',
    audio: 'pcm_s16le',
    quality: false,
    pixelFormat: '',
  },
} as const;
export type ExportPreset = keyof typeof exportPresets;
export const exportDefaults = {
  resolution: 'project',
  fps: '60',
  quality: 'high',
} as const;
export const exportSchema = z.object({
  preset: z.enum(['mp4', 'hevc', 'webm', 'mov', 'wav']).optional(),
  resolution: z.enum(['1080', '720', '480', '2160', 'project']).default(exportDefaults.resolution),
  fps: z.enum(['24', '25', '30', '60']).default(exportDefaults.fps),
  quality: z.enum(['high', 'balanced', 'small']).default(exportDefaults.quality),
  bitratePreset: z.enum(['standard', 'teams', 'quality']).optional(),
  videoBitrate: z.number().int().min(100_000).max(200_000_000).optional(),
  width: z.number().int().min(2).max(7680).multipleOf(2).optional(),
  height: z.number().int().min(2).max(7680).multipleOf(2).optional(),
  name: z.string().min(1).max(80).optional(),
  overwriteConfirmed: z.boolean().optional(),
  startTime: z.number().finite().min(0).max(86400).optional(),
  endTime: z.number().finite().min(0).max(86400).optional(),
});
export type ExportOptions = z.infer<typeof exportSchema>;
export function exportDimensions(
  settings: { width: number; height: number },
  options: ExportOptions
) {
  if ((options.width === undefined) !== (options.height === undefined))
    throw Error('Supply both output width and height.');
  if (options.width !== undefined) return { width: options.width, height: options.height! };
  if (options.resolution === 'project')
    return {
      width: Math.max(2, Math.round(settings.width / 2) * 2),
      height: Math.max(2, Math.round(settings.height / 2) * 2),
    };
  // Older REST/MCP clients specified a height rather than an orientation-aware bound.
  if (!options.preset && ['1080', '720', '480'].includes(options.resolution)) {
    const height = Number(options.resolution);
    return {
      width: Math.max(2, Math.round((height * settings.width) / settings.height / 2) * 2),
      height,
    };
  }
  const short = Number(options.resolution),
    long = (short * 16) / 9;
  const boundW =
    settings.width === settings.height ? short : settings.width > settings.height ? long : short;
  const boundH =
    settings.width === settings.height ? short : settings.width > settings.height ? short : long;
  const scale = Math.min(boundW / settings.width, boundH / settings.height);
  return {
    width: Math.max(2, Math.round((settings.width * scale) / 2) * 2),
    height: Math.max(2, Math.round((settings.height * scale) / 2) * 2),
  };
}
export function presetArgs(options: ExportOptions, gpu: boolean, device: number): string[] {
  const preset = options.preset ?? 'mp4',
    p = exportPresets[preset];
  const q = { high: '18', balanced: '23', small: '28' }[options.quality];
  if (preset === 'wav') return ['-vn', '-c:a', p.audio];
  const video =
    gpu && p.gpu
      ? [
          '-c:v',
          p.gpu,
          '-gpu',
          String(device),
          '-preset',
          { high: 'p6', balanced: 'p5', small: 'p4' }[options.quality],
          '-rc',
          'vbr',
          '-cq',
          q,
          '-b:v',
          '0',
        ]
      : preset === 'mov'
        ? ['-c:v', p.video, '-profile:v', '2', '-threads', '2']
        : preset === 'webm'
          ? [
              '-c:v',
              p.video,
              '-crf',
              { high: '24', balanced: '32', small: '40' }[options.quality],
              '-b:v',
              '0',
              '-row-mt',
              '1',
              '-threads',
              '2',
            ]
          : ['-c:v', p.video, '-preset', 'veryfast', '-threads', '2', '-crf', q];
  return [
    ...video,
    '-pix_fmt',
    p.pixelFormat,
    '-c:a',
    p.audio,
    ...(p.audio === 'aac' || p.audio === 'libopus' ? ['-b:a', '192k'] : []),
    ...(p.extension === 'mp4' || p.extension === 'mov' ? ['-movflags', '+faststart'] : []),
  ];
}

export function exportSettings(canvas: { width: number; height: number }, options: ExportOptions) {
  const standard = Number(options.resolution);
  const ratio = ratioForDimensions(canvas.width, canvas.height);
  const { width, height } =
    options.preset ||
    options.width !== undefined ||
    options.height !== undefined ||
    options.resolution === 'project'
      ? exportDimensions(canvas, options)
      : ratio
        ? ratioResolution(ratio, standard)
        : {
            width: Math.max(2, Math.floor((standard * canvas.width) / canvas.height / 2) * 2),
            height: standard,
          };
  const fps = Number(options.fps);
  const preset = options.bitratePreset ?? (options.preset === 'mp4' ? 'quality' : 'standard');
  return {
    width,
    height,
    fps,
    gop: fps * 5,
    videoBitrate:
      options.videoBitrate ??
      (preset === 'quality'
        ? undefined
        : Math.round(
            ((preset === 'teams' ? 2_500_000 : 20_000_000) / 62_208_000) * width * height * fps
          )),
  };
}
