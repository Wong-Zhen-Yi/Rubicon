import { array, number, object, oneOf, type Infer } from './schema.ts';

// Events on GET /api/events. `ready` and `watch` carry IDs and numbers only, never a title, name or path.
// Times are the server's clock, in seconds. Each event's id is such a time too: a client that reconnects with
// it (Last-Event-ID, or ?since=) is sent what changed in between.

/** One item's watch state. */
const watchState = object({
  itemId: number,
  /** Where the player has got to, in seconds. */
  position: number,
  /** Where pressing Play should start, in seconds: 0 once watched. */
  resume: number,
  watched: oneOf(0, 1),
  updatedAt: number,
});

/** `ready`: the stream is open. */
export const ready = object({ at: number });
/** `watch`: these items' watch state changed, on any device. */
export const watch = object({ items: array(watchState) });

export type WatchState = Infer<typeof watchState>;
