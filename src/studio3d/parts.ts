// Builds many Bob-Pipe parts in one call: each script in its own Bob process with its own time and memory limit, several
// at once, and only the ones whose script, pictures, settings or Bob program changed since the last call. A part that
// fails is reported and leaves the others (and its own last good file) alone.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { joinGlbs } from '../glb-join.ts';
import { sampleSystemMemory, type SystemMemorySnapshot } from '../system-memory.ts';
import { bobHasPartLimits, evalBobPipe, findBobBinary, preprocessBobPipe, type BobPartCheck, type Eval3DResult } from './engine.ts';
import { bundlePipeFiles } from './pipe-files.ts';

export interface PartSpec {
  name: string;
  /** The script itself, or a file that holds it. */
  pipe?: string;
  path?: string;
  vars?: Record<string, number | string | boolean>;
  solid?: boolean;
  seconds?: number;
  memoryMb?: number;
}

export interface BuildPartsOptions {
  parts?: PartSpec[];
  /** Every .pipe file in this folder is a part, except names that start with "_" (shared helpers). */
  folder?: string;
  outDir: string;
  /** Shared .pipe files put before every script. */
  prepend?: string[];
  vars?: Record<string, number | string | boolean>;
  /** Folder that inline scripts and relative `prepend` paths are read from (default: `folder`, else the working directory). */
  cwd?: string;
  /** Build only these parts (names; `*` stands for anything). The others keep their files. */
  only?: string[];
  /** Build everything again, and write over .glb files this tool didn't make. */
  force?: boolean;
  solid?: boolean;
  /** Seconds one part may take (default 60). */
  seconds?: number;
  /** Memory one part may take, in MB (default 2048). */
  memoryMb?: number;
  workers?: number;
  /** Also write all parts together into this .glb. */
  combined?: string;
  signal?: AbortSignal;
  onStart?: (total: number, names: string[]) => void;
  onProgress?: (done: number, total: number, name: string, part?: PartResult) => void;
  /** For tests. */
  memorySampler?: () => SystemMemorySnapshot;
}

export interface PartResult {
  name: string;
  status: 'built' | 'unchanged' | 'failed' | 'cancelled';
  /** The part's .glb. After a failure: the last good one, if there is one (`outdated`). */
  file?: string;
  outdated?: boolean;
  closed?: boolean;
  /** Solids of this script that are not closed. */
  open?: string[];
  solids?: number;
  triangles?: number;
  volume?: number;
  /** Size along x, y, z in the script's own axes (z up). */
  size?: [number, number, number];
  ms?: number;
  messages?: string[];
  error?: string;
}

export interface BuildPartsResult {
  /** True when every part that was asked for is up to date. */
  ok: boolean;
  outDir: string;
  total: number;
  built: number;
  unchanged: number;
  failed: number;
  workers: number;
  elapsedMs: number;
  parts: PartResult[];
  combined?: { file?: string; parts: number; missing?: string[]; outdated?: string[]; error?: string };
  notes?: string[];
}

interface ManifestEntry { key: string; glb: string; result: Omit<PartResult, 'name' | 'status' | 'file'> }
/** `joined`: combined files written by this tool, by path, with their content's digest. */
interface Manifest { version: 1; parts: Record<string, ManifestEntry>; joined: Record<string, string> }

export const PARTS_MANIFEST = 'parts-build.json';
const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,98}[A-Za-z0-9_-])?$/;
/** Names Windows keeps for devices, with or without an ending. */
const RESERVED_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const MAX_PARTS = 1000;
const MAX_WORKERS = 16;
/** What a usual part needs; a part that needs more is caught by its limit or by the check before each start. */
const USUAL_PART_MB = 256;

/** How long a part waits for other programs to give memory back before it starts anyway. */
const MEMORY_WAIT_MS = 60_000;

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const round = (n: number) => Number(n.toPrecision(7));

function readManifest(file: string): Manifest & { damaged?: boolean } {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (m?.version === 1 && m.parts && typeof m.parts === 'object') return { version: 1, parts: { ...m.parts }, joined: { ...m.joined } };
  } catch {
    // None yet, or damaged: everything is built again.
  }
  return { version: 1, parts: {}, joined: {}, ...(fs.existsSync(file) ? { damaged: true } : {}) };
}

/** One call at a time per output folder: two that build the same parts would mix up their files and their notes. */
const turns = new Map<string, Promise<unknown>>();
async function inTurn<T>(dir: string, job: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const mine = (turns.get(key) ?? Promise.resolve()).then(job);
  const done = mine.catch(() => {});
  turns.set(key, done);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === done) turns.delete(key);
  }
}

function writeAtomic(file: string, data: string | Buffer) {
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/** A part that can't be built as given; `problem` says why. The others still are. */
type ListedPart = PartSpec & { problem?: string };

const goodName = (name: unknown): name is string => typeof name === 'string' && NAME_RE.test(name) && !RESERVED_RE.test(name);

function listParts(opts: BuildPartsOptions): ListedPart[] {
  const list: ListedPart[] = [];
  if (opts.folder) {
    const dir = path.resolve(opts.folder);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${dir}`);
    for (const file of fs.readdirSync(dir).sort()) {
      if (/\.pipe$/i.test(file) && !file.startsWith('_') && !file.startsWith('.')) list.push({ name: file.slice(0, -5), path: path.join(dir, file) });
    }
    if (!list.length && !opts.parts?.length) throw new Error(`No .pipe files in ${dir}.`);
  }
  for (const p of list) if (!goodName(p.name)) p.problem = `"${p.name}.pipe" can't be a part name. Use letters, digits, spaces, "-", "_" and ".".`;
  list.push(...(opts.parts ?? []).map((p) => ({ ...p })));
  if (!list.length) throw new Error('Give "folder" (its .pipe files are the parts) or "parts" ([{ name, pipe }] or [{ name, path }]).');
  if (list.length > MAX_PARTS) throw new Error(`At most ${MAX_PARTS} parts in one call (got ${list.length}).`);
  const seen = new Set<string>();
  for (const p of list) {
    if (p.problem) continue;
    if (!goodName(p.name)) throw new Error(`Part name "${p.name}" can't be a file name. Use letters, digits, spaces, "-", "_" and ".".`);
    const key = p.name.toLowerCase();
    if (seen.has(key)) throw new Error(`Two parts are called "${p.name}" (upper and lower case count as the same).`);
    seen.add(key);
    if (Boolean(p.pipe?.trim()) === Boolean(p.path?.trim())) p.problem = 'Needs either "pipe" (the script) or "path" (its file).';
  }
  return list;
}

function choose(all: ListedPart[], only?: string[]): ListedPart[] {
  if (!only?.length) return all;
  const tests = only.map((o) => new RegExp(`^${o.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'));
  const none = only.filter((_, i) => !all.some((p) => tests[i].test(p.name)));
  if (none.length) throw new Error(`No part matches ${none.map((o) => `"${o}"`).join(', ')} in "only". Parts: ${all.slice(0, 40).map((p) => p.name).join(', ')}${all.length > 40 ? ', ...' : ''}`);
  return all.filter((p) => tests.some((t) => t.test(p.name)));
}

/** The pictures a script names, by content; null when that can't be told, so the part is built every time. */
function pictureKey(pipe: string, cwd: string): string | null {
  let stage: string | null = null;
  try {
    stage = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-parts-pic-'));
    return bundlePipeFiles(pipe, { cwd, stageDir: stage }).files.map((f) => digest(fs.readFileSync(f))).join(',');
  } catch {
    return null;
  } finally {
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
}

function summarize(res: Eval3DResult): Omit<PartResult, 'name' | 'status' | 'file'> {
  const solids = Object.entries(res.parts) as [string, BobPartCheck][];
  const open = solids.filter(([, p]) => !p.watertight).map(([n]) => n);
  const min = [0, 1, 2].map((k) => Math.min(...solids.map(([, p]) => p.bbox_min[k])));
  const max = [0, 1, 2].map((k) => Math.max(...solids.map(([, p]) => p.bbox_max[k])));
  return {
    ...(solids.length ? {
      closed: open.length === 0,
      ...(open.length ? { open } : {}),
      ...(solids.length > 1 ? { solids: solids.length } : {}),
      triangles: solids.reduce((n, [, p]) => n + p.tris, 0),
      volume: round(solids.reduce((n, [, p]) => n + p.volume, 0)),
      size: [0, 1, 2].map((k) => round(max[k] - min[k])) as [number, number, number],
    } : {}),
    ms: Math.round(res.elapsedMs),
    ...(res.log.length ? { messages: res.log.slice(0, 20).map((l) => String(l).slice(0, 500)) } : {}),
  };
}

export function buildParts(opts: BuildPartsOptions): Promise<BuildPartsResult> {
  return inTurn(path.resolve(opts.outDir), () => buildPartsNow(opts));
}

async function buildPartsNow(opts: BuildPartsOptions): Promise<BuildPartsResult> {
  const t0 = performance.now();
  const bob = findBobBinary();
  if (!bob) throw new Error('Bob binary not found. Install Bob on PATH or set RUBICON_BOB_PATH.');
  if (opts.combined && path.extname(opts.combined).toLowerCase() !== '.glb') throw new Error('"combined" must end in .glb.');
  const all = listParts(opts);
  const chosen = choose(all, opts.only);

  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const manifestFile = path.join(outDir, PARTS_MANIFEST);
  const manifest = readManifest(manifestFile);
  // A file the list doesn't know may be somebody's own. (With a damaged list all of them would be.)
  const foreign = (file: string, known: boolean) => !opts.force && !known && !manifest.damaged && fs.existsSync(file);
  const bobKey = digest(fs.readFileSync(bob));
  const limited = await bobHasPartLimits(bob);
  const baseDir = path.resolve(opts.cwd ?? opts.folder ?? process.cwd());
  const prepend = opts.prepend?.map((p) => path.resolve(baseDir, p));
  const secondsFor = (p: PartSpec) => Math.max(1, p.seconds ?? opts.seconds ?? 60);
  const memoryFor = (p: PartSpec) => Math.max(64, p.memoryMb ?? opts.memoryMb ?? 2048);
  const glbOf = (name: string) => path.join(outDir, `${name}.glb`);
  if (opts.combined && all.some((p) => path.resolve(opts.combined!).toLowerCase() === glbOf(p.name).toLowerCase())) {
    throw new Error('"combined" has the same name as a part. Choose another file name.');
  }
  const results = new Map<string, PartResult>();
  const total = chosen.length;
  opts.onStart?.(total, chosen.map((p) => p.name));

  const finish = (r: PartResult) => {
    results.set(r.name, r);
    opts.onProgress?.(results.size, total, r.name, r);
  };
  const fail = (name: string, error: string, more: Partial<PartResult> = {}) => {
    const old = manifest.parts[name] && fs.existsSync(glbOf(name));
    // Its old file no longer matches the script; forgetting the key makes the next call try again.
    if (manifest.parts[name]) manifest.parts[name].key = '';
    finish({ name, status: 'failed', ...more, error, ...(old ? { file: glbOf(name), outdated: true } : {}) });
  };

  interface Work { part: ListedPart; pipe: string; cwd: string; key: string; solid: boolean }
  /** A part's script as Bob will read it, and a key that changes with anything that changes the result. */
  const prepare = (part: ListedPart): Work => {
    if (part.problem) throw new Error(part.problem);
    const file = part.path ? path.resolve(baseDir, part.path) : null;
    const cwd = file ? path.dirname(file) : baseDir;
    const pipe = preprocessBobPipe(file ? fs.readFileSync(file, 'utf8') : part.pipe!, { cwd, prepend, vars: { ...opts.vars, ...part.vars } });
    const solid = part.solid ?? opts.solid ?? true;
    const pictures = pictureKey(pipe, cwd);
    const key = pictures === null ? '' : digest(JSON.stringify([1, bobKey, solid, pictures, pipe]));
    return { part, pipe, cwd, key, solid };
  };
  const work: Work[] = [];
  for (const part of chosen) {
    try {
      const { key, ...rest } = prepare(part);
      const before = manifest.parts[part.name];
      if (!opts.force && key && before?.key === key && fs.statSync(glbOf(part.name), { throwIfNoEntry: false })?.isFile()
        && digest(fs.readFileSync(glbOf(part.name))) === before.glb) {
        finish({ name: part.name, status: 'unchanged', file: glbOf(part.name), ...before.result });
        continue;
      }
      if (foreign(glbOf(part.name), Boolean(before))) {
        throw new Error(`${part.name}.glb is already in the folder and was not made by this tool, so it was left alone. Move it, choose another out_dir, or use force.`);
      }
      work.push({ key, ...rest });
    } catch (err) {
      fail(part.name, err instanceof Error ? err.message : String(err));
    }
  }

  const sample = opts.memorySampler ?? sampleSystemMemory;
  const mem = sample();
  const reserveMb = mem.hasSwap ? 1536 : 2048;
  const spareMb = Math.max(0, mem.availableMb - reserveMb);
  const workers = Math.max(1, Math.min(
    work.length || 1,
    Math.round(opts.workers ?? Math.min(8, Math.max(1, Math.floor(mem.cpus / 2)))),
    MAX_WORKERS,
    Math.max(1, Math.floor(spareMb / USUAL_PART_MB)),
  ));
  // While several run at once they share the spare memory; one that needs more gets a second try alone.
  const shareMb = workers > 1 ? Math.max(USUAL_PART_MB, Math.floor(spareMb / workers)) : Infinity;
  const again: Work[] = [];

  const buildOne = async (w: Work, limitMb: number, last: boolean) => {
    const { part } = w;
    if (opts.signal?.aborted) return finish({ name: part.name, status: 'cancelled' });
    const seconds = secondsFor(part);
    const tmp = path.join(outDir, `.${part.name}.${process.pid}-${randomBytes(4).toString('hex')}.building.glb`);
    try {
      const res = await evalBobPipe({
        pipe: w.pipe, cwd: w.cwd, solid: w.solid, outGlb: tmp, signal: opts.signal,
        partSeconds: seconds, partMemoryMb: limitMb,
        // The whole script may hold several solids; past this it is ended from outside.
        timeoutMs: limited ? Math.round(seconds * 1000 * 1.5 + 5_000) : seconds * 1000,
      });
      if (!res.ok) {
        if (res.stopped && !last && limitMb < memoryFor(part) && /\bMB\b/.test(res.error ?? '') && !/longer than \d+ s/.test(res.error ?? '')) {
          again.push(w);
          return;
        }
        const { ms, ...facts } = summarize(res);
        return fail(part.name, (res.error ?? 'Bob gave no reason.').slice(0, 1200), { ...facts, ...(ms ? { ms } : {}) });
      }
      if (!Object.values(res.parts).some((p) => p.tris > 0)) return fail(part.name, 'Nothing is left of this part: its solids are empty.');
      const facts = summarize(res);
      const glb = fs.readFileSync(tmp);
      fs.renameSync(tmp, glbOf(part.name));
      manifest.parts[part.name] = { key: w.key, glb: digest(glb), result: facts };
      finish({ name: part.name, status: 'built', file: glbOf(part.name), ...facts });
    } catch (err) {
      if (opts.signal?.aborted) return finish({ name: part.name, status: 'cancelled' });
      const message = err instanceof Error ? err.message : String(err);
      fail(part.name, /timed out/.test(message)
        ? `Stopped after ${seconds} s without a result. Usual causes: faces that almost touch, or far too many segments. "seconds" changes the limit.`
        : message);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };

  let running = 0;
  const queue = [...work];
  const lane = async () => {
    for (let w = queue.shift(); w; w = queue.shift()) {
      // Something else may have taken the memory meanwhile: then let the others finish first.
      const since = performance.now();
      while (running > 0 && !opts.signal?.aborted && sample().availableMb < reserveMb + USUAL_PART_MB && performance.now() - since < MEMORY_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 200));
      }
      running++;
      try {
        await buildOne(w, Math.min(memoryFor(w.part), shareMb), false);
      } finally {
        running--;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: workers }, lane));
    for (const w of again) await buildOne(w, Math.min(memoryFor(w.part), Math.max(USUAL_PART_MB, sample().availableMb - reserveMb / 2)), true);
  } finally {
    // Another call may have built other parts here meanwhile: only this call's parts are changed.
    const { damaged, ...now } = readManifest(manifestFile);
    for (const p of chosen) if (manifest.parts[p.name]) now.parts[p.name] = manifest.parts[p.name];
    writeAtomic(manifestFile, JSON.stringify(now, null, 1) + '\n');
  }

  const parts = chosen.map((p) => results.get(p.name)!);
  let combined: BuildPartsResult['combined'];
  if (opts.combined && !opts.signal?.aborted) {
    const file = path.resolve(opts.combined);
    const there = all.filter((p) => manifest.parts[p.name] && fs.existsSync(glbOf(p.name)));
    const missing = all.filter((p) => !there.includes(p)).map((p) => p.name);
    // Parts that were not chosen this time may have changed as well.
    const old = (p: ListedPart) => {
      const r = results.get(p.name);
      if (r) return r.outdated || r.status === 'cancelled';
      try {
        const { key } = prepare(p);
        return !key || manifest.parts[p.name].key !== key;
      } catch {
        return true;
      }
    };
    const outdated = there.filter(old).map((p) => p.name);
    try {
      if (foreign(file, Boolean(manifest.joined[file]))) throw new Error(`${path.basename(file)} is already there and was not made by this tool, so it was left alone. Choose another name for "combined", or use force.`);
      if (!there.length) throw new Error('No part has been built.');
      const glb = joinGlbs(there.map((p) => ({ name: p.name, glb: fs.readFileSync(glbOf(p.name)) })));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeAtomic(file, glb);
      const now = readManifest(manifestFile);
      now.joined[file] = digest(glb);
      writeAtomic(manifestFile, JSON.stringify(now, null, 1) + '\n');
      combined = { file, parts: there.length, ...(missing.length ? { missing } : {}), ...(outdated.length ? { outdated } : {}) };
    } catch (err) {
      combined = { parts: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const count = (s: PartResult['status']) => parts.filter((p) => p.status === s).length;
  const known = new Set(all.map((p) => p.name));
  const left = Object.keys(manifest.parts).filter((n) => !known.has(n) && fs.existsSync(glbOf(n)));
  const notes = limited || !work.length ? [] : ['This Bob is too old to limit memory per part; only the time limit applied. Update Bob.'];
  if (opts.folder && left.length) notes.push(`No longer in the folder, files kept: ${left.slice(0, 20).join(', ')}${left.length > 20 ? ', ...' : ''}.`);
  return {
    ok: parts.every((p) => p.status === 'built' || p.status === 'unchanged') && !combined?.error,
    outDir,
    total,
    built: count('built'),
    unchanged: count('unchanged'),
    failed: count('failed'),
    workers: work.length ? workers : 0,
    elapsedMs: Math.round(performance.now() - t0),
    parts,
    ...(combined ? { combined } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/** The short answer: every part that needs attention in full, the others by name only. */
export function shortPartsResult(r: BuildPartsResult): object {
  const plain = (p: PartResult) => (p.status === 'built' || p.status === 'unchanged') && p.closed !== false && !p.messages?.length;
  const names = (status: PartResult['status']) => r.parts.filter((p) => p.status === status && plain(p)).map((p) => p.name);
  const { parts, ...rest } = r;
  const attention = parts.filter((p) => !plain(p));
  return {
    ...rest,
    ...(attention.length ? { attention } : {}),
    ...(names('built').length ? { builtFine: names('built') } : {}),
    ...(names('unchanged').length ? { unchangedFine: names('unchanged') } : {}),
  };
}
