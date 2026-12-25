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
