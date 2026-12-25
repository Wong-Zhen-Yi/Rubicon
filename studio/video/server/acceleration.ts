import fs from 'node:fs';
import path from 'node:path';
import type { Acceleration, ProcessingStatus } from '../shared/model.js';

type Runner = (
  binary: string,
  args: string[],
  signal?: AbortSignal,
  progress?: (s: string) => void
) => Promise<string>;
export type ProcessingPlan = { decode: boolean; filters: boolean; encode: boolean };
export type ReportProcessing = (status: ProcessingStatus) => void;
export const acceleration: Acceleration = {
  mode: process.env.VIDEO_EDITOR_ACCELERATION === 'cpu' ? 'cpu' : 'auto',
  device: Math.max(0, Number(process.env.VIDEO_EDITOR_NVIDIA_DEVICE) || 0),
  name: 'NVIDIA GPU 0',
  decoding: false,
  filtering: false,
  encoding: false,
  thumbnails: false,
  reasons: {},
};
let initialized: Promise<void> | undefined;
// All uploads must use hwupload with this shared device. hwupload_cuda creates
// independent CUDA contexts, causing intermittent stale/black overlay frames.
export let deviceArgs = [
  '-init_hw_device',
  `cuda=editor:${acceleration.device}`,
  '-filter_hw_device',
  'editor',
];
export const decodeArgs = [
  '-hwaccel',
  'cuda',
  '-hwaccel_device',
  'editor',
  '-hwaccel_output_format',
  'cuda',
  // FFmpeg's automatic decoder threads can exhaust the NVDEC surface limit
  // when combined with the extra frames reserved for downstream filters.
  '-threads',
  '2',
  '-extra_hw_frames',
  '16',
];
export function encoderArgs(quality: 'high' | 'balanced' | 'small', gpu: boolean, proxy = false) {
  const q = quality === 'high' ? '18' : quality === 'small' ? '28' : '23';
  return gpu
    ? [
        '-c:v',
        'h264_nvenc',
        '-gpu',
        String(acceleration.device),
        '-preset',
        proxy ? 'p2' : quality === 'high' ? 'p6' : quality === 'small' ? 'p4' : 'p5',
        '-rc',
        'vbr',
        '-cq',
        q,
        '-b:v',
        '0',
      ]
    : ['-c:v', 'libx264', '-preset', proxy ? 'ultrafast' : 'veryfast', '-threads', '2', '-crf', q];
}
export function initializeAcceleration(run: Runner, binary: string, directory: string) {
  return (initialized ??= (async () => {
    if (acceleration.mode === 'cpu') {
      acceleration.reasons.encoding = 'CPU mode selected.';
      return;
    }
    const identification = new AbortController();
    const identificationTimer = setTimeout(() => identification.abort(), 2000);
    try {
      const name = await run(
        'nvidia-smi',
        ['--query-gpu=index,name', '--format=csv,noheader'],
        identification.signal
      );
      acceleration.devices = name
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const [id, ...parts] = line.split(',');
          return { id: Number(id.trim()), name: parts.join(',').trim() };
        })
        .filter((d) => Number.isInteger(d.id) && d.name);
      acceleration.name =
        acceleration.devices.find((d) => d.id === acceleration.device)?.name ??
        `NVIDIA GPU ${acceleration.device}`;
    } catch {
      /* FFmpeg remains the authority when nvidia-smi is unavailable. */
    } finally {
      clearTimeout(identificationTimer);
    }
    const check = async (
      stage: 'encoding' | 'filtering' | 'decoding' | 'thumbnails',
      args: string[]
    ) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        await run(binary, ['-hide_banner', '-v', 'error', ...args], controller.signal);
        acceleration[stage] = true;
      } catch (error) {
        acceleration.reasons[stage] = controller.signal.aborted
          ? 'Hardware check timed out.'
          : String(error).slice(-1200);
      } finally {
        clearTimeout(timer);
      }
    };
    await check('encoding', [
      '-f',
      'lavfi',
      '-i',
      'color=s=320x180:d=0.1',
      ...encoderArgs('balanced', true),
      '-f',
      'null',
      '-',
    ]);
    {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        await run(
          binary,
          [
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'color=s=320x180:d=0.1',
            '-c:v',
            'hevc_nvenc',
            '-gpu',
            String(acceleration.device),
            '-f',
            'null',
            '-',
          ],
          controller.signal
        );
        acceleration.hevcEncoding = true;
      } catch {
        acceleration.hevcEncoding = false;
      } finally {
        clearTimeout(timer);
      }
    }
    await check('filtering', [
      ...deviceArgs,
      '-filter_complex_threads',
      '2',
      '-f',
      'lavfi',
      '-i',
      'color=s=320x180:d=0.1',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=80x60:d=0.1',
      '-filter_complex',
      '[0:v]format=yuv420p,hwupload,scale_cuda=160:90,pad_cuda=320:180[base];[1:v]format=yuva420p,hwupload[layer];[base][layer]overlay_cuda=repeatlast=0,hwdownload,format=yuv420p[out]',
      '-map',
      '[out]',
      '-t',
      '0.1',
      '-f',
      'null',
      '-',
    ]);
    const sample = path.join(directory, `gpu-probe-${process.pid}.mp4`);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        await run(
          binary,
          [
            '-y',
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'color=s=320x180:d=0.1',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            sample,
          ],
          controller.signal
        );
      } finally {
        clearTimeout(timer);
      }
      await check('decoding', [
        ...deviceArgs,
        ...decodeArgs,
        '-i',
        sample,
        '-vf',
        'hwdownload,format=nv12',
        '-f',
        'null',
        '-',
      ]);
      await check('thumbnails', [
        ...deviceArgs,
        ...decodeArgs,
        '-i',
        sample,
        '-vf',
        'thumbnail_cuda,scale_cuda=160:90,hwdownload,format=nv12',
        '-frames:v',
        '1',
        '-f',
        'null',
        '-',
      ]);
    } catch (error) {
      acceleration.reasons.decoding = String(error).slice(-1200);
    } finally {
      fs.rmSync(sample, { force: true });
    }
  })());
}

export function hardwareFailure(error: unknown): 'decode' | 'filters' | 'encode' | undefined {
  const message = String(error);
  if (/GPU output stalled/i.test(message))
    return message.includes('(encode)')
      ? 'encode'
      : message.includes('(filters)')
        ? 'filters'
        : 'decode';
  if (
    /permission denied|no space left|invalid data found|no such file|error opening input|error opening output|could not find codec parameters/i.test(
      message
    )
  )
    return;
  // CUDA filter failures can abort the graph before NVENC starts. The encoder
  // name in a downstream EOF diagnostic must not disable healthy encoding.
  if (
    /\[(?:Parsed_)?(?:overlay|scale|pad|thumbnail)_cuda[^\]]*\][^\r\n]*(?:failed|error|unsupported|can't)/i.test(
      message
    )
  )
    return 'filters';
  // Filter negotiation errors can also mention an encoder that never started.
  if (
    /impossible to convert|error reinitializing filters/i.test(message) &&
    /cuda|hwupload|hwdownload/i.test(message)
  )
    return 'filters';
  if (
    /nvenc|encodepicture|openencodesession|no capable devices|cannot load.*nvEncode/i.test(message)
  )
    return 'encode';
  if (
    /cuvid|nvdec|hardware decoder|hwaccel initiali|failed setup for format cuda|codec.*not supported|device setup failed/i.test(
      message
    )
  )
    return 'decode';
  if (
    /cuda|cuCtx|cuMem|hwupload|hwdownload|hardware frames|unsupported input format|pixel formats.*supported|impossible to convert|scale_cuda|pad_cuda|overlay_cuda/i.test(
      message
    )
  )
    return 'filters';
}
export async function withAcceleration(
  work: (plan: ProcessingPlan) => Promise<void>,
  signal: AbortSignal | undefined,
  report: ReportProcessing | undefined,
  cleanup: () => void,
  requested: Partial<ProcessingPlan> = {}
) {
  const plan: ProcessingPlan = {
    decode: acceleration.decoding,
    filters: acceleration.filtering,
    encode: acceleration.encoding,
    ...requested,
  };
  const fallback: string[] = [];
  for (;;) {
    if (signal?.aborted) throw Error('Cancelled');
    report?.({
      decoding: plan.decode ? 'nvidia' : 'cpu',
      filtering: plan.filters ? 'nvidia' : 'cpu',
      encoding: plan.encode ? 'nvidia' : 'cpu',
      fallback: [...fallback],
    });
    try {
      await work({ ...plan });
      return;
    } catch (error) {
      if (signal?.aborted) throw error;
      const stage = hardwareFailure(error);
      if (!stage || !Object.values(plan).some(Boolean)) throw error;
      // Prefer removing the failing stage. A generic device error disables decode
      // first, then GPU filters, then the encoder, ensuring a bounded retry chain.
      const failed =
        stage === 'filters' &&
        plan.filters &&
        /scale_cuda|pad_cuda|overlay_cuda|thumbnail_cuda|unsupported input format|pixel formats.*supported/i.test(
          String(error)
        )
          ? 'filters'
          : stage === 'encode' && plan.encode
            ? 'encode'
            : stage === 'decode' && plan.decode
              ? 'decode'
              : plan.decode
                ? 'decode'
                : plan.filters
                  ? 'filters'
                  : 'encode';
      if (!plan[failed]) throw error;
      plan[failed] = false;
      const key =
        failed === 'decode' ? 'decoding' : failed === 'filters' ? 'filtering' : 'encoding';
      const reason = `${key}: ${String(error).slice(-1200)}`;
      fallback.push(reason);
      cleanup();
    }
  }
}

export async function configureAcceleration(
  mode: 'auto' | 'cpu',
  device: number,
  run: Runner,
  binary: string,
  directory: string
) {
  acceleration.mode = mode;
  acceleration.device = device;
  deviceArgs = ['-init_hw_device', `cuda=editor:${device}`, '-filter_hw_device', 'editor'];
  Object.assign(acceleration, {
    decoding: false,
    filtering: false,
    encoding: false,
    thumbnails: false,
    hevcEncoding: false,
    reasons: {},
  });
  initialized = undefined;
  await initializeAcceleration(run, binary, directory);
}

// Metadata narrows candidates; each eligible source is still checked by a bounded real decode.
export function decodeEligible(stream: {
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
}) {
  return (
    ['h264', 'hevc', 'mpeg2video', 'vp9', 'av1', 'vc1', 'mpeg4'].includes(
      stream.codec_name ?? ''
    ) &&
    ['yuv420p', 'yuvj420p', 'nv12', 'yuv420p10le', 'p010le'].includes(stream.pix_fmt ?? '') &&
    (stream.width ?? 0) <= 8192 &&
    (stream.height ?? 0) <= 8192
  );
}
