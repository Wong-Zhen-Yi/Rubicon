import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config, UpscalePreset } from './config.ts';
import { encoderFor, encoderOrder, EncoderRegistry, SOFTWARE, type EncoderAdapter, type EncoderNeeds } from './encoders.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXE = process.platform === 'win32' ? '.exe' : '';

const MAC_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/** On macOS, also check Homebrew paths so LaunchAgents and GUI launches find installed tools without shell PATH. */
export function resolveHomebrewBinary(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    for (const dir of MAC_BIN_DIRS) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return name;
}

/** Configured path, then a copy in ./bin (handy for portable Windows installs), then Homebrew on macOS, then PATH. */
export function resolveBinary(configured: string, name: 'ffmpeg' | 'ffprobe'): string {
  if (configured) return configured;
  const bundled = path.join(APP_ROOT, 'bin', name + EXE);
  if (fs.existsSync(bundled)) return bundled;
  return resolveHomebrewBinary(name);
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Background work: the lowest process priority, so it gives way to playback and everything else. */
  lowPriority?: boolean;
}

export function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (opts.lowPriority && child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        // Not allowed on this system: run at normal priority.
      }
    }
    const out: Buffer[] = [];
    let err = '';
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    const abort = () => child.kill('SIGKILL');
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-20000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

export function runPiped(bin: string, args: string[], input: Buffer, opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (opts.lowPriority && child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        // Not allowed on this system: run at normal priority.
      }
    }
    const out: Buffer[] = [];
    let err = '';
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    const abort = () => child.kill('SIGKILL');
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
      if (err.length > 20000) err = err.slice(-20000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
    child.stdin.end(input);
  });
}

export interface ProbeStream {
  index: number;
  codec_type: 'video' | 'audio' | 'subtitle' | 'attachment' | 'data';
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
  pix_fmt?: string;
  color_transfer?: string;
  color_primaries?: string;
  color_space?: string;
  channels?: number;
  channel_layout?: string;
  bit_rate?: string;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
}

export interface ProbeResult {
  format: { format_name?: string; duration?: string; bit_rate?: string; tags?: Record<string, string> };
  streams: ProbeStream[];
}

export class FFmpeg {
  ffmpeg: string;
  ffprobe: string;
  private cfg: () => Config;

  constructor(cfg: () => Config) {
    this.cfg = cfg;
    this.ffmpeg = resolveBinary(cfg().ffmpegPath, 'ffmpeg');
    this.ffprobe = resolveBinary(cfg().ffprobePath, 'ffprobe');
  }

  refreshPaths() {
    this.ffmpeg = resolveBinary(this.cfg().ffmpegPath, 'ffmpeg');
    this.ffprobe = resolveBinary(this.cfg().ffprobePath, 'ffprobe');
    this.encoders.reset();
    this.compiledEncoders = null;
    this.upscaleCheck = null;
    this.versionCache.clear();
  }

  private encoders = new EncoderRegistry((adapter) => this.encoderRuns(adapter));
  private compiledEncoders: Promise<Set<string> | null> | null = null;
  private upscaleCheck: Promise<UpscaleProbeResult> | null = null;
  private versionCache = new Map<string, Promise<string | null>>();

  /** Encoders compiled into this ffmpeg build, fetched once so startup never spawns probes for missing encoders. */
  private availableCompiledEncoders(): Promise<Set<string> | null> {
    this.compiledEncoders ??= run(this.ffmpeg, ['-hide_banner', '-encoders'], { timeoutMs: 10000 })
      .then((r) => {
        if (r.code !== 0) return null;
        const names = new Set<string>();
        for (const line of r.stdout.toString().split('\n')) {
          const m = /^\s*[VAS\.][F\.][S\.][X\.][B\.][D\.]\s+([a-z0-9_]+)\s/.exec(line);
          if (m) names.add(m[1]);
        }
        return names.size ? names : null;
      }, () => null);
    return this.compiledEncoders;
  }

  /**
   * Whether this ffmpeg can encode H.264 with a graphics encoder on this computer: built with it, and the
   * card and driver are there. Encodes a single blank frame with the same options used for real streams.
   */
  private async encoderRuns(encoder: EncoderAdapter): Promise<boolean> {
    if (encoder.id === 'videotoolbox' && process.platform !== 'darwin') return false;
    if (encoder.id === 'vaapi' && process.platform !== 'linux') return false;
    const compiled = await this.availableCompiledEncoders();
    const encodeArgs = encoder.encodeArgs('h264', 1000, 144);
    const codecIdx = encodeArgs.indexOf('-c:v');
    const codecName = codecIdx >= 0 ? encodeArgs[codecIdx + 1] : null;
    if (compiled && codecName && !compiled.has(codecName)) return false;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', ...encoder.deviceArgs(this.cfg()),
      '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=24', '-frames:v', '1',
      '-vf', ['format=yuv420p', ...encoder.uploadFilters].join(','),
      ...encodeArgs, '-f', 'null', '-',
    ];
    return (await run(this.ffmpeg, args, { timeoutMs: 15000 })).code === 0;
  }

  /** Whether the graphics encoder chosen in the settings runs here. Tested once; later calls reuse the answer. */
  chosenEncoderWorks(): Promise<boolean> {
    return this.encoders.available(encoderFor(this.cfg().hwAccel));
  }

  /**
   * The encoder for a conversion: the one chosen in the settings if it runs here and can do it, otherwise any
   * other graphics encoder that does, otherwise the processor.
   */
  pickEncoder(needs: EncoderNeeds = { codec: 'h264' }): Promise<EncoderAdapter> {
    return this.encoders.pick(needs, encoderOrder(this.cfg().hwAccel));
  }

  /**
   * Whether this ffmpeg can upscale with libplacebo on a Vulkan GPU, and whether bundled custom GLSL shaders
   * compile cleanly. Checked once per ffmpeg path: first confirm the filter is compiled in, then run a one-frame
   * probe through the base upscale filter, followed by a fast custom-shader probe using cas.glsl.
   */
  upscaleWorks(): Promise<UpscaleProbeResult> {
    if (!this.upscaleCheck) {
      this.upscaleCheck = (async () => {
        try {
          const filters = await run(this.ffmpeg, ['-hide_banner', '-filters'], { timeoutMs: 10000 });
          if (filters.code !== 0 || !/\blibplacebo\b/.test(filters.stdout.toString())) {
            return { available: false, reason: 'ffmpeg lacks libplacebo', shaders: false };
          }
          const probeFrame = (chain: string) => run(
            this.ffmpeg,
            [
              '-hide_banner', '-loglevel', 'error', '-nostdin',
              '-init_hw_device', 'vulkan',
              '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=24',
              '-frames:v', '1',
              '-filter_complex', `[0:v]${chain}[v]`,
              '-map', '[v]', '-f', 'null', '-',
            ],
            { timeoutMs: 15000 },
          );
          if (fs.existsSync(shaderPath('cas.glsl'))) {
            const shaderChain = upscaleFilter({ width: 512, height: 288 }, { preset: 'cinematic', shadersAvailable: true });
            const shaderProbe = await probeFrame(shaderChain);
            if (shaderProbe.code === 0) {
              return { available: true, reason: null, shaders: true };
            }
          }
          const chain = upscaleFilter({ width: 512, height: 288 }, { preset: 'balanced', shadersAvailable: false });
          const probe = await probeFrame(chain);
          if (probe.code !== 0) {
            return { available: false, reason: 'no Vulkan GPU', shaders: false };
          }
          return { available: true, reason: null, shaders: false };
        } catch {
          return { available: false, reason: 'ffmpeg lacks libplacebo', shaders: false };
        }
      })();
    }
    return this.upscaleCheck;
  }

  async version(): Promise<{ ffmpeg: string | null; ffprobe: string | null }> {
    const first = (bin: string) => {
      let cached = this.versionCache.get(bin);
      if (!cached) {
        cached = (async () => {
          try {
            const r = await run(bin, ['-hide_banner', '-version'], { timeoutMs: 10000 });
            return r.code === 0 ? r.stdout.toString().split('\n')[0]?.trim() || null : null;
          } catch {
            return null;
          }
        })();
        this.versionCache.set(bin, cached);
      }
      return cached;
    };
    const [ffmpeg, ffprobe] = await Promise.all([first(this.ffmpeg), first(this.ffprobe)]);
    return { ffmpeg, ffprobe };
  }

  async chapters(file: string) {
    const result = await run(this.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_entries',
      'chapter=start_time:chapter_tags=title', file], { timeoutMs: 15000 });
    if (result.code !== 0) return [];
    const chapters: { start_time: string; tags?: { title?: string } }[] = JSON.parse(result.stdout.toString()).chapters ?? [];
    return chapters.map(c => ({ start: Number(c.start_time), title: c.tags?.title || null }))
      .filter(c => Number.isFinite(c.start) && c.start >= 0);
  }

  async probe(file: string, opts: { lowPriority?: boolean } = {}): Promise<ProbeResult> {
    const r = await run(
      this.ffprobe,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { timeoutMs: 60000, lowPriority: opts.lowPriority },
    );
    if (r.code !== 0) throw new Error(`ffprobe failed (${r.code}): ${r.stderr.trim().split('\n').pop()}`);
    return JSON.parse(r.stdout.toString()) as ProbeResult;
  }

  /**
   * Time of the video keyframe at or before `t`. When the video is copied rather than re-encoded,
   * ffmpeg can only start there, so the player needs this to keep its clock accurate.
   */
  async keyframeAtOrBefore(file: string, t: number, videoStream: number | null = null): Promise<number> {
    if (t <= 0) return 0;
    const select = videoStream !== null ? String(videoStream) : 'V:0';
    const r = await run(
      this.ffprobe,
      ['-v', 'error', '-select_streams', select, '-show_entries', 'packet=pts_time,flags:format=start_time',
        '-read_intervals', `${t.toFixed(3)}%+#1`, '-of', 'json', file],
      { timeoutMs: 20000 },
    );
    if (r.code !== 0) return t;
    try {
      const j = JSON.parse(r.stdout.toString());
      const pts = Number(j.packets?.[0]?.pts_time);
      const base = Number(j.format?.start_time) || 0;
      if (!Number.isFinite(pts)) return t;
      const k = pts - base;
      return k >= 0 && k <= t + 0.05 ? k : t;
    } catch {
      return t;
    }
  }

  /** Grab a single frame as a JPEG. Uses keyframe-direct seeking and falls back to the start if needed. */
  async thumbnail(file: string, atSeconds: number, out: string, width = 640): Promise<void> {
    const tmp = out + '.tmp.jpg';
    const grab = (at: number) => {
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '2'];
      if (at > 0) args.push('-noaccurate_seek', '-ss', String(at));
      args.push('-i', file, '-map', '0:V:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', tmp);
      return run(this.ffmpeg, args, { timeoutMs: 60000, lowPriority: true });
    };
    const at = Math.max(0, atSeconds);
    let r = await grab(at);
    if ((r.code !== 0 || !fs.existsSync(tmp)) && at > 0) {
      fs.rmSync(tmp, { force: true });
      r = await grab(0);
    }
    if (r.code !== 0 || !fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`thumbnail failed: ${r.stderr.trim().split('\n').pop()}`);
    }
    fs.renameSync(tmp, out);
  }

  /** Make a looping preview from the first real video stream. */
  async animatedThumbnail(file: string, duration: number | null, out: string) {
    const tmp = out + '.tmp.gif';
    const start = duration ? Math.max(0, Math.min(duration * 0.2, duration - 3, 600)) : 0;
    // Scale with area averaging before splitting so the palette pass stays fast and only buffers card-sized frames.
    const filter = [
      "[0:V:0]fps=12,scale=w='min(iw,512)':h='min(ih,384)':force_original_aspect_ratio=decrease:flags=area,split[frames][colors]",
      '[colors]palettegen=max_colors=256:stats_mode=diff[palette]',
      '[frames][palette]paletteuse=dither=sierra2_4a:diff_mode=rectangle[out]',
    ].join(';');
    try {
      const result = await run(this.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '2', '-filter_complex_threads', '1',
        '-ss', String(start), '-t', '3', '-protocol_whitelist', 'file,pipe', '-i', file,
        '-an', '-sn', '-dn',
        '-filter_complex', filter,
        '-map', '[out]', '-loop', '0', tmp,
      ], { timeoutMs: 30000, lowPriority: true });
      if (result.code !== 0 || fs.statSync(tmp).size === 0) throw new Error('Preview generation failed.');
      fs.renameSync(tmp, out);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Save a JPEG copy of an image, scaled down to at most `width` pixels wide. */
  async resizeImage(input: string, out: string, width: number): Promise<void> {
    const tmp = out + '.tmp.jpg';
    const r = await run(
      this.ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-filter_threads', '1', '-i', input, '-an', '-sn', '-dn', '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2`, '-q:v', '3', tmp],
      { timeoutMs: 30000, lowPriority: true },
    );
    if (r.code !== 0 || !fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`image resize failed: ${r.stderr.trim().split('\n').pop()}`);
    }
    fs.renameSync(tmp, out);
  }

  /** Convert an embedded text track (by absolute stream index) or a subtitle file to WebVTT. */
  async toWebVtt(input: string, streamIndex: number | null, out: string): Promise<void> {
    const tmp = out + '.tmp';
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-vn', '-an', '-dn'];
    if (streamIndex !== null) args.push('-map', `0:${streamIndex}`);
    args.push('-f', 'webvtt', tmp);
    const r = await run(this.ffmpeg, args, { timeoutMs: 10 * 60000, lowPriority: true });
    if (r.code !== 0 || !fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`subtitle conversion failed: ${r.stderr.trim().split('\n').pop()}`);
    }
    fs.renameSync(tmp, out);
  }

  spawnStream(args: string[]): ChildProcess {
    return spawn(this.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

export const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'microdvd', 'subviewer']);
export const BITMAP_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub', 'pgssub']);

export interface UpscaleProbeResult {
  available: boolean;
  reason: string | null;
  shaders: boolean;
}

export interface UpscaleBox {
  width: number;
  height: number;
}

export interface UpscaleFilterOptions {
  preset?: UpscalePreset;
  hdrTonemap?: boolean;
  shaderCacheDir?: string | null;
  shadersAvailable?: boolean;
}

/** Resolve a bundled mpv/libplacebo GLSL shader in ./shaders. */
export function shaderPath(name: string): string {
  return path.join(APP_ROOT, 'shaders', name);
}

/**
 * Escape a filesystem path for use inside an ffmpeg filtergraph option value (Linux & Windows). ffmpeg reads it
 * twice: the graph is split at `[],;` and then the filter's options at `:`, each time taking one level of escapes
 * away. A drive's colon escaped only once would end the option, and `C` be taken for the whole path.
 */
export function escapeFilterPath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/[:']/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&');
}

const UPSCALE_PRESET_PARAMS: Record<UpscalePreset, { params: string[]; shader?: string }> = {
  balanced: {
    params: [
      'upscaler=ewa_lanczossharp',
      'downscaler=hermite',
      'antiringing=0.8',
      'deband=true',
      'deband_iterations=1',
      'deband_threshold=3.0',
      'deband_radius=16',
      'deband_grain=4',
    ],
  },
  cinematic: {
    params: [
      'upscaler=ewa_lanczos',
      'downscaler=mitchell',
      'antiringing=0.7',
      'deband=true',
      'deband_iterations=1',
      'deband_threshold=3.0',
      'deband_radius=16',
      'deband_grain=5',
    ],
    shader: 'cas.glsl',
  },
  sharp: {
    params: [
      'upscaler=ewa_lanczossharp',
      'downscaler=ewa_lanczos',
      'antiringing=0.8',
      'deband=true',
      'deband_iterations=1',
      'deband_threshold=3.5',
      'deband_radius=16',
      'deband_grain=3',
    ],
    shader: 'sharp-sr.glsl',
  },
  anime: {
    params: [
      'upscaler=spline36',
      'downscaler=hermite',
      'antiringing=1.0',
      'deband=true',
      'deband_iterations=2',
      'deband_threshold=4.5',
      'deband_radius=16',
      'deband_grain=2',
    ],
    shader: 'anime-restore.glsl',
  },
};

/**
 * libplacebo GPU upscaler: fits inside `box` preserving aspect ratio with even dimensions,
 * normalizing SAR and color space to BT.709 TV yuv420p, with optional GPU HDR tone mapping and shaders.
 */
export function upscaleFilter(box: UpscaleBox, opts: UpscaleFilterOptions = {}): string {
  const preset: UpscalePreset = opts.preset && Object.hasOwn(UPSCALE_PRESET_PARAMS, opts.preset) ? opts.preset : 'balanced';
  const spec = UPSCALE_PRESET_PARAMS[preset];
  const parts = [
    `w=${box.width}`,
    `h=${box.height}`,
    'force_original_aspect_ratio=decrease',
    'force_divisible_by=2',
    'reset_sar=true',
    'colorspace=bt709',
    'color_primaries=bt709',
    'color_trc=bt709',
    'range=tv',
  ];
  if (opts.hdrTonemap) {
    parts.push('tonemapping=bt.2390', 'gamut_mode=perceptual', 'peak_detect=true');
  }
  parts.push(...spec.params);
  if (spec.shader && opts.shadersAvailable !== false) {
    const fullShaderPath = shaderPath(spec.shader);
    if (fs.existsSync(fullShaderPath)) {
      parts.push(`custom_shader_path=${escapeFilterPath(fullShaderPath)}`);
    }
  }
  if (opts.shaderCacheDir) {
    parts.push(`shader_cache=${escapeFilterPath(opts.shaderCacheDir)}`);
  }
  parts.push('format=yuv420p');
  return `libplacebo=${parts.join(':')}`;
}

/** Software HDR-to-SDR tone mapping (PQ/HLG -> BT.709 SDR) applied when re-encoding HDR video to 8-bit SDR. */
export const HDR_TONEMAP_FILTER =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

export interface TranscodeRequest {
  input: string;
  /** hls writes a playlist and fMP4 segments into hlsDir; the others stream to stdout. */
  format: 'mp4' | 'webm' | 'hls';
  hlsDir?: string;
  start: number;
  /** Absolute ffprobe stream index of the primary video track, or null for first non-attached video. */
  videoStream?: number | null;
  /** Absolute ffprobe stream index of the audio track, or null for none/default. */
  audioStream: number | null;
  /** Absolute ffprobe stream index of a bitmap subtitle to burn in. */
  burnSubtitle: number | null;
  copyVideo: boolean;
  copyAudio: boolean;
  maxHeight: number;
  /** Target video bitrate in kbit/s when encoding. */
  videoKbps: number;
  /** Non-upscaled bitrate in kbit/s, restored if GPU upscaling fails at runtime. */
  baseVideoKbps?: number;
  hevcTag: boolean;
  /** Apply aac_adtstoasc when copying AAC into MP4/fMP4 (fixes ADTS AAC from MPEG-TS, etc.). */
  aacAdtsToAsc?: boolean;
  /** When set, upscale the video on the GPU with libplacebo to fit inside this box. */
  upscaleTo?: UpscaleBox | null;
  /** libplacebo upscaling preset when `upscaleTo` is set. */
  upscalePreset?: UpscalePreset;
  /** Persistent shader cache directory for libplacebo. */
  shaderCacheDir?: string | null;
  /** Whether custom GLSL shaders passed the startup libplacebo probe. */
  shadersAvailable?: boolean;
  /** When set, tone-map HDR (PQ/HLG) to SDR BT.709 during filtering. */
  hdrTonemap?: boolean;
  /** What the encoder has to be able to do, when the video is encoded. */
  needs?: EncoderNeeds;
}

export const HLS_SEGMENT_SECONDS = 4;

/**
 * Write fragmented MP4 or live WebM to stdout so playback can start during conversion, or an HLS playlist
 * that grows as segments are written.
 */
export function buildTranscodeArgs(req: TranscodeRequest, cfg: Config): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const encodeVideo = !req.copyVideo;
  const encoder = encodeVideo && req.format !== 'webm' ? encoderFor(cfg.hwAccel) : SOFTWARE;
  const upscale = encodeVideo && !!req.upscaleTo;

  if (upscale) args.push('-init_hw_device', 'vulkan');
  args.push(...encoder.deviceArgs(cfg));
  if (req.start > 0) args.push('-ss', req.start.toFixed(3));
  args.push('-i', req.input);

  // Scale down only, keep aspect, keep even dimensions (including when source height is odd).
  const scale = `scale=-2:'max(2,trunc(min(${req.maxHeight},ih)/2)*2)'`;
  const vIn = req.videoStream != null ? `0:${req.videoStream}` : '0:V:0';
  if (encodeVideo) {
    let filterComplex: string;
    if (req.upscaleTo) {
      const up = upscaleFilter(req.upscaleTo, {
        preset: req.upscalePreset,
        hdrTonemap: req.hdrTonemap,
        shaderCacheDir: req.shaderCacheDir,
        shadersAvailable: req.shadersAvailable,
      });
      if (req.burnSubtitle !== null) {
        const upload = encoder.uploadFilters.length ? ',' + encoder.uploadFilters.join(',') : '';
        filterComplex = `[${vIn}]${up}[up];[0:${req.burnSubtitle}][up]scale2ref=flags=lanczos[sub][up2];[up2][sub]overlay${upload}[v]`;
      } else {
        filterComplex = `[${vIn}]${[up, ...encoder.uploadFilters].join(',')}[v]`;
      }
    } else {
      let chain = req.burnSubtitle !== null ? `[${vIn}][0:${req.burnSubtitle}]overlay` : `[${vIn}]`;
      const tonemap = req.hdrTonemap ? [HDR_TONEMAP_FILTER] : [];
      chain += (req.burnSubtitle !== null ? ',' : '') + [scale, ...tonemap, 'format=yuv420p', ...encoder.uploadFilters].join(',');
      filterComplex = chain + '[v]';
    }
    args.push('-filter_complex', filterComplex, '-map', '[v]');
  } else {
    args.push('-map', vIn);
  }
  if (req.audioStream !== null) args.push('-map', `0:${req.audioStream}`);
  else args.push('-map', '0:a:0?');

  if (req.copyVideo) {
    args.push('-c:v', 'copy');
    if (req.hevcTag) args.push('-tag:v', 'hvc1');
  } else if (req.format === 'webm') {
    args.push(...encoder.encodeArgs('vp8', req.videoKbps, req.maxHeight), '-g', '48');
  } else {
    args.push(...encoder.encodeArgs('h264', req.videoKbps, req.maxHeight, { upscale }));
    if (req.hdrTonemap || upscale) args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
    if (req.format === 'hls') {
      // Align keyframes to HLS segment boundaries regardless of frame rate or VFR.
      args.push('-force_key_frames', `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`, ...encoder.hlsKeyframeArgs);
    } else {
      // Keyframe every ~2s keeps progressive fragments small so playback starts quickly.
      args.push('-g', '48', '-keyint_min', '24');
    }
  }

  if (req.copyAudio) {
    args.push('-c:a', 'copy');
    if (req.aacAdtsToAsc) args.push('-bsf:a', 'aac_adtstoasc');
  } else if (req.format === 'webm') {
    args.push('-c:a', 'libopus', '-b:a', '128k', '-ac', '2');
  } else {
    // Keep the decoded sample count aligned with the HLS audio timestamps.
    if (req.format === 'hls') args.push('-af', 'aresample=async=1000');
    args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000');
  }

  args.push(
    '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-avoid_negative_ts', 'make_zero',
    '-max_muxing_queue_size', '4096',
  );
  if (req.format === 'hls') {
    // FFmpeg resolves HLS playlist directories using forward slashes on Windows.
    const dir = process.platform === 'win32' ? req.hlsDir!.replaceAll('\\', '/') : req.hlsDir!;
    args.push(
      '-f', 'hls', '-hls_time', String(HLS_SEGMENT_SECONDS), '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
      // temp_file: the playlist only ever lists finished segments.
      '-hls_flags', encodeVideo ? 'temp_file+independent_segments' : 'temp_file',
      '-hls_segment_filename', `${dir}/seg%05d.m4s`, `${dir}/index.m3u8`,
    );
    return args;
  }
  if (req.format === 'webm') args.push('-live', '1', '-cluster_time_limit', '1000');
  else args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof');
  args.push('-f', req.format, 'pipe:1');
  return args;
}

/**
 * Read RFC 6381 codec strings (e.g. avc1.640029, mp4a.40.2) from an fMP4 init segment.
 * Used to advertise accurate CODECS in HLS master playlists and MSE SourceBuffers.
 */
export function extractInitCodecs(buf: Buffer): { video: string | null; audio: string | null; codecs: string[]; mimeType: string | null } {
  let video: string | null = null;
  let audio: string | null = null;

  const boxType = (off: number) => buf.subarray(off + 4, off + 8).toString('latin1');
  const boxEnd = (off: number, limit: number) => {
    if (off + 8 > limit) return -1;
    let size = buf.readUInt32BE(off);
    let header = 8;
    if (size === 1) {
      if (off + 16 > limit) return -1;
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) {
      size = limit - off;
    }
    if (size < header || off + size > limit) return -1;
    return off + size;
  };
  const boxHeader = (off: number) => (buf.readUInt32BE(off) === 1 ? 16 : 8);

  const findChild = (start: number, end: number, target: string): [number, number] | null => {
    for (let pos = start; pos + 8 <= end; ) {
      const next = boxEnd(pos, end);
      if (next < 0) break;
      if (boxType(pos) === target) return [pos + boxHeader(pos), next];
      pos = next;
    }
    return null;
  };

  const hex2 = (n: number) => n.toString(16).padStart(2, '0');
  const parseSampleEntry = (entryStart: number, entryEnd: number) => {
    const type = boxType(entryStart);
    const body = entryStart + boxHeader(entryStart);
    if (type === 'avc1' || type === 'avc3') {
      const avcC = findChild(body + 78, entryEnd, 'avcC');
      if (avcC && avcC[0] + 4 <= avcC[1]) {
        const p = buf[avcC[0] + 1];
        const c = buf[avcC[0] + 2];
        const l = buf[avcC[0] + 3];
        video ??= `${type}.${hex2(p)}${hex2(c)}${hex2(l)}`;
      } else {
        video ??= 'avc1.640028';
      }
    } else if (type === 'hvc1' || type === 'hev1') {
      const hvcC = findChild(body + 78, entryEnd, 'hvcC');
      if (hvcC && hvcC[0] + 13 <= hvcC[1]) {
        const b1 = buf[hvcC[0] + 1];
        const space = ['', 'A', 'B', 'C'][(b1 >> 6) & 0x3];
        const tier = (b1 >> 5) & 0x1 ? 'H' : 'L';
        const profile = b1 & 0x1f;
        const compat = reverseBits32(buf.readUInt32BE(hvcC[0] + 2)).toString(16);
        const level = buf[hvcC[0] + 12];
        video ??= `${type}.${space}${profile}.${compat}.${tier}${level}.90`;
      } else {
        video ??= 'hvc1.1.6.L120.90';
      }
    } else if (type === 'vp09') {
      video ??= 'vp09.00.40.08';
    } else if (type === 'av01') {
      video ??= 'av01.0.08M.08';
    } else if (type === 'mp4a') {
      audio ??= parseMp4aCodec(buf, body + 28, entryEnd) ?? 'mp4a.40.2';
    } else if (type === 'ac-3' || type === 'ec-3') {
      audio ??= type;
    } else if (type === 'Opus') {
      audio ??= 'opus';
    } else if (type === 'fLaC') {
      audio ??= 'flac';
    }
  };

  const moov = findChild(0, buf.length, 'moov');
  if (moov) {
    for (let pos = moov[0]; pos + 8 <= moov[1]; ) {
      const next = boxEnd(pos, moov[1]);
      if (next < 0) break;
      if (boxType(pos) === 'trak') {
        const mdia = findChild(pos + boxHeader(pos), next, 'mdia');
        const minf = mdia ? findChild(mdia[0], mdia[1], 'minf') : null;
        const stbl = minf ? findChild(minf[0], minf[1], 'stbl') : null;
        const stsd = stbl ? findChild(stbl[0], stbl[1], 'stsd') : null;
        if (stsd && stsd[0] + 8 <= stsd[1]) {
          const count = buf.readUInt32BE(stsd[0] + 4);
          let cur = stsd[0] + 8;
          for (let i = 0; i < count && cur + 8 <= stsd[1]; i++) {
            const entryNext = boxEnd(cur, stsd[1]);
            if (entryNext < 0) break;
            parseSampleEntry(cur, entryNext);
            cur = entryNext;
          }
        }
      }
      pos = next;
    }
  }

  const tracks: (string | null)[] = [video, audio];
  const codecs = tracks.filter(codec => codec !== null);
  return {
    video,
    audio,
    codecs,
    mimeType: codecs.length ? `video/mp4; codecs="${codecs.join(', ')}"` : null,
  };
}

function reverseBits32(v: number): number {
  let out = 0;
  for (let i = 0; i < 32; i++) out = (out << 1) | ((v >>> i) & 1);
  return out >>> 0;
}

/** Extract mp4a objectTypeIndication (and AAC audioObjectType) from an esds box when present. */
function parseMp4aCodec(buf: Buffer, start: number, end: number): string | null {
  for (let pos = start; pos + 8 <= end; ) {
    const size = buf.readUInt32BE(pos);
    if (size < 8 || pos + size > end) break;
    if (buf.subarray(pos + 4, pos + 8).toString('latin1') === 'esds') {
      // Walk MPEG-4 descriptors inside esds (skipping 4-byte fullbox header).
      let p = pos + 12;
      const limit = pos + size;
      while (p + 2 < limit) {
        const tag = buf[p++];
        let len = 0;
        for (let i = 0; i < 4 && p < limit; i++) {
          const b = buf[p++];
          len = (len << 7) | (b & 0x7f);
          if (!(b & 0x80)) break;
        }
        if (tag === 0x03) {
          // ES_Descriptor: skip ES_ID (2) + flags (1) + optional fields.
          if (p + 3 > limit) break;
          const flags = buf[p + 2];
          p += 3;
          if (flags & 0x80) p += 2;
          if (flags & 0x40 && p < limit) p += 1 + buf[p];
          if (flags & 0x20) p += 2;
        } else if (tag === 0x04) {
          // DecoderConfigDescriptor: first byte is objectTypeIndication.
          if (p >= limit) break;
          const oti = buf[p];
          if (oti === 0x40) {
            // Skip DecoderConfigDescriptor fixed header (13 bytes) to reach DecoderSpecificInfo (0x05).
            p += 13;
            continue;
          }
          return `mp4a.${oti.toString(16)}`;
        } else if (tag === 0x05) {
          // DecoderSpecificInfo: top 5 bits are audioObjectType (2 = AAC-LC, 5 = HE-AAC).
          if (p >= limit) break;
          const aot = (buf[p] >> 3) & 0x1f;
          return `mp4a.40.${aot || 2}`;
        } else {
          p += len;
        }
      }
    }
    pos += size;
  }
  return null;
}
