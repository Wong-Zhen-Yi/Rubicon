// Where Rubicon's tools keep their working files: browser profiles, converted models, and pictures nobody gave a path
// for. Many Linux systems hold /tmp in memory and cap it per user, so files left there take RAM away from everything
// else, and a full /tmp stops every program. There these files go on the disk instead, and whatever a killed process
// left behind is removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;
const HOUR = 3_600_000;
/** Pictures stay long enough to be looked at, linked and compared. */
const RESULT_MS = 3 * 24 * HOUR;
/** A folder whose process has ended is kept this long, in case that process is only just starting. */
const ORPHAN_MS = HOUR;

function inMemory(dir: string): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const { type } = fs.statfsSync(dir);
    return type === TMPFS_MAGIC || type === RAMFS_MAGIC;
  } catch {
    return false;
  }
}

/** A folder only this user can use, or null. In a shared folder somebody else may have made one with the same name. */
function ownFolder(base: string): string | null {
  const uid = process.getuid?.();
  const dir = path.join(base, uid === undefined ? 'rubicon-work' : `rubicon-work-${uid}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077) !== 0))) return null;
    fs.accessSync(dir, fs.constants.W_OK);
    return dir;
  } catch {
    return null;
  }
}

/** The folder for working files. `temp` and `disk` are for tests. */
export function chooseWorkRoot(temp = os.tmpdir(), disk = '/var/tmp', held = inMemory): string {
  const bases = held(temp) && !held(disk) ? [disk, temp] : [temp];
  for (const base of bases) {
    const dir = ownFolder(base);
    if (dir) return dir;
  }
  return temp;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Removes working folders whose process has ended, and old results. Only names made by `makeWorkDir` are touched. */
export async function sweepWorkRoot(root: string, now = Date.now(), isAlive = alive): Promise<number> {
  let removed = 0;
  for (const name of await fs.promises.readdir(root).catch(() => [] as string[])) {
    const m = /^(work|result)-(\d+)-[a-z-]+-[A-Za-z0-9]{6}$/.exec(name);
    if (!m) continue;
    const dir = path.join(root, name);
    const st = await fs.promises.lstat(dir).catch(() => null);
    if (!st?.isDirectory()) continue;
    const age = now - st.mtimeMs;
    if (m[1] === 'work' ? isAlive(Number(m[2])) || age < ORPHAN_MS : age < RESULT_MS) continue;
    await fs.promises.rm(dir, { recursive: true, force: true }).then(() => { removed++; }, () => {});
  }
  return removed;
}

let root: string | null = null;

/**
 * A new folder. `work` is for files its maker deletes when it is done; `result` is for files handed to the caller,
 * which are kept for three days.
 */
export async function makeWorkDir(kind: 'work' | 'result', name: string): Promise<string> {
  if (!root || !fs.existsSync(root)) {
    root = chooseWorkRoot();
    if (root !== os.tmpdir()) void sweepWorkRoot(root);
  }
  return fs.promises.mkdtemp(path.join(root, `${kind}-${process.pid}-${name}-`));
}
