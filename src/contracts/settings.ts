import { anything, array, body, boolean, nullable, number, object, oneOf, optional, string, type Infer } from './schema.ts';

const hwAccel = oneOf('none', 'nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox');
const upscalePreset = oneOf('balanced', 'sharp', 'cinematic', 'anime');
const upscaleTarget = oneOf(1080, 1440, 2160);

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
  scanOnlyWhenIdle: boolean,
  scanIdleMinutes: number,
  autoUpdate: boolean,
  trustLocal: boolean,
  translateTitles: boolean,
  ollamaUrl: string,
  translateModel: string,
  autoCaptions: boolean,
  whisperPath: string,
  captionModelPath: string,
  organizeShows: boolean,
  upscale: boolean,
  upscalePreset,
  upscaleTarget,
  blenderPath: string,
});

export const upscaleStatus = object({
  enabled: boolean,
  available: boolean,
  reason: nullable(string),
  shaders: optional(boolean),
  preset: optional(upscalePreset),
  target: optional(upscaleTarget),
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
  upscale: object({ available: boolean, reason: nullable(string), shaders: optional(boolean) }),
  canChangePrograms: boolean,
  commit: nullable(string),
  autoUpdate: boolean,
});

export const settingsUpdated = object({ config });

export const captionSetupStatus = object({
  phase: oneOf('idle', 'installing', 'ready', 'failed'),
  enabled: boolean,
  message: nullable(string),
  whisperPath: string,
  captionModelPath: string,
});
export type CaptionSetupStatus = Infer<typeof captionSetupStatus>;

export const updatePreference = body({ automatic: boolean });
export const updateStatus = object({
  available: boolean,
  automatic: boolean,
  commit: nullable(string),
  target: nullable(string),
  phase: oneOf('ready', 'checking', 'current', 'waiting', 'installing', 'restarting', 'blocked', 'failed'),
  checkedAt: nullable(number),
});

const location = object({ name: string, path: string });
export const mount = object({ id: number, path: string });
export const mountRequest = body({ path: string });
export const mounts = array(mount);
export const locations = object({ platform: string, roots: array(location), mounts });
export const folder = object({ path: string, parent: nullable(string), dirs: array(location), files: optional(array(location)), skipped: optional(boolean) });
export const fileMatches = object({
  matches: array(object({ name: string, path: string, parent: string, relative: string, kind: oneOf('file', 'folder') })),
  limited: boolean,
  skipped: boolean,
});

export const localModels = object({ models: array(string) });
export type LocalModelsResponse = Infer<typeof localModels>;

export const tailscaleStatus = object({
  installed: boolean,
  running: boolean,
  enabled: boolean,
  localOnly: boolean,
  tailnetName: nullable(string),
  selfName: string,
  selfDnsName: nullable(string),
  selfIps: array(string),
  trustTailnet: boolean,
  trustTailnetSaved: boolean,
  trustTailnetEnv: boolean,
  syncDrives: boolean,
  peerPort: number,
  lastSyncedAt: nullable(string),
  peers: array(anything),
  syncedDrives: array(anything),
});
export const tailscaleDrives = object({ drives: array(anything) });

export type SettingsResponse = Infer<typeof settingsResponse>;
export type UpscaleStatusResponse = Infer<typeof upscaleStatus>;
