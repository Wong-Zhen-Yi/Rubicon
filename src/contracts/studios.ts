// Contracts for Rubicon Studios (3D Studio, Photo Studio, Video Studio) and Compute Link routes.
import { anything, array, boolean, nullable, number, object, optional, string } from './schema.ts';

export const studio3dStatus = object({
  bobAvailable: boolean,
  blenderAvailable: boolean,
  presets: array(string),
  materials: array(string),
  shaders: array(string),
  spec: string,
});

export const studio3dProjects = object({
  projects: array(anything),
});

export const studio3dCreateRequest = object({
  name: optional(string),
  preset: optional(string),
});

export const studio3dProjectDetail = object({
  scene: anything,
  pipe: string,
  canUndo: boolean,
  canRedo: boolean,
});

export const photoStudioStatus = object({
  available: boolean,
  presets: array(string),
  formats: array(string),
});

export const photoStudioLibraryItem = object({
  id: number,
  name: string,
  width: nullable(number),
  height: nullable(number),
  format: string,
  full: string,
  thumb: string,
});

export const videoStudioStatus = object({
  present: boolean,
  installed: boolean,
  built: boolean,
  running: boolean,
  port: nullable(number),
  url: nullable(string),
  mcpUrl: nullable(string),
  mcpToken: nullable(string),
  error: nullable(string),
});

export const obsStudioStatus = object({
  available: boolean,
  ffmpegAvailable: boolean,
  local: boolean,
  activeCollectionId: string,
  activeProfileId: string,
  studioMode: boolean,
  transitions: array(string),
  sourceTypes: array(string),
  filterTypes: array(string),
  recordFormats: array(string),
  collectionCount: number,
  profileCount: number,
  recordingCount: number,
  broadcast: anything,
  state: anything,
});

export const obsStudioCollections = object({
  collections: array(anything),
});

export const obsStudioCreateCollectionRequest = object({
  name: optional(string),
  template: optional(string),
  duplicateFromId: optional(string),
});

export const obsStudioCollectionDetail = object({
  collection: anything,
  canUndo: boolean,
  canRedo: boolean,
});

export const obsStudioProfiles = object({
  profiles: array(anything),
});

export const obsStudioRecordings = object({
  recordings: array(anything),
});

export const obsStudioAssets = object({
  assets: array(anything),
});

export const computeSettings = object({
  trustTailnet: boolean,
  trustTailnetSaved: boolean,
  trustTailnetEnv: boolean,
  defaultOffloadPeerId: nullable(string),
  selfTailscaleIps: array(string),
  computerLinkAvailable: boolean,
  tailscaleAvailable: boolean,
  localEngines: object({
    bob: boolean,
    blender: boolean,
  }),
});

export const computeStatus = object({
  trustTailnet: boolean,
  trustTailnetSaved: boolean,
  trustTailnetEnv: boolean,
  defaultOffloadPeerId: nullable(string),
  selfTailscaleIps: array(string),
  computerLinkAvailable: boolean,
  tailscaleAvailable: boolean,
  localEngines: object({
    bob: boolean,
    blender: boolean,
  }),
  peers: array(anything),
  jobs: array(anything),
});

export const computeSettingsRequest = object({
  trustTailnet: optional(boolean),
  defaultOffloadPeerId: optional(nullable(string)),
});

export const computeJobs = object({
  jobs: array(anything),
});

export const jobQueueStatus = object({
  memory: object({
    totalMb: number,
    availableMb: number,
    freeMb: number,
    usedPct: number,
    swapTotalMb: number,
    swapFreeMb: number,
    hasSwap: boolean,
    cpus: number,
    source: string,
  }),
  limits: object({
    reserveMb: number,
    maxLocalHeavy: number,
    maxLocalLight: number,
    maxOffloadPerDevice: number,
    maxTotalConcurrent: number,
    maxQueued: number,
    maxHistory: number,
    pollMs: number,
    memoryWaitTimeoutMs: number,
    defaultTimeoutMs: number,
  }),
  active: object({
    total: number,
    localLight: number,
    localHeavy: number,
    offload: number,
    byDevice: anything,
    committedLocalMb: number,
  }),
  queued: number,
  underMemoryPressure: boolean,
  jobs: array(anything),
});
