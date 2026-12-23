import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type HwAccel = 'none' | 'nvenc' | 'qsv' | 'vaapi' | 'amf' | 'videotoolbox';
export type UpscalePreset = 'balanced' | 'sharp' | 'cinematic' | 'anime';
export type UpscaleTarget = 1080 | 1440 | 2160;

export interface Config {
  host: string;
  port: number;
  /** Explicit ffmpeg/ffprobe binaries. Empty means "look next to the app, then on PATH". */
  ffmpegPath: string;
  ffprobePath: string;
  hwAccel: HwAccel;
  /** VAAPI render node, Linux only. */
  vaapiDevice: string;
  maxTranscodes: number;
  /** Total disk budget for temporary HLS conversions. */
  maxHlsCacheBytes: number;
  /** Minutes between automatic library scans. 0 disables them. */
  scanIntervalMinutes: number;
  /** Only run automatic background scans while this computer is idle (manual scans always run immediately). */
  scanOnlyWhenIdle: boolean;
  /** Minutes of PC inactivity required before automatic scans run when `scanOnlyWhenIdle` is enabled. */
  scanIdleMinutes: number;
  /** Fetch and install updates in the background on a supported checkout. */
  autoUpdate: boolean;
  /**
   * Trust browsers on this computer (localhost or its own IP addresses) without pairing. Turn it off if a
   * reverse proxy on the same computer forwards requests from elsewhere.
   */
  trustLocal: boolean;
  /**
   * Show titles written in other scripts (Japanese, Chinese, Korean, Cyrillic...) in English. Each title is
   * translated once by a local llama.cpp model (Hermes Agent llama-server) on this computer and saved in library.db.
   */
  translateTitles: boolean;
  /** Local OpenAI-compatible llama-server endpoint (Hermes Agent runtime). Only localhost addresses are used, so titles never leave this computer. */
  ollamaUrl: string;
  /** The local GGUF model name used to translate titles. */
  translateModel: string;
  /** Generate automatic English captions for movies with whisper.cpp. */
  autoCaptions: boolean;
  /** Local whisper.cpp executable and a multilingual GGML model. Empty model disables generation. */
  whisperPath: string;
  captionModelPath: string;
  organizeShows: boolean;
  /** Upscale videos below the target resolution on the server's GPU with libplacebo before streaming. */
  upscale: boolean;
  /** Upscaling quality preset: balanced, sharp, cinematic, or anime. */
  upscalePreset: UpscalePreset;
  /** Maximum target height for GPU upscaling: 1080, 1440, or 2160. */
  upscaleTarget: UpscaleTarget;
  /** Blender, which turns .blend files into glTF for the 3D viewer. Empty means "look on PATH and where it installs". */
  blenderPath: string;
}

export function defaultHwAccel(platform: NodeJS.Platform = process.platform): HwAccel {
  return platform === 'darwin' ? 'videotoolbox' : 'nvenc';
}

export function hwAccelOptions(platform: NodeJS.Platform = process.platform): HwAccel[] {
  return platform === 'darwin'
    ? ['videotoolbox', 'none', 'nvenc', 'qsv', 'vaapi', 'amf']
    : ['nvenc', 'none', 'qsv', 'vaapi', 'amf', 'videotoolbox'];
}

/** Platform-preferred hardware encoder comes first: VideoToolbox on macOS, NVIDIA elsewhere. */
export const HW_ACCELS: HwAccel[] = hwAccelOptions();
export const UPSCALE_PRESETS: UpscalePreset[] = ['balanced', 'sharp', 'cinematic', 'anime'];
export const UPSCALE_TARGETS: UpscaleTarget[] = [1080, 1440, 2160];

const DEFAULTS: Config = {
  host: '0.0.0.0',
  port: 8420,
  ffmpegPath: '',
  ffprobePath: '',
  hwAccel: defaultHwAccel(),
  vaapiDevice: '/dev/dri/renderD128',
  maxTranscodes: 4,
  maxHlsCacheBytes: 4 * 1024 ** 3,
  scanIntervalMinutes: 60,
  scanOnlyWhenIdle: true,
  scanIdleMinutes: 5,
  autoUpdate: true,
  trustLocal: true,
  translateTitles: false,
  ollamaUrl: 'http://127.0.0.1:18434/v1',
  translateModel: 'gemma-4-E4B-it-Q4_K_M',
  autoCaptions: false,
  whisperPath: '',
  captionModelPath: '',
  organizeShows: false,
  upscale: false,
  upscalePreset: 'balanced',
  upscaleTarget: 1080,
  blenderPath: '',
};

/** Per-OS application data folder: %APPDATA%\Rubicon on Windows, XDG data dir elsewhere. */
export function defaultDataDir(): string {
  if (process.env.RUBICON_DATA_DIR) return path.resolve(process.env.RUBICON_DATA_DIR);
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return adoptLegacyDataDir(path.join(base, 'Rubicon'), path.join(base, 'OpenVideoStream'));
  }
  if (process.platform === 'darwin') {
    const base = path.join(os.homedir(), 'Library', 'Application Support');
    return adoptLegacyDataDir(path.join(base, 'Rubicon'), path.join(base, 'OpenVideoStream'));
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return adoptLegacyDataDir(path.join(xdg, 'rubicon'), path.join(xdg, 'open-video-stream'));
}

/**
 * The app used to be called Open Video Stream. Move its data folder to the new name the first
 * time Rubicon runs. If the move fails (an old copy still has files open), keep using the old one.
 */
export function adoptLegacyDataDir(dir: string, legacy: string): string {
  if (fs.existsSync(dir) || !fs.existsSync(legacy)) return dir;
  try {
    fs.renameSync(legacy, dir);
    return dir;
  } catch {
    return legacy;
  }
}

/** Ollama's address, the default before Rubicon moved to Hermes Agent's llama-server. */
const OLD_OLLAMA_URL = /^http:\/\/(127\.0\.0\.1|localhost):11434(\/v1)?\/?$/i;

export class ConfigStore {
  readonly dataDir: string;
  readonly file: string;
  config: Config;

  constructor(dataDir = defaultDataDir()) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    fs.mkdirSync(dataDir, { recursive: true });
    for (const sub of ['cache/thumbs', 'cache/subs', 'cache/posters', 'cache/photos', 'cache/models', 'cache/placebo']) {
      fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
    }
    this.config = this.load();
  }

  private load(): Config {
    let fromFile: Partial<Config> = {};
    if (fs.existsSync(this.file)) {
      try {
        fromFile = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (err) {
        throw new Error(`Could not read ${this.file}: ${(err as Error).message}`);
      }
    }
    if (fromFile.autoCaptions === undefined && typeof fromFile.captionModelPath === 'string' && fromFile.captionModelPath.trim()) {
      fromFile = { ...fromFile, autoCaptions: true };
    }
    // Titles used to be translated by Ollama, and its address was saved with every other default. Its model names
    // mean nothing to llama-server, so both settings go back to their defaults.
    if (typeof fromFile.ollamaUrl === 'string' && OLD_OLLAMA_URL.test(fromFile.ollamaUrl.trim())) {
      const { ollamaUrl: _url, translateModel: _model, ...rest } = fromFile;
      fromFile = rest;
    }
    const cfg = sanitize({ ...DEFAULTS, ...fromFile });
    if (!fs.existsSync(this.file)) this.write(cfg);
    // Environment variables win over the file but are never written back.
    const env = process.env;
    if (env.RUBICON_HOST) cfg.host = env.RUBICON_HOST;
    if (env.RUBICON_PORT) cfg.port = Number(env.RUBICON_PORT);
    if (env.RUBICON_FFMPEG) cfg.ffmpegPath = env.RUBICON_FFMPEG;
    if (env.RUBICON_FFPROBE) cfg.ffprobePath = env.RUBICON_FFPROBE;
    if (env.RUBICON_BLENDER) cfg.blenderPath = env.RUBICON_BLENDER;
    return cfg;
  }

  update(patch: Partial<Config>): Config {
    const merged: Partial<Config> = { ...patch };
    if ('captionModelPath' in patch && !('autoCaptions' in patch)) {
      merged.autoCaptions = Boolean(typeof patch.captionModelPath === 'string' && patch.captionModelPath.trim());
    }
    const next = sanitize({ ...this.config, ...merged });
    this.write(next);
    this.config = next;
    return next;
  }

  private write(cfg: Config) {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }

  path(...parts: string[]) {
    return path.join(this.dataDir, ...parts);
  }
}

function sanitize(c: Config): Config {
  const out = { ...c };
  if (!HW_ACCELS.includes(out.hwAccel)) out.hwAccel = DEFAULTS.hwAccel;
  out.port = clampInt(out.port, 1, 65535, DEFAULTS.port);
  out.maxTranscodes = clampInt(out.maxTranscodes, 1, 64, DEFAULTS.maxTranscodes);
  out.maxHlsCacheBytes = clampInt(out.maxHlsCacheBytes, 1024, 64 * 1024 ** 3, DEFAULTS.maxHlsCacheBytes);
  out.trustLocal = typeof out.trustLocal === 'boolean' ? out.trustLocal : DEFAULTS.trustLocal;
  out.autoUpdate = typeof out.autoUpdate === 'boolean' ? out.autoUpdate : DEFAULTS.autoUpdate;
  out.translateTitles = typeof out.translateTitles === 'boolean' ? out.translateTitles : DEFAULTS.translateTitles;
  out.autoCaptions = typeof out.autoCaptions === 'boolean' ? out.autoCaptions : DEFAULTS.autoCaptions;
  out.organizeShows = typeof out.organizeShows === 'boolean' ? out.organizeShows : DEFAULTS.organizeShows;
  out.upscale = typeof out.upscale === 'boolean' ? out.upscale : DEFAULTS.upscale;
  if (!UPSCALE_PRESETS.includes(out.upscalePreset)) out.upscalePreset = DEFAULTS.upscalePreset;
  const target = Number(out.upscaleTarget);
  out.upscaleTarget = UPSCALE_TARGETS.includes(target as UpscaleTarget) ? (target as UpscaleTarget) : DEFAULTS.upscaleTarget;
  out.scanIntervalMinutes = clampInt(out.scanIntervalMinutes, 0, 7 * 24 * 60, DEFAULTS.scanIntervalMinutes);
  out.scanOnlyWhenIdle = typeof out.scanOnlyWhenIdle === 'boolean' ? out.scanOnlyWhenIdle : DEFAULTS.scanOnlyWhenIdle;
  out.scanIdleMinutes = clampInt(out.scanIdleMinutes, 1, 240, DEFAULTS.scanIdleMinutes);
  for (const k of ['host', 'ffmpegPath', 'ffprobePath', 'vaapiDevice', 'whisperPath', 'captionModelPath', 'blenderPath'] as const) {
    out[k] = typeof out[k] === 'string' ? out[k] : DEFAULTS[k];
  }
  for (const k of ['ollamaUrl', 'translateModel'] as const) {
    out[k] = typeof out[k] === 'string' && out[k].trim() ? out[k].trim() : DEFAULTS[k];
  }
  return out;
}

function clampInt(v: unknown, min: number, max: number, fallback: number) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
