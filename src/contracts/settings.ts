import { array, boolean, nullable, number, object, oneOf, string, type Infer } from './schema.ts';

const hwAccel = oneOf('none', 'nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox');

export const config = object({
  host: string,
  port: number,
  ffmpegPath: string,
  ffprobePath: string,
  hwAccel,
  vaapiDevice: string,
  maxTranscodes: number,
  maxHlsCacheBytes: number,
  scanIntervalMinutes: number,
  trustLocal: boolean,
  translateTitles: boolean,
  ollamaUrl: string,
  translateModel: string,
  upscale: boolean,
});

export const upscaleStatus = object({
  enabled: boolean,
  available: boolean,
  reason: nullable(string),
});

export const settingsResponse = object({
  config,
  configFile: string,
  dataDir: string,
  platform: string,
  node: string,
  ffmpegResolved: object({ ffmpeg: string, ffprobe: string }),
  versions: object({ ffmpeg: nullable(string), ffprobe: nullable(string) }),
  activeTranscodes: number,
  hwAccelOptions: array(hwAccel),
  hwAccelActive: hwAccel,
  upscale: object({ available: boolean, reason: nullable(string) }),
  canChangePrograms: boolean,
  commit: nullable(string),
  autoUpdate: boolean,
});

export const settingsUpdated = object({ config });

export type SettingsResponse = Infer<typeof settingsResponse>;
export type UpscaleStatusResponse = Infer<typeof upscaleStatus>;
