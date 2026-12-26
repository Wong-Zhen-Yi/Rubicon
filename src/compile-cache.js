// Node turns Rubicon's TypeScript into JavaScript and compiles it at every start. Keeping the result on disk makes a
// start take about a quarter of the processor time and leaves the TypeScript converter (about 30 MB) out of memory.
// The folder holds only Rubicon's own compiled code. Node checks every entry against its source file.
import { enableCompileCache } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/** Covers modules loaded after this call in this thread, so call it before importing the large ones. */
export function useCompileCache() {
  // NODE_COMPILE_CACHE and NODE_DISABLE_COMPILE_CACHE are Node's own settings and stay in charge.
  if (process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE) return;
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  // Without a writable folder Node reports a status instead of throwing, and Rubicon starts as it did before.
  try {
    enableCompileCache(path.join(base, 'rubicon', 'compile-cache'));
  } catch {
    // Only a faster start is lost.
  }
}
