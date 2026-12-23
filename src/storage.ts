import { execFile } from 'node:child_process';
import { opendir, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './http.ts';

const run = promisify(execFile);
const compareNames = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
const visible = (name: string) => !name.startsWith('.') && !name.startsWith('$');

export function storagePath(value: unknown, platform = process.platform): string {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input || input.includes('\0')) throw new HttpError(400, 'Enter a full server folder path.');
  const windows = platform === 'win32';
  const format = windows ? path.win32 : path.posix;
  if (windows) {
    let native = input.replaceAll('/', '\\');
    if (/^[a-z]:$/i.test(native)) native += '\\';
    // Accept drive paths and SMB shares. Win32 also treats device namespaces as absolute.
    const unc = /^\\\\([\w.-]+)\\([^\\:*?"<>|]+)(?:\\|$)/.exec(native);
    const share = unc?.[2].toLowerCase();
    const smb = unc && unc[1] !== '.' && unc[1] !== '..' && share !== '.' && share !== '..' && share !== 'pipe' && share !== 'ipc$';
    if (!/^[a-z]:\\/i.test(native) && !smb) {
      throw new HttpError(400, 'Enter a drive path such as D:\\Media or a share such as \\\\NAS\\Media.');
    }
    return format.resolve(native);
  }
  if (!format.isAbsolute(input)) throw new HttpError(400, 'Enter a full server folder path such as /mnt/media.');
  return format.resolve(input);
}

export function storageKey(folder: string, platform = process.platform) {
  return platform === 'win32' || platform === 'darwin' ? folder.toLowerCase() : folder;
}

/** Resolves symlinks for a validated storage path, falling back to `storagePath(p)` if `realpath` fails. */
export async function resolveRealPath(p: string): Promise<string> {
  const normalized = storagePath(p);
  try {
    return await realpath(normalized);
  } catch {
    return normalized;
  }
}

export async function systemLocations() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let drives: string[];
    try {
      // Enumerate letters without opening each disk or waiting for disconnected shares.
      const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', '[IO.Directory]::GetLogicalDrives()'], {
        windowsHide: true, timeout: 4000,
      });
      drives = stdout.split(/\r?\n/).filter((line) => /^[a-z]:\\$/i.test(line));
    } catch {
      drives = /^[a-z]:$/i.test(process.env.SystemDrive ?? '') ? [`${process.env.SystemDrive}\\`] : [];
    }
    return drives.sort(compareNames).map((root) => ({ name: root, path: root }));
  }
  if (process.platform === 'darwin') {
    const candidates = [
      { name: 'Home', path: os.homedir() },
      { name: 'Volumes', path: '/Volumes' },
      { name: 'Filesystem', path: '/' },
    ];
    const existing = await Promise.all(candidates.map(async (entry) => {
      const info = await stat(entry.path).catch(() => null);
      return info?.isDirectory() ? entry : null;
    }));
    return existing.filter((entry) => entry !== null);
  }
  const candidates = ['/mnt', '/media', '/run/media'];
  const mounted = await Promise.all(candidates.map(async (folder) => {
    const info = await stat(folder).catch(() => null);
    return info?.isDirectory() ? { name: folder, path: folder } : null;
  }));
  return [{ name: 'Filesystem', path: '/' }, ...mounted.filter((folder) => folder !== null)];
}

export async function listFolder(folder: string, includeFiles: boolean) {
  const abs = storagePath(folder);
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => {
    throw new HttpError(400, 'Rubicon cannot open that folder. Check that it is connected and accessible to the server.');
  });
  const dirs = [];
  const files = [];
  for (const entry of entries) {
    if (!visible(entry.name)) continue;
    const item = { name: entry.name, path: path.join(abs, entry.name) };
    if (entry.isDirectory() || entry.isSymbolicLink()) dirs.push(item);
    else if (includeFiles && entry.isFile()) files.push(item);
  }
  const byName = (a: { name: string }, b: { name: string }) => compareNames(a.name, b.name);
  const parent = path.dirname(abs);
  return {
    path: abs,
    parent: parent === abs ? (process.platform === 'win32' ? '' : null) : parent,
    dirs: dirs.sort(byName),
    ...(includeFiles ? { files: files.sort(byName) } : {}),
  };
}

const MAX_RESULTS = 100;
const MAX_ENTRIES = 25_000;
const SEARCH_MS = 4000;

export async function searchFolder(
  folder: string,
  query: string,
  filter: string,
  signal: AbortSignal,
  enter?: (dirPath: string) => boolean,
) {
  const root = storagePath(folder);
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term || term.length > 200) throw new HttpError(400, 'Enter a name between 1 and 200 characters.');
  if (!['all', 'folder', 'file'].includes(filter)) throw new HttpError(400, 'Choose files, folders, or both.');
  if (enter) {
    const realRoot = await realpath(root).catch(() => root);
    if (!enter(root) || (realRoot !== root && !enter(realRoot))) {
      return { matches: [], limited: false, skipped: false };
    }
  }
  const matches: { name: string; path: string; parent: string; relative: string; kind: 'file' | 'folder' }[] = [];
  const queue = [root];
  const deadline = Date.now() + SEARCH_MS;
  let scanned = 0;
  let skipped = false;
  // Breadth-first, with bounded work and no traversal through symlinks or junctions.
  for (const parent of queue) {
    if (signal.aborted || Date.now() >= deadline) return { matches, limited: true, skipped };
    try {
      const entries = await opendir(parent);
      for await (const entry of entries) {
        if (++scanned > MAX_ENTRIES || signal.aborted || Date.now() >= deadline) {
          return { matches, limited: true, skipped };
        }
        if (!visible(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        const location = path.join(parent, entry.name);
        const kind = entry.isDirectory() ? 'folder' : 'file';
        if (kind === 'folder') {
          if (enter) {
            if (!enter(location)) continue;
            const realDir = await realpath(location).catch(() => location);
            if (realDir !== location && !enter(realDir)) continue;
          }
          queue.push(location);
        } else if (enter && !enter(location)) {
          continue;
        }
        if ((filter === 'all' || filter === kind) && entry.name.normalize('NFC').toLowerCase().includes(term)) {
          if (matches.length === MAX_RESULTS) return { matches, limited: true, skipped };
          matches.push({ name: entry.name, path: location, parent, relative: path.relative(root, location), kind });
        }
      }
    } catch {
      if (parent === root) throw new HttpError(400, 'Rubicon cannot search that folder.');
      skipped = true;
    }
  }
  return { matches, limited: false, skipped };
}

export async function checkFolder(folder: string) {
  try {
    const dir = await opendir(folder);
    await dir.close();
  } catch {
    throw new HttpError(400, 'Rubicon cannot open that folder. Check that it is connected and accessible to the server.');
  }
}
