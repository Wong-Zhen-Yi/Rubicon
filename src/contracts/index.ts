import { array, boolean, nullable, number, object, oneOf, optional, string, type Infer, type Schema } from './schema.ts';

export { ContractError } from './schema.ts';
export const errorResponse = object({ error: string, code: optional(string) });

export interface Contract {
  request?: Schema<unknown>;
  response: Schema<unknown>;
}

const ok = object({ ok: oneOf(true) });
const kind = oneOf('movie', 'tv');
const library = object({ id: number, name: string, kind, root: string });
const item = object({
  id: number, kind, title: string, year: nullable(number), series: nullable(string), show: nullable(string),
  season: nullable(number), episode: nullable(number), position: number, duration: number, watched: boolean,
});
const device = object({ id: number, name: string, added: number, expires: number });
const lockedFolder = object({ id: number, name: string });

export const api = {
  'GET /api/me': { response: object({ local: boolean, paired: boolean }) },
  'POST /api/pair': { response: object({
    expires: number, links: array(object({ url: string, label: string, qr: string })),
  }) },
  'POST /api/pair/redeem': { request: object({ code: string, name: string }), response: ok },
  'GET /api/devices': { response: object({ devices: array(device) }) },
  'DELETE /api/devices/:id': { response: ok },
  'GET /api/libraries': { response: object({ libraries: array(library) }) },
  'POST /api/libraries': { request: object({ name: string, kind, root: string }), response: object({ id: number }) },
  'DELETE /api/libraries/:id': { response: ok },
  'POST /api/libraries/:id/scan': { request: object({ allowEmpty: optional(boolean) }), response: ok },
  'GET /api/browse': { response: object({ items: array(item), resume: array(item), more: boolean }) },
  'GET /api/items/:id': { response: item },
  'GET /api/series/:id': { response: object({ title: string, year: nullable(number), episodes: array(item) }) },
  'POST /api/items/:id/play': {
    request: object({ start: optional(number), audio: optional(number), convert: optional(boolean) }),
    response: object({
      id: string, mode: oneOf('direct', 'remux', 'transcode'), duration: number, offset: number, selected: nullable(number),
      audio: array(object({ id: number, label: string })),
      subtitles: array(object({ key: string, label: string, language: string, forced: boolean })),
    }),
  },
  'DELETE /api/play/:sid': { response: ok },
  'POST /api/items/:id/progress': {
    request: object({ position: number, duration: number, finished: boolean }), response: ok,
  },
  'PUT /api/items/:id/watched': { request: object({ watched: boolean }), response: ok },
  'GET /api/lock': { response: object({ hidden: boolean, unlocked: array(lockedFolder) }) },
  'POST /api/lock/unlock': { request: object({ pin: string }), response: ok },
  'POST /api/lock/lock': { response: ok },
  'POST /api/lock/folders': {
    request: object({ item: optional(number), library: optional(number), pin: string }), response: ok,
  },
  'DELETE /api/lock/folders/:id': { response: ok },
  'POST /api/lock/reset': { request: object({ path: string }), response: ok },
} satisfies Record<string, Contract>;

export type RouteKey = keyof typeof api;
export type RequestOf<K extends RouteKey> = (typeof api)[K] extends { request: infer S } ? Infer<S> : undefined;
export type ResponseOf<K extends RouteKey> = Infer<(typeof api)[K]['response']>;
