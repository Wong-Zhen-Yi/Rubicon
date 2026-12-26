// Places shared by every Rubicon process of this user on this computer, whichever worktree or agent started it. Each
// process limits its own work already, but several agents at once don't know about each other: four test runs that each
// fit the computer together need four computers. A place is a small file holding the process id; one whose process has
// ended is free again. The limit is a courtesy between processes: if the folder can't be used, nobody is held up.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A file still without a process id is being written right now, unless it is older than this. */
const WRITING_MS = 5_000;

export function slotFolder(): string {
  return path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `rubicon-slots-${process.getuid?.() ?? 'user'}`);
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Frees a place whose process has ended. Renaming first means that only one process can free it. */
function freeIfDead(file: string) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (pid ? isRunning(pid) : Date.now() - fs.statSync(file).mtimeMs < WRITING_MS) return;
    const mine = `${file}.${randomBytes(4).toString('hex')}`;
    fs.renameSync(file, mine);
    // Somebody else may have freed and taken it in between: then it goes back.
    if (Number(fs.readFileSync(mine, 'utf8')) !== pid) {
      try { fs.linkSync(mine, file); } catch {}
    }
    fs.rmSync(mine, { force: true });
  } catch {
    // Gone already.
  }
}

const held = new Set<string>();
process.on('exit', () => { for (const file of held) fs.rmSync(file, { force: true }); });

/** Takes one of `places` called `name`, or returns null when all are taken. Call the result to give it back. */
export function takeSlot(name: string, places: number, folder = slotFolder()): (() => void) | null {
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch {
    return () => {};
  }
  for (let i = 0; i < places; i++) {
    const file = path.join(folder, `${name}-${i}`);
    if (held.has(file)) continue;
    if (fs.existsSync(file)) freeIfDead(file);
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      return () => {};
    }
    held.add(file);
    return () => { if (held.delete(file)) fs.rmSync(file, { force: true }); };
  }
  return null;
}
