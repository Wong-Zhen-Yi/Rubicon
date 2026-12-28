import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

type Entry = Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>;

type Directory = { entries: Entry[]; unreadable: string[] };

export function canRetryDirectoryRead(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== 'EMFILE' && code !== 'ENFILE' && code !== 'ENOMEM';
}

/** Use native directory entries where available. A failed metadata lookup should not discard the whole listing. */
export async function readDirectory(folder: string, keepGoing = () => true): Promise<Directory> {
  try {
    return { entries: await fs.readdir(folder, { withFileTypes: true }), unreadable: [] };
  } catch (error) {
    if (!canRetryDirectoryRead(error)) throw error;
    if ((error as NodeJS.ErrnoException).syscall !== 'lstat') {
      // The streaming and bulk directory APIs have different implementations on Windows.
      try {
        const entries: Entry[] = [];
        for await (const entry of await fs.opendir(folder)) {
          if (!keepGoing()) break;
          entries.push(entry);
        }
        return { entries, unreadable: [] };
      } catch (retryError) {
        if (!canRetryDirectoryRead(retryError)) throw retryError;
        if ((retryError as NodeJS.ErrnoException).syscall !== 'lstat') throw error;
      }
    }
  }

  const entries: Entry[] = [];
  const unreadable: string[] = [];
  for (const name of await fs.readdir(folder)) {
    if (!keepGoing()) break;
    try {
      const stat = await fs.lstat(path.join(folder, name));
      entries.push({ name, isDirectory: () => stat.isDirectory(), isFile: () => stat.isFile(), isSymbolicLink: () => stat.isSymbolicLink() });
    } catch (error) {
      if (!canRetryDirectoryRead(error)) throw error;
      unreadable.push(name);
    }
  }
  return { entries, unreadable };
}
