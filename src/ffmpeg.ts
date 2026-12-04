import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config, HwAccel } from './config.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXE = process.platform === 'win32' ? '.exe' : '';

/** Configured path, then a copy in ./bin (handy for portable Windows installs), then PATH. */
export function resolveBinary(configured: string, name: 'ffmpeg' | 'ffprobe'): string {
  if (configured) return configured;
  const bundled = path.join(APP_ROOT, 'bin', name + EXE);
  if (fs.existsSync(bundled)) return bundled;
  return name;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export function run(bin: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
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
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

export interface ProbeStream {
  index: number;
  codec_type: 'video' | 'audio' | 'subtitle' | 'attachment' | 'data';
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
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
    this.encoderChecks.clear();
  }

  private encoderChecks = new Map<string, Promise<boolean>>();

  /**
   * Whether this ffmpeg can encode H.264 with a graphics encoder on this computer: built with it, and the
   * card and driver are there. Checked once by encoding a single blank frame.
   */
  encoderWorks(hw: HwAccel, vaapiDevice = this.cfg().vaapiDevice): Promise<boolean> {
    if (hw === 'none') return Promise.resolve(true);
    const key = `${this.ffmpeg}\n${hw}\n${hw === 'vaapi' ? vaapiDevice : ''}`;
    let check = this.encoderChecks.get(key);
    if (!check) {
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
      if (hw === 'vaapi') args.push('-vaapi_device', vaapiDevice);
      args.push('-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=24', '-frames:v', '1');
      if (hw === 'vaapi') args.push('-vf', 'format=nv12,hwupload');
      args.push('-c:v', `h264_${hw}`, '-f', 'null', '-');
      check = run(this.ffmpeg, args, { timeoutMs: 15000 }).then((r) => r.code === 0, () => false);
      this.encoderChecks.set(key, check);
    }
    return check;
  }

  /** The configured graphics encoder, or the processor when that encoder can't run here. */
  async usableHwAccel(): Promise<HwAccel> {
    const { hwAccel } = this.cfg();
    return (await this.encoderWorks(hwAccel)) ? hwAccel : 'none';
  }

  async version(): Promise<{ ffmpeg: string | null; ffprobe: string | null }> {
    const first = async (bin: string) => {
      try {
        const r = await run(bin, ['-hide_banner', '-version'], { timeoutMs: 10000 });
        return r.code === 0 ? r.stdout.toString().split('\n')[0]?.trim() || null : null;
      } catch {
        return null;
      }
    };
    const [ffmpeg, ffprobe] = await Promise.all([first(this.ffmpeg), first(this.ffprobe)]);
    return { ffmpeg, ffprobe };
  }

  async probe(file: string): Promise<ProbeResult> {
    const r = await run(
      this.ffprobe,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { timeoutMs: 60000 },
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

  /** Grab a single frame as a JPEG. Falls back to the start when input seeking finds no frame. */
  async thumbnail(file: string, atSeconds: number, out: string, width = 640): Promise<void> {
    const tmp = out + '.tmp.jpg';
    const grab = (at: number) => {
      const args = ['-hide_banner', '-loglevel', 'error', '-y'];
      if (at > 0) args.push('-ss', String(at));
      args.push('-i', file, '-map', '0:V:0', '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', tmp);
      return run(this.ffmpeg, args, { timeoutMs: 60000 });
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

  /** Save a JPEG copy of an image, scaled down to at most `width` pixels wide. */
  async resizeImage(input: string, out: string, width: number): Promise<void> {
    const tmp = out + '.tmp.jpg';
    const r = await run(
      this.ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2`, '-q:v', '3', tmp],
      { timeoutMs: 30000 },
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
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input];
    if (streamIndex !== null) args.push('-map', `0:${streamIndex}`);
    args.push('-f', 'webvtt', tmp);
    const r = await run(this.ffmpeg, args, { timeoutMs: 10 * 60000 });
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
  hevcTag: boolean;
  /** Apply aac_adtstoasc when copying AAC into MP4/fMP4 (fixes ADTS AAC from MPEG-TS, etc.). */
  aacAdtsToAsc?: boolean;
}

/**
 * Write fragmented MP4 or live WebM to stdout so playback can start during conversion, or an HLS playlist
 * that grows as segments are written (for Apple's browsers, which won't play a stream without byte ranges).
 */
export function buildTranscodeArgs(req: TranscodeRequest, cfg: Config): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const encodeVideo = !req.copyVideo;
  const hw = encodeVideo && req.format !== 'webm' ? cfg.hwAccel : 'none';

  if (hw === 'vaapi') args.push('-vaapi_device', cfg.vaapiDevice);
  if (req.start > 0) args.push('-ss', req.start.toFixed(3));
  args.push('-i', req.input);

  // Scale down only, keep aspect, keep even dimensions (including when source height is odd).
  const scale = `scale=-2:'max(2,trunc(min(${req.maxHeight},ih)/2)*2)'`;
  const vIn = req.videoStream != null ? `0:${req.videoStream}` : '0:V:0';
  if (encodeVideo) {
    let chain = req.burnSubtitle !== null ? `[${vIn}][0:${req.burnSubtitle}]overlay` : `[${vIn}]`;
    chain += (req.burnSubtitle !== null ? ',' : '') + scale + ',format=yuv420p';
    if (hw === 'vaapi') chain += ',format=nv12,hwupload';
    args.push('-filter_complex', chain + '[v]', '-map', '[v]');
  } else {
    args.push('-map', vIn);
  }
  if (req.audioStream !== null) args.push('-map', `0:${req.audioStream}`);
  else args.push('-map', '0:a:0?');

  if (req.copyVideo) {
    args.push('-c:v', 'copy');
    if (req.hevcTag) args.push('-tag:v', 'hvc1');
  } else if (req.format === 'webm') {
    args.push('-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '5', '-b:v', `${req.videoKbps}k`, '-g', '48');
  } else {
    const kbps = req.videoKbps;
    const rate = ['-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.5)}k`, '-bufsize', `${kbps * 2}k`];
    switch (hw) {
      case 'nvenc':
        args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-profile:v', 'high', ...rate);
        break;
      case 'qsv':
        args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-profile:v', 'high', ...rate);
        break;
      case 'vaapi':
        args.push('-c:v', 'h264_vaapi', '-profile:v', 'high', ...rate);
        break;
      case 'amf':
        args.push('-c:v', 'h264_amf', '-quality', 'speed', '-profile:v', 'high', ...rate);
        break;
      case 'videotoolbox':
        args.push('-c:v', 'h264_videotoolbox', '-profile:v', 'high', ...rate);
        break;
      default:
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-crf', '21', ...rate);
    }
    // Keyframe every ~2s keeps fragments small so playback starts quickly.
    args.push('-g', '48', '-keyint_min', '24');
  }

  if (req.copyAudio) {
    args.push('-c:a', 'copy');
    if (req.aacAdtsToAsc) args.push('-bsf:a', 'aac_adtstoasc');
  } else if (req.format === 'webm') args.push('-c:a', 'libopus', '-b:a', '128k', '-ac', '2');
  else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');

  args.push(
    '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-avoid_negative_ts', 'make_zero',
  );
  if (req.format === 'hls') {
    const dir = req.hlsDir!;
    args.push(
      '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
      // temp_file: the playlist only ever lists finished segments.
      '-hls_flags', 'temp_file+independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg%05d.m4s'), path.join(dir, 'index.m3u8'),
    );
    return args;
  }
  if (req.format === 'webm') args.push('-live', '1', '-cluster_time_limit', '1000');
  else args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof');
  args.push('-f', req.format, 'pipe:1');
  return args;
}
