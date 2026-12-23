import type { Config, HwAccel } from './config.ts';

// The ways Rubicon can encode video. Playback says what it needs (EncoderNeeds) and gets the encoder to use; only
// this file knows one vendor from another.

export type OutputCodec = 'h264' | 'vp8';

/**
 * What an encoder can do as Rubicon drives it. Decoding and filtering happen on the processor (and, for
 * upscaling, in libplacebo) whichever encoder follows, so most of these only differ once an encoder filters on
 * its own hardware.
 */
export interface EncoderCapabilities {
  codecs: readonly OutputCodec[];
  /** Takes 10-bit video, converted to 8-bit on the way in. */
  tenBit: boolean;
  /** Maps HDR (PQ/HLG) to SDR BT.709 on the processor before encoding. */
  hdrTonemap: boolean;
  /** The largest picture it encodes, in pixels. */
  maxWidth: number;
  maxHeight: number;
  burnSubtitles: boolean;
  /** Takes frames upscaled by libplacebo. Whether this computer can run libplacebo is FFmpeg.upscaleWorks. */
  upscale: boolean;
}

/** What one conversion needs. Whatever is left out doesn't matter. */
export interface EncoderNeeds {
  codec: OutputCodec;
  /** Size of the converted picture. */
  width?: number | null;
  height?: number | null;
  tenBit?: boolean;
  hdrTonemap?: boolean;
  burnSubtitles?: boolean;
  upscale?: boolean;
}

export interface EncodeArgsOptions {
  /** True when encoding frames upscaled by libplacebo, enabling higher detail retention. */
  upscale?: boolean;
}

export interface EncoderAdapter {
  id: HwAccel;
  can: EncoderCapabilities;
  /** ffmpeg options that go before the input. */
  deviceArgs(cfg: Pick<Config, 'vaapiDevice'>): string[];
  /** Filters that bring 8-bit 4:2:0 frames to the encoder. */
  uploadFilters: string[];
  /** Options that choose and tune the encoder. `kbps` is the target bitrate. */
  encodeArgs(codec: OutputCodec, kbps: number, maxHeight: number, opts?: EncodeArgsOptions): string[];
  /** Options that make the keyframes forced at HLS segment boundaries real segment starts. */
  hlsKeyframeArgs: string[];
}

const FILTERED_ON_THE_PROCESSOR = { tenBit: true, hdrTonemap: true, burnSubtitles: true, upscale: true };

/** A graphics card's H.264 encoder. H.264 hardware stops at about 4096 pixels across. */
function hardware(
  id: HwAccel,
  encoder: string[],
  opts: {
    maxHeight?: number;
    deviceArgs?: EncoderAdapter['deviceArgs'];
    uploadFilters?: string[];
    hlsKeyframeArgs?: string[];
    upscaleArgs?: string[];
  } = {},
): EncoderAdapter {
  return {
    id,
    can: { ...FILTERED_ON_THE_PROCESSOR, codecs: ['h264'], maxWidth: 4096, maxHeight: opts.maxHeight ?? 4096 },
    deviceArgs: opts.deviceArgs ?? (() => []),
    uploadFilters: opts.uploadFilters ?? [],
    encodeArgs: (_codec, kbps, _maxHeight, encodeOpts) => [
      '-c:v', ...encoder, '-profile:v', 'high',
      ...(encodeOpts?.upscale && opts.upscaleArgs ? opts.upscaleArgs : []),
      '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`, '-bufsize', `${kbps * 2}k`,
    ],
    hlsKeyframeArgs: opts.hlsKeyframeArgs ?? [],
  };
}

/** The processor, which needs no probe and can always be fallen back to. */
export const SOFTWARE: EncoderAdapter = {
  id: 'none',
  can: { ...FILTERED_ON_THE_PROCESSOR, codecs: ['h264', 'vp8'], maxWidth: 16384, maxHeight: 16384 },
  deviceArgs: () => [],
  uploadFilters: [],
  encodeArgs: (codec, kbps, maxHeight, encodeOpts) => codec === 'vp8'
    ? ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '5', '-b:v', `${kbps}k`]
    : [
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high',
        '-level:v', maxHeight > 1080 ? '5.1' : '4.2', '-crf', encodeOpts?.upscale ? '20' : '22',
        '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
      ],
  hlsKeyframeArgs: ['-sc_threshold', '0'],
};

const ADAPTERS: Record<HwAccel, EncoderAdapter> = {
  none: SOFTWARE,
  nvenc: hardware('nvenc', ['h264_nvenc', '-preset', 'p4'], {
    hlsKeyframeArgs: ['-forced-idr', '1'],
    upscaleArgs: ['-spatial-aq', '1', '-aq-strength', '8'],
  }),
  qsv: hardware('qsv', ['h264_qsv', '-preset', 'veryfast']),
  vaapi: hardware('vaapi', ['h264_vaapi'], {
    deviceArgs: (cfg) => ['-vaapi_device', cfg.vaapiDevice],
    uploadFilters: ['format=nv12', 'hwupload'],
  }),
  amf: hardware('amf', ['h264_amf', '-quality', 'speed'], { maxHeight: 2304 }),
  videotoolbox: hardware('videotoolbox', ['h264_videotoolbox', '-realtime', '1'], {
    maxHeight: 2304,
    upscaleArgs: ['-spatial_aq', '1'],
  }),
};

export function encoderFor(id: HwAccel): EncoderAdapter {
  return ADAPTERS[id];
}

/** Graphics encoders, in the order they are tried when the chosen one can't be used. */
const AUTO: readonly HwAccel[] = ['nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox'];
const AUTO_DARWIN: readonly HwAccel[] = ['videotoolbox', 'nvenc', 'qsv', 'vaapi', 'amf'];

/** The encoders to try for a setting: the chosen one, then any other. Choosing the processor means only that. */
export function encoderOrder(chosen: HwAccel, platform: NodeJS.Platform = process.platform): HwAccel[] {
  if (chosen === 'none') return ['none'];
  const auto = platform === 'darwin' ? AUTO_DARWIN : AUTO;
  return [chosen, ...auto.filter((id) => id !== chosen)];
}

/** Whether an encoder with these capabilities can do a conversion. */
export function meets(can: EncoderCapabilities, needs: EncoderNeeds): boolean {
  return can.codecs.includes(needs.codec)
    && (needs.width ?? 0) <= can.maxWidth
    && (needs.height ?? 0) <= can.maxHeight
    && (!needs.tenBit || can.tenBit)
    && (!needs.hdrTonemap || can.hdrTonemap)
    && (!needs.burnSubtitles || can.burnSubtitles)
    && (!needs.upscale || can.upscale);
}

/** Picks encoders, testing each graphics encoder once and remembering whether it runs on this computer. */
export class EncoderRegistry {
  private probe: (adapter: EncoderAdapter) => Promise<boolean>;
  private probes = new Map<HwAccel, Promise<boolean>>();

  constructor(probe: (adapter: EncoderAdapter) => Promise<boolean>) {
    this.probe = probe;
  }

  /** Forget the results, after a change that could alter them. */
  reset() {
    this.probes.clear();
  }

  available(adapter: EncoderAdapter): Promise<boolean> {
    if (adapter === SOFTWARE) return Promise.resolve(true);
    let result = this.probes.get(adapter.id);
    if (!result) {
      result = this.probe(adapter).catch(() => false);
      this.probes.set(adapter.id, result);
    }
    return result;
  }

  /** The first of `preferred` that can do the job and runs here, or the processor. */
  async pick(needs: EncoderNeeds, preferred: readonly HwAccel[]): Promise<EncoderAdapter> {
    for (const adapter of preferred.map(encoderFor)) {
      if (meets(adapter.can, needs) && await this.available(adapter)) return adapter;
    }
    return SOFTWARE;
  }
}
