// What the server and its clients agree on: the JSON each playback and pairing route takes and returns.
// src/api.ts registers these routes through this table, so a route that drifts from it fails.
import * as catalog from './catalog.ts';
import * as lock from './lock.ts';
import * as pairing from './pairing.ts';
import * as playback from './playback.ts';
import * as settings from './settings.ts';
import * as studios from './studios.ts';
import { ContractError, object, optional, string, type Infer, type Schema } from './schema.ts';

export { ContractError } from './schema.ts';
export type * from './catalog.ts';
export type * from './events.ts';
export type * from './lock.ts';
export type * from './pairing.ts';
export type * from './playback.ts';
export type * from './settings.ts';
export type * from './studios.ts';

/** What any route sends when it fails. The message can be shown to people. */
export const errorResponse = object({ error: string, code: optional(string) });

export interface Contract {
  /** The JSON body, for routes that read one. */
  request?: Schema<any>;
  response: Schema<any>;
}

export const api = {
  // Pairing and devices
  'GET /api/me': { response: pairing.me },
  'POST /api/pair': { request: pairing.pairRequest, response: pairing.webPairingCode },
  'GET /api/pair/:code': { response: pairing.pairingStatus },
  'DELETE /api/pair/:code': { response: pairing.ok },
  'POST /api/pair/redeem': { request: pairing.redeemRequest, response: pairing.redeemed },
  'GET /api/devices': { response: pairing.devices },
  'PUT /api/devices/:id': { request: pairing.devicePermission, response: pairing.ok },
  'DELETE /api/devices/:id': { response: pairing.ok },
  'POST /api/devices/forget': { response: pairing.ok },
  'POST /api/control/pair': { request: pairing.pairRequest, response: pairing.trayPairingCode },
  'GET /api/control/pair/:code': { response: pairing.pairingStatus },
  'DELETE /api/control/pair/:code': { response: pairing.ok },
  // Playback
  'POST /api/items/:id/play': { request: playback.playRequest, response: playback.playSession },
  'GET /api/play/:sid/status': { response: playback.playStatus },
  'DELETE /api/play/:sid': { response: pairing.ok },
  'GET /api/items/:id/plan': { response: playback.plan },
  'DELETE /api/hls/:sid': { response: pairing.ok },
  // Watch state
  'POST /api/items/:id/progress': { request: playback.progressRequest, response: playback.progress },
  'POST /api/items/:id/watched': { request: playback.watchedRequest, response: playback.watched },
  'POST /api/series/:id/watched': { request: playback.seriesWatchedRequest, response: playback.seriesWatched },
  // Catalog and scans
  'GET /api/libraries': { response: catalog.libraries },
  'GET /api/libraries/:id': { response: catalog.libraryBrowse },
  'PUT /api/libraries/:id/hidden': { request: catalog.libraryHiddenRequest, response: pairing.ok },
  'GET /api/libraries/:id/photos': { response: catalog.allPhotosPage },
  'GET /api/albums/:id': { response: catalog.albumPage },
  'PUT /api/albums/:id/cover': { request: catalog.albumCoverRequest, response: pairing.ok },
  'PUT /api/albums/:id/pin': { request: catalog.albumPinRequest, response: pairing.ok },
  'PUT /api/albums/:id/tags': { request: catalog.albumTagsRequest, response: catalog.albumTagsResponse },
  'PUT /api/albums/:id/hidden': { request: catalog.albumHiddenRequest, response: pairing.ok },
  'GET /api/photos/:id': { response: catalog.photoDetail },
  'GET /api/libraries/:id/models': { response: catalog.allModelsPage },
  'GET /api/models/:id': { response: catalog.modelDetail },
  'GET /api/series/:id': { response: catalog.seriesDetail },
  'GET /api/items/:id': { response: catalog.itemDetail },
  'GET /api/home': { response: catalog.home },
  'GET /api/search': { response: catalog.searchResult },
  'GET /api/scan': { response: catalog.scanStatus },
  'POST /api/scan': { response: catalog.scanStatus },
  'POST /api/libraries/:id/scan': { response: catalog.scanStatus },
  // Folders locked with a PIN
  'GET /api/lock': { response: lock.lockStatus },
  'POST /api/lock/unlock': { request: lock.unlockRequest, response: lock.unlocked },
  'POST /api/lock/lock': { request: lock.lockRequest, response: pairing.ok },
  'POST /api/lock/folders': { request: lock.addLockRequest, response: lock.lockedFolder },
  'PUT /api/lock/folders/:id': { request: lock.changePinRequest, response: pairing.ok },
  'DELETE /api/lock/folders/:id': { response: pairing.ok },
  'POST /api/lock/reset': { request: lock.resetRequest, response: lock.resetResult },
  // Settings
  'GET /api/upscale': { response: settings.upscaleStatus },
  'GET /api/settings': { response: settings.settingsResponse },
  'PUT /api/settings': { response: settings.settingsUpdated },
  'GET /api/captions/setup': { response: settings.captionSetupStatus },
  'POST /api/captions/setup': { response: settings.captionSetupStatus },
  'GET /api/translate/models': { response: settings.localModels },
  'GET /api/updates': { response: settings.updateStatus },
  'PUT /api/updates': { request: settings.updatePreference, response: settings.updateStatus },
  'POST /api/updates/check': { response: settings.updateStatus },
  'GET /api/fs': { response: settings.folder },
  'GET /api/fs/locations': { response: settings.locations },
  'GET /api/fs/search': { response: settings.fileMatches },
  'GET /api/fs/mounts': { response: settings.mounts },
  'POST /api/fs/mounts': { request: settings.mountRequest, response: settings.mount },
  'DELETE /api/fs/mounts/:id': { response: pairing.ok },
  // Studios and Compute Link
  'GET /api/studio/3d/status': { response: studios.studio3dStatus },
  'GET /api/studio/3d/projects': { response: studios.studio3dProjects },
  'POST /api/studio/3d/projects': { request: studios.studio3dCreateRequest, response: studios.studio3dProjectDetail },
  'GET /api/studio/3d/projects/:id': { response: studios.studio3dProjectDetail },
  'DELETE /api/studio/3d/projects/:id': { response: pairing.ok },
  'GET /api/studio/photo/status': { response: studios.photoStudioStatus },
  'GET /api/studio/photo/library/:id': { response: studios.photoStudioLibraryItem },
  'GET /api/studio/video/status': { response: studios.videoStudioStatus },
  'GET /api/studio/obs/status': { response: studios.obsStudioStatus },
  'GET /api/studio/obs/collections': { response: studios.obsStudioCollections },
  'POST /api/studio/obs/collections': { request: studios.obsStudioCreateCollectionRequest, response: studios.obsStudioCollectionDetail },
  'GET /api/studio/obs/collections/:id': { response: studios.obsStudioCollectionDetail },
  'DELETE /api/studio/obs/collections/:id': { response: pairing.ok },
  'GET /api/studio/obs/profiles': { response: studios.obsStudioProfiles },
  'DELETE /api/studio/obs/profiles/:id': { response: pairing.ok },
  'GET /api/studio/obs/recordings': { response: studios.obsStudioRecordings },
  'DELETE /api/studio/obs/recordings/:id': { response: pairing.ok },
  'GET /api/studio/obs/assets': { response: studios.obsStudioAssets },
  'GET /api/compute/status': { response: studios.computeStatus },
  'PUT /api/compute/settings': { request: studios.computeSettingsRequest, response: studios.computeSettings },
  'GET /api/compute/jobs': { response: studios.computeJobs },
  'GET /api/jobs': { response: studios.jobQueueStatus },
} satisfies Record<string, Contract>;

export type RouteKey = keyof typeof api;
export type RequestOf<K extends RouteKey> = (typeof api)[K] extends { request: infer S } ? Infer<S> : never;
export type ResponseOf<K extends RouteKey> = Infer<(typeof api)[K]['response']>;

/** What the client sent, checked and cleaned up. Throws a ContractError. */
export function readRequest<K extends RouteKey>(key: K, body: unknown): RequestOf<K> {
  const contract: Contract = api[key];
  if (!contract.request) throw new Error(`${key} takes no body.`);
  return contract.request.check(body, '') as RequestOf<K>;
}

/** Checks an answer before it is sent, and returns it unchanged. Throws a ContractError. */
export function checkResponse<K extends RouteKey>(key: K, value: ResponseOf<K>): ResponseOf<K> {
  try {
    (api[key] as Contract).response.check(value, '');
  } catch (err) {
    if (err instanceof ContractError) err.message = `${key} broke its contract: ${err.message}`;
    throw err;
  }
  return value;
}
