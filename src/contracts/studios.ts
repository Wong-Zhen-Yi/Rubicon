// Contracts for Rubicon Studios (3D Studio, Photo Studio, Video Studio, Broadcast Studio).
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
  native: boolean,
  available: boolean,
  ffmpegAvailable: boolean,
  projectCount: number,
  exportPresets: array(string),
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
