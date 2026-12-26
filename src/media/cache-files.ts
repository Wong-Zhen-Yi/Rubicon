import fs from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';

/** Entries looked at before other requests get a turn. */
const BATCH = 500;
/** Names read from a folder at once. Small reads make listing a full cache slower. */
const LISTED = 2000;

/** A long list in pieces, letting other requests in between them. */
export async function* batches<T>(list: T[]): AsyncGenerator<T[]> {
  for (let i = 0; i < list.length; i += BATCH) {
    if (i) await nextTurn();
    yield list.slice(i, i + BATCH);
  }
}

/**
 * The names in a cache folder, in batches. The whole folder is listed first, so whatever the database is asked about
 * a batch is newer than the listing: a file made for an item added in between can't look like a leftover.
 */
export async function* cacheFileBatches(dir: string): AsyncGenerator<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of await fs.promises.opendir(dir, { bufferSize: LISTED })) names.push(entry.name);
  } catch {
    return;
  }
  yield* batches(names);
}

/** The ids in these file names, which are the first group of `pattern`. */
export function idsIn(names: string[], pattern: RegExp): Set<number> {
  const ids = new Set<number>();
  for (const name of names) {
    const m = name.match(pattern);
    if (m) ids.add(Number(m[1]));
  }
  return ids;
}
