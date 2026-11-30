import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type HwAccel = 'none' | 'nvenc' | 'qsv' | 'vaapi' | 'amf' | 'videotoolbox';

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
  /** Minutes between automatic library scans. 0 disables them. */
  scanIntervalMinutes: number;
  /**
   * Trust browsers on this computer (localhost or its own IP addresses) without pairing. Turn it off if a
   * reverse proxy on the same computer forwards requests from elsewhere.
   */
  trustLocal: boolean;
}

export const HW_ACCELS: HwAccel[] = ['none', 'nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox'];

const DEFAULTS: Config = {
  host: '0.0.0.0',
  port: 8420,
  ffmpegPath: '',
  ffprobePath: '',
  hwAccel: 'none',
  vaapiDevice: '/dev/dri/renderD128',
  maxTranscodes: 4,
  scanIntervalMinutes: 60,
  trustLocal: true,
};

/** Per-OS application data folder: %APPDATA%\OpenVideoStream on Windows, XDG data dir elsewhere. */
export function defaultDataDir(): string {
  if (process.env.OVS_DATA_DIR) return path.resolve(process.env.OVS_DATA_DIR);
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'OpenVideoStream');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'OpenVideoStream');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'open-video-stream');
}

export class ConfigStore {
  readonly dataDir: string;
  readonly file: string;
  config: Config;

  constructor(dataDir = defaultDataDir()) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    fs.mkdirSync(dataDir, { recursive: true });
    for (const sub of ['cache/thumbs', 'cache/subs']) {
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
    const cfg = sanitize({ ...DEFAULTS, ...fromFile });
    if (!fs.existsSync(this.file)) this.write(cfg);
    // Environment variables win over the file but are never written back.
    const env = process.env;
    if (env.OVS_HOST) cfg.host = env.OVS_HOST;
    if (env.OVS_PORT) cfg.port = Number(env.OVS_PORT);
    if (env.OVS_FFMPEG) cfg.ffmpegPath = env.OVS_FFMPEG;
    if (env.OVS_FFPROBE) cfg.ffprobePath = env.OVS_FFPROBE;
    return cfg;
  }

  update(patch: Partial<Config>): Config {
    const next = sanitize({ ...this.config, ...patch });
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
  if (!HW_ACCELS.includes(out.hwAccel)) out.hwAccel = 'none';
  out.port = clampInt(out.port, 1, 65535, DEFAULTS.port);
  out.maxTranscodes = clampInt(out.maxTranscodes, 1, 64, DEFAULTS.maxTranscodes);
  out.trustLocal = typeof out.trustLocal === 'boolean' ? out.trustLocal : DEFAULTS.trustLocal;
  out.scanIntervalMinutes = clampInt(out.scanIntervalMinutes, 0, 7 * 24 * 60, DEFAULTS.scanIntervalMinutes);
  for (const k of ['host', 'ffmpegPath', 'ffprobePath', 'vaapiDevice'] as const) {
    out[k] = typeof out[k] === 'string' ? out[k] : DEFAULTS[k];
  }
  return out;
}

function clampInt(v: unknown, min: number, max: number, fallback: number) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
