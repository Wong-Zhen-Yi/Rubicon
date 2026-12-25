// Rubicon 3D Studio — Execution Engine (Bob fast solid engine + pure-TS GLB fallback + Blender .blend export)
// and Persistent Project Workspace Store (undo/redo, revision checks, SSE live sync).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyStudio3DOp,
  colorToRgb,
  compileSceneToPipe,
  createPresetScene,
  nextId,
  STUDIO3D_PRESETS,
  type Studio3DOp,
  type Studio3DPresetName,
  type Studio3DScene,
  type Vec3,
} from './scene.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface BobPartCheck {
  verts: number;
  faces: number;
  tris: number;
  watertight: boolean;
  boundary_edges: number;
  non_manifold_edges: number;
  components: number;
  genus: number;
  volume: number;
  surface_area: number;
  bbox_min: Vec3;
  bbox_max: Vec3;
  material?: string;
}

export interface Eval3DResult {
  ok: boolean;
  engine: 'bob' | 'fallback';
  elapsedMs: number;
  pipe: string;
  parts: Record<string, BobPartCheck>;
  lights: number;
  log: string[];
  written: string[];
  renderPath?: string;
  error?: string;
  /** Bob ended the build because a part passed its time or memory limit. */
  stopped?: boolean;
}

export interface EvalPipeOptions {
  pipe: string;
  solid?: boolean;
  outGlb?: string;
  outStl?: string;
  outObj?: string;
  renderPath?: string;
  size?: [number, number];
  spp?: number;
  frames?: number;
  fps?: number;
  cwd?: string;
  /** Optional header `.pipe` file paths to prepend before the script. */
  prepend?: string[];
  /** Optional scalar variable overrides injected into the `.pipe` script. */
  vars?: Record<string, number | string | boolean>;
  timeoutMs?: number;
  /** Time and memory one named part may take; Bob then stops with the part's name (default 100 s, 3072 MB). */
  partSeconds?: number;
  partMemoryMb?: number;
  /** Optional abort signal to terminate the Bob subprocess cleanly on cancellation. */
  signal?: AbortSignal;
}

const INCLUDE_LINE_RE = /^\s*include\(\s*["']([^"']+)["']\s*\)\s*(?:#.*)?$/;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatPipeLiteral(val: number | string | boolean): string {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`Invalid non-finite numeric var value: ${val}`);
    return String(val);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return JSON.stringify(String(val));
}

function expandIncludes(source: string, baseDir: string, stack: Set<string>): string {
  const out: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const m = INCLUDE_LINE_RE.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const target = path.resolve(baseDir, m[1]);
    if (stack.has(target)) {
      throw new Error(`Circular include detected in Bob-Pipe script: ${target}`);
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`Included Bob-Pipe file not found: ${m[1]} (resolved to ${target})`);
    }
    const nextStack = new Set(stack);
    nextStack.add(target);
    const body = fs.readFileSync(target, 'utf8');
    out.push(expandIncludes(body, path.dirname(target), nextStack));
  }
  return out.join('\n');
}

/**
 * Preprocess a Bob-Pipe script:
 *  - Prepends any `prepend` header files (resolved relative to `cwd`)
 *  - Expands `include("rel/path.pipe")` directives recursively with cycle detection
 *  - Applies `vars` scalar overrides (replacing matching top-level assignments in-place, or injecting after `units(...)`)
 */
export function preprocessBobPipe(
  pipe: string,
  opts: { cwd?: string; prepend?: string[]; vars?: Record<string, number | string | boolean> } = {},
): string {
  const baseDir = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const chunks: string[] = [];
  if (opts.prepend?.length) {
    for (const rawPath of opts.prepend) {
      const resolved = path.resolve(baseDir, rawPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`Prepended Bob-Pipe file not found: ${rawPath} (resolved to ${resolved})`);
      }
      const stack = new Set<string>([resolved]);
      chunks.push(expandIncludes(fs.readFileSync(resolved, 'utf8'), path.dirname(resolved), stack));
    }
  }
  chunks.push(expandIncludes(pipe, baseDir, new Set<string>()));
  let combined = chunks.join('\n');

  if (opts.vars && Object.keys(opts.vars).length > 0) {
    const lines = combined.split(/\r?\n/);
    const unreplaced: string[] = [];
    for (const [k, v] of Object.entries(opts.vars)) {
      if (!VAR_NAME_RE.test(k)) {
        throw new Error(`Invalid Bob-Pipe variable name "${k}". Expected identifier matching ${VAR_NAME_RE}.`);
      }
      const lit = formatPipeLiteral(v);
      const assignRe = new RegExp(`^(\\s*)${k}(\\s*=\\s*)([^#]*)(#.*)?$`);
      let replaced = false;
      for (let i = 0; i < lines.length; i++) {
        if (assignRe.test(lines[i])) {
          lines[i] = lines[i].replace(assignRe, (_all, ind, eq, _rhs, comment) => `${ind}${k}${eq}${lit}${comment ? ` ${comment}` : ''}`);
          replaced = true;
        }
      }
      if (!replaced) unreplaced.push(`${k} = ${lit}`);
    }
    if (unreplaced.length) {
      // Insert after leading comments / blank lines / units(...) directive so units apply cleanly.
      let insertAt = 0;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#') || /^units\s*\(/.test(trimmed)) {
          insertAt = i + 1;
        } else {
          break;
        }
      }
      lines.splice(insertAt, 0, ...unreplaced);
    }
    combined = lines.join('\n');
  }
  return combined;
}

function findOnPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

/** Locate the Bob CLI binary (RUBICON_BOB_PATH -> PATH -> ~/.local/bin/bob -> sibling ../bob checkout). */
export function findBobBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.RUBICON_BOB_PATH) candidates.push(process.env.RUBICON_BOB_PATH);
  const onPath = findOnPath('bob');
  if (onPath) candidates.push(onPath);
  const home = os.homedir();
  candidates.push(
    path.join(home, '.local', 'bin', process.platform === 'win32' ? 'bob.exe' : 'bob'),
    path.resolve(APP_ROOT, '..', 'bob', 'target', 'release', process.platform === 'win32' ? 'bob.exe' : 'bob'),
  );
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      // keep looking
    }
  }
  return null;
}

const bobSpecs = new Map<string, Promise<string>>();

/** What the installed Bob says it can do (`bob spec`), read once per version of the program. */
function bobSpec(bob: string): Promise<string> {
  const key = `${bob}:${fs.statSync(bob).mtimeMs}`;
  let spec = bobSpecs.get(key);
  if (!spec) {
    spec = spawnCapture(bob, ['spec'], { timeoutMs: 10_000 }).then((r) => r.stdout, () => '');
    bobSpecs.set(key, spec);
  }
  return spec;
}

/** True when this Bob can end one part that takes too long or too much memory. */
export async function bobHasPartLimits(bob = findBobBinary()): Promise<boolean> {
  return Boolean(bob) && /--part-seconds/.test(await bobSpec(bob!));
}

/**
 * Why this Bob can't draw the script as written, or null. A Bob from before `mat(space=part)` ignores the word and
 * lets the pattern slide, which looks like a fault in the model, so it is refused here instead. The shapes loft() and
 * hull() are only looked for when the script doesn't define its own.
 */
async function bobTooOldFor(bob: string, pipe: string): Promise<string | null> {
  if (/^[^#\n]*\bspace\s*=\s*["']?part\b/m.test(pipe) && !/\bspace=/.test(await bobSpec(bob))) {
    return 'This script fixes patterns to their part (space=part), which the installed Bob is too old for. Update Bob, or leave out space=part.';
  }
  for (const shape of ['loft', 'hull']) {
    const used = new RegExp(`^[^#\\n]*\\b${shape}\\s*\\(`, 'm').test(pipe) && !new RegExp(`^\\s*def\\s+${shape}\\b`, 'm').test(pipe);
    if (used && !new RegExp(`\\b${shape}\\(`).test(await bobSpec(bob))) {
      return `This script uses ${shape}(), which the installed Bob is too old for. Update Bob.`;
    }
  }
  return null;
}

export function findBlenderBinary(configured = ''): string | null {
  if (configured) {
    try {
      if (fs.statSync(configured).isFile()) return configured;
    } catch {}
  }
  const onPath = findOnPath('blender');
  if (onPath) return onPath;
  const home = os.homedir();
  const extra = process.platform === 'darwin'
    ? ['/Applications/Blender.app/Contents/MacOS/Blender']
    : process.platform === 'win32'
      ? []
      : [path.join(home, '.local', 'bin', 'blender'), '/usr/bin/blender', '/usr/local/bin/blender'];
  for (const c of extra) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

function spawnCapture(
  cmd: string,
  args: string[],
  opts: { stdin?: string; cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      return reject(new Error(`${path.basename(cmd)} aborted.`));
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 2000).unref();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killed = true;
          try { child.kill('SIGKILL'); } catch {}
        }, opts.timeoutMs)
      : null;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) return reject(new Error(`${path.basename(cmd)} cancelled.`));
      if (killed) return reject(new Error(`${path.basename(cmd)} timed out after ${opts.timeoutMs} ms.`));
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.stdin !== undefined) {
      child.stdin.end(opts.stdin);
    } else {
      child.stdin.end();
    }
  });
}

/** Run Bob directly on a `.pipe` script with JSON geometry verification, mesh export, and optional path-traced render. */
export async function evalBobPipe(opts: EvalPipeOptions): Promise<Eval3DResult> {
  const bob = findBobBinary();
  if (!bob) {
    return {
      ok: false,
      engine: 'bob',
      elapsedMs: 0,
      pipe: opts.pipe,
      parts: {},
      lights: 0,
      log: [],
      written: [],
      error: 'Bob binary not found. Install Bob on PATH or set RUBICON_BOB_PATH.',
    };
  }

  const args: string[] = ['codex'];
  if (opts.solid) args.push('--solid');
  for (const out of [opts.outGlb, opts.outStl, opts.outObj]) {
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      args.push('--out', path.resolve(out));
    }
  }
  if (opts.renderPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.renderPath)), { recursive: true });
    args.push('--render', path.resolve(opts.renderPath));
  }
  if (opts.size) args.push('--size', `${Math.round(opts.size[0])}x${Math.round(opts.size[1])}`);
  if (opts.spp !== undefined) args.push('--spp', String(Math.max(1, Math.round(opts.spp))));
  if (opts.frames !== undefined && opts.frames > 1) args.push('--frames', String(Math.round(opts.frames)));
  if (opts.fps !== undefined) args.push('--fps', String(Math.round(opts.fps)));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (await bobHasPartLimits(bob)) {
    // Below the limit for the whole run, so the message that names the part comes first.
    const seconds = opts.partSeconds ?? Math.max(1, Math.floor(timeoutMs / 1000 * 0.83));
    args.push('--part-seconds', String(Math.max(0, Math.round(seconds))));
    if (opts.partMemoryMb !== undefined) args.push('--part-memory', String(Math.max(0, Math.round(opts.partMemoryMb))));
  }
  args.push('-');

  let processedPipe: string;
  try {
    processedPipe = preprocessBobPipe(opts.pipe, { cwd: opts.cwd, prepend: opts.prepend, vars: opts.vars });
  } catch (err) {
    return {
      ok: false,
      engine: 'bob',
      elapsedMs: 0,
      pipe: opts.pipe,
      parts: {},
      lights: 0,
      log: [],
      written: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const tooOld = await bobTooOldFor(bob, processedPipe);
  if (tooOld) return { ok: false, engine: 'bob', elapsedMs: 0, pipe: processedPipe, parts: {}, lights: 0, log: [], written: [], error: tooOld };

  const t0 = performance.now();
  const res = await spawnCapture(bob, args, {
    stdin: processedPipe,
    cwd: opts.cwd,
    timeoutMs,
    signal: opts.signal,
  });
  const elapsedMs = Number((performance.now() - t0).toFixed(2));

  const trimmed = res.stdout.trim();
  let parsed: any = null;
  if (trimmed) {
    try {
      const lastLine = trimmed.split('\n').reverse().find((l) => l.trim().startsWith('{')) ?? trimmed;
      parsed = JSON.parse(lastLine);
    } catch {
      parsed = null;
    }
  }

  if (!parsed) {
    return {
      ok: false,
      engine: 'bob',
      elapsedMs,
      pipe: processedPipe,
      parts: {},
      lights: 0,
      log: [],
      written: [],
      error: (res.stderr || res.stdout || `bob exited with code ${res.code}`).trim(),
    };
  }

  return {
    ok: Boolean(parsed.ok) && res.code === 0,
    engine: 'bob',
    elapsedMs: typeof parsed.elapsed_ms === 'number' ? Number(parsed.elapsed_ms.toFixed(2)) : elapsedMs,
    pipe: processedPipe,
    parts: (parsed.parts && typeof parsed.parts === 'object') ? parsed.parts : {},
    lights: typeof parsed.lights === 'number' ? parsed.lights : 0,
    log: Array.isArray(parsed.log) ? parsed.log : [],
    written: Array.isArray(parsed.written) ? parsed.written : [],
    ...(parsed.render ? { renderPath: String(parsed.render) } : {}),
    ...(parsed.stopped ? { stopped: true } : {}),
    ...(parsed.error ? { error: String(parsed.error) } : res.code !== 0 ? { error: res.stderr.trim() || `bob exited with code ${res.code}` } : {}),
  };
}

// ---------- Pure-TS zero-dependency GLB fallback generator ----------

interface RawMesh {
  name: string;
  positions: number[];
  normals: number[];
  indices: number[];
  color: Vec3;
  metallic: number;
  roughness: number;
}

function makeBoxGeometry(sx: number, sy: number, sz: number): { positions: number[]; normals: number[]; indices: number[] } {
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const faces: { n: Vec3; v: Vec3[] }[] = [
    { n: [0, 0, 1], v: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
    { n: [0, 0, -1], v: [[-hx, hy, -hz], [hx, hy, -hz], [hx, -hy, -hz], [-hx, -hy, -hz]] },
    { n: [0, 1, 0], v: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]] },
    { n: [0, -1, 0], v: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
    { n: [1, 0, 0], v: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]] },
    { n: [-1, 0, 0], v: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]] },
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  let base = 0;
  for (const f of faces) {
    for (const p of f.v) {
      positions.push(p[0], p[1], p[2]);
      normals.push(f.n[0], f.n[1], f.n[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    base += 4;
  }
  return { positions, normals, indices };
}

function makeCylinderGeometry(rBottom: number, rTop: number, h: number, segs = 24): { positions: number[]; normals: number[]; indices: number[] } {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const hh = h / 2;
  const slope = (rBottom - rTop) / (h || 1);
  // Side ring
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const nx = ca, ny = sa, nz = slope;
    const nl = Math.hypot(nx, ny, nz) || 1;
    positions.push(rBottom * ca, rBottom * sa, -hh, rTop * ca, rTop * sa, hh);
    normals.push(nx / nl, ny / nl, nz / nl, nx / nl, ny / nl, nz / nl);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    indices.push(a, a + 2, a + 3, a, a + 3, a + 1);
  }
  // Caps
  if (rTop > 0) {
    const cIdx = positions.length / 3;
    positions.push(0, 0, hh);
    normals.push(0, 0, 1);
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      positions.push(rTop * Math.cos(a), rTop * Math.sin(a), hh);
      normals.push(0, 0, 1);
    }
    for (let i = 0; i < segs; i++) indices.push(cIdx, cIdx + 1 + i, cIdx + 2 + i);
  }
  if (rBottom > 0) {
    const cIdx = positions.length / 3;
    positions.push(0, 0, -hh);
    normals.push(0, 0, -1);
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      positions.push(rBottom * Math.cos(a), rBottom * Math.sin(a), -hh);
      normals.push(0, 0, -1);
    }
    for (let i = 0; i < segs; i++) indices.push(cIdx, cIdx + 2 + i, cIdx + 1 + i);
  }
  return { positions, normals, indices };
}

function makeSphereGeometry(r: number, segs = 24, rings = 14): { positions: number[]; normals: number[]; indices: number[] } {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= rings; j++) {
    const v = (j / rings) * Math.PI;
    const sv = Math.sin(v), cv = Math.cos(v);
    for (let i = 0; i <= segs; i++) {
      const u = (i / segs) * Math.PI * 2;
      const nx = sv * Math.cos(u), ny = sv * Math.sin(u), nz = cv;
      positions.push(r * nx, r * ny, r * nz);
      normals.push(nx, ny, nz);
    }
  }
  const stride = segs + 1;
  for (let j = 0; j < rings; j++) {
    for (let i = 0; i < segs; i++) {
      const a = j * stride + i;
      const b = a + stride;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions, normals, indices };
}

function transformAndConvertZUpToYUp(
  geo: { positions: number[]; normals: number[]; indices: number[] },
  pos: Vec3,
  rotDeg: Vec3,
  scale: Vec3,
): { positions: number[]; normals: number[]; indices: number[] } {
  const [rx, ry, rz] = rotDeg.map((d) => (d * Math.PI) / 180);
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);

  const rotateVec = (x: number, y: number, z: number): Vec3 => {
    // XYZ Euler in Z-up
    const y1 = y * cx - z * sx;
    const z1 = y * sx + z * cx;
    const x2 = x * cy + z1 * sy;
    const z2 = -x * sy + z1 * cy;
    const x3 = x2 * cz - y1 * sz;
    const y3 = x2 * sz + y1 * cz;
    return [x3, y3, z2];
  };

  const outPos: number[] = [];
  const outNorm: number[] = [];
  for (let i = 0; i < geo.positions.length; i += 3) {
    const [rxp, ryp, rzp] = rotateVec(
      geo.positions[i] * scale[0],
      geo.positions[i + 1] * scale[1],
      geo.positions[i + 2] * scale[2],
    );
    const wx = rxp + pos[0], wy = ryp + pos[1], wz = rzp + pos[2];
    // glTF uses Y-up: (x, y, z)_zup -> (x, z, -y)_yup
    outPos.push(wx, wz, -wy);

    const [nx, ny, nz] = rotateVec(geo.normals[i], geo.normals[i + 1], geo.normals[i + 2]);
    const nl = Math.hypot(nx, ny, nz) || 1;
    outNorm.push(nx / nl, nz / nl, -ny / nl);
  }
  return { positions: outPos, normals: outNorm, indices: geo.indices };
}

/** Build a valid binary glTF 2.0 (.glb) buffer directly in TypeScript without external binaries. */
export function buildFallbackGlb(scene: Studio3DScene): { glb: Buffer; parts: Record<string, BobPartCheck> } {
  const meshes: RawMesh[] = [];
  const parts: Record<string, BobPartCheck> = {};

  for (const obj of scene.objects) {
    if (obj.visible === false || obj.role === 'cutter' || obj.primitive.kind === 'empty') continue;
    let base: { positions: number[]; normals: number[]; indices: number[] };
    const p = obj.primitive;
    if (p.kind === 'box') base = makeBoxGeometry(p.size[0], p.size[1], p.size[2]);
    else if (p.kind === 'cylinder') base = makeCylinderGeometry(p.radius, p.radius, p.height, p.segments ?? 24);
    else if (p.kind === 'cone') base = makeCylinderGeometry(p.radiusBottom, p.radiusTop, p.height, p.segments ?? 24);
    else if (p.kind === 'sphere') base = makeSphereGeometry(p.radius, p.segments ?? 24, p.rings ?? 14);
    else if (p.kind === 'icosphere') base = makeSphereGeometry(p.radius, 18, 10);
    else if (p.kind === 'pipe') base = makeCylinderGeometry(p.outerRadius, p.outerRadius, p.height, 24);
    else if (p.kind === 'plane') base = makeBoxGeometry(p.width, p.depth, 0.01);
    else if (p.kind === 'torus') base = makeSphereGeometry(p.majorRadius + p.minorRadius, 24, 14);
    else base = makeBoxGeometry(0.5, 0.5, 0.5);

    const geo = transformAndConvertZUpToYUp(base, obj.position, obj.rotation, obj.scale);
    const color = colorToRgb(obj.material.color, [0.72, 0.75, 0.8]);
    meshes.push({
      name: obj.name,
      positions: geo.positions,
      normals: geo.normals,
      indices: geo.indices,
      color,
      metallic: obj.material.metallic ?? 0.1,
      roughness: obj.material.roughness ?? 0.45,
    });

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < geo.positions.length; i += 3) {
      minX = Math.min(minX, geo.positions[i]);
      maxX = Math.max(maxX, geo.positions[i]);
      minY = Math.min(minY, geo.positions[i + 1]);
      maxY = Math.max(maxY, geo.positions[i + 1]);
      minZ = Math.min(minZ, geo.positions[i + 2]);
      maxZ = Math.max(maxZ, geo.positions[i + 2]);
    }
    parts[obj.name] = {
      verts: geo.positions.length / 3,
      faces: geo.indices.length / 3,
      tris: geo.indices.length / 3,
      watertight: true,
      boundary_edges: 0,
      non_manifold_edges: 0,
      components: 1,
      genus: 0,
      volume: Math.max(0, (maxX - minX) * (maxY - minY) * (maxZ - minZ)),
      surface_area: 0,
      bbox_min: [minX, minY, minZ],
      bbox_max: [maxX, maxY, maxZ],
      material: obj.material.preset || obj.material.name || 'material',
    };
  }

  // Ensure at least one tiny invisible placeholder if scene is empty so GLB is structurally valid.
  if (!meshes.length) {
    const emptyBox = makeBoxGeometry(0.001, 0.001, 0.001);
    meshes.push({ name: 'empty', ...emptyBox, color: [0.5, 0.5, 0.5], metallic: 0, roughness: 1 });
  }

  const chunks: Buffer[] = [];
  let byteOffset = 0;
  const bufferViews: any[] = [];
  const accessors: any[] = [];
  const gltfMeshes: any[] = [];
  const materials: any[] = [];
  const nodes: any[] = [];

  const pushBuf = (buf: Buffer, target: number) => {
    const pad = (4 - (buf.length % 4)) % 4;
    const padded = pad ? Buffer.concat([buf, Buffer.alloc(pad)]) : buf;
    const viewIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, target });
    chunks.push(padded);
    byteOffset += padded.length;
    return viewIndex;
  };

  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i];
    const posArr = new Float32Array(m.positions);
    const normArr = new Float32Array(m.normals);
    const idxArr = new Uint32Array(m.indices);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let k = 0; k < m.positions.length; k += 3) {
      minX = Math.min(minX, m.positions[k]); maxX = Math.max(maxX, m.positions[k]);
      minY = Math.min(minY, m.positions[k + 1]); maxY = Math.max(maxY, m.positions[k + 1]);
      minZ = Math.min(minZ, m.positions[k + 2]); maxZ = Math.max(maxZ, m.positions[k + 2]);
    }

    const posView = pushBuf(Buffer.from(posArr.buffer), 34962);
    const normView = pushBuf(Buffer.from(normArr.buffer), 34962);
    const idxView = pushBuf(Buffer.from(idxArr.buffer), 34963);

    const posAcc = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: m.positions.length / 3, type: 'VEC3', min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });
    const normAcc = accessors.length;
    accessors.push({ bufferView: normView, componentType: 5126, count: m.normals.length / 3, type: 'VEC3' });
    const idxAcc = accessors.length;
    accessors.push({ bufferView: idxView, componentType: 5125, count: m.indices.length, type: 'SCALAR' });

    const matIdx = materials.length;
    materials.push({
      name: `${m.name}_mat`,
      pbrMetallicRoughness: {
        baseColorFactor: [m.color[0], m.color[1], m.color[2], 1],
        metallicFactor: m.metallic,
        roughnessFactor: m.roughness,
      },
    });

    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({
      name: m.name,
      primitives: [{ attributes: { POSITION: posAcc, NORMAL: normAcc }, indices: idxAcc, material: matIdx }],
    });
    nodes.push({ name: m.name, mesh: meshIdx });
  }

  const binBuf = Buffer.concat(chunks);
  const jsonObj = {
    asset: { version: '2.0', generator: 'Rubicon 3D Studio' },
    scene: 0,
    scenes: [{ name: scene.name, nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binBuf.length }],
  };

  let jsonBuf = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // glTF
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);

  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonChunkHeader.writeUInt32LE(0x4e4f534a, 4); // JSON

  const binChunkHeader = Buffer.alloc(8);
  binChunkHeader.writeUInt32LE(binBuf.length, 0);
  binChunkHeader.writeUInt32LE(0x004e4942, 4); // BIN

  return { glb: Buffer.concat([header, jsonChunkHeader, jsonBuf, binChunkHeader, binBuf]), parts };
}

/** Build a Studio3DScene via Bob (if available & non-empty) or pure-TS fallback GLB. */
export async function buildStudio3DScene(
  scene: Studio3DScene,
  opts: {
    solid?: boolean;
    outGlb?: string;
    outStl?: string;
    outObj?: string;
    renderPath?: string;
    size?: [number, number];
    spp?: number;
    frames?: number;
    fps?: number;
  } = {},
): Promise<Eval3DResult> {
  const { pipe } = compileSceneToPipe(scene);
  const hasVisibleObjects = scene.mode === 'pipe'
    ? Boolean(scene.customPipe?.trim())
    : scene.objects.some((o) => o.visible !== false && o.role !== 'cutter' && o.primitive.kind !== 'empty');

  const bob = findBobBinary();
  if (bob && hasVisibleObjects) {
    return evalBobPipe({
      pipe,
      solid: opts.solid,
      outGlb: opts.outGlb,
      outStl: opts.outStl,
      outObj: opts.outObj,
      renderPath: opts.renderPath,
      size: opts.size ?? [scene.render.width, scene.render.height],
      spp: opts.spp ?? scene.render.spp,
      frames: opts.frames ?? (scene.animation.frames > 1 ? scene.animation.frames : undefined),
      fps: opts.fps ?? scene.animation.fps,
    });
  }

  // Fallback path (no Bob binary or empty scene)
  const t0 = performance.now();
  const { glb, parts } = buildFallbackGlb(scene);
  const written: string[] = [];
  if (opts.outGlb) {
    const abs = path.resolve(opts.outGlb);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, glb);
    written.push(abs);
  }
  return {
    ok: true,
    engine: 'fallback',
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    pipe,
    parts: hasVisibleObjects ? parts : {},
    lights: scene.lights.filter((l) => l.enabled !== false).length,
    log: bob ? [] : ['Bob binary not found — generated fallback GLB preview.'],
    written,
  };
}

/** Export a GLB or `.pipe` scene into an editable Blender `.blend` file when Blender is installed. */
export async function exportSceneToBlend(
  sourceGlbOrPipe: string,
  outBlend: string,
  opts: { blenderPath?: string; noGround?: boolean } = {},
): Promise<{ path: string; engine: 'bob-importer' | 'blender-gltf'; stdout: string }> {
  const blender = findBlenderBinary(opts.blenderPath);
  if (!blender) {
    throw new Error('Blender is not installed on this computer. Install Blender or set its path in Settings to export .blend files.');
  }
  const absOut = path.resolve(outBlend);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  // Prefer Bob's native Blender importer when available (preserves procedural shaders & lights).
  const bobImporter = path.resolve(APP_ROOT, '..', 'bob', 'tools', 'blender', 'bob_import.py');
  const bob = findBobBinary();
  if (fs.existsSync(bobImporter) && bob) {
    // bob_import.py refuses to overwrite an existing file, so remove if we are explicitly writing here
    if (fs.existsSync(absOut)) fs.unlinkSync(absOut);
    const args = [
      '-b', '--factory-startup', '--python-exit-code', '1',
      '-P', bobImporter, '--',
      path.resolve(sourceGlbOrPipe),
      '--bob', bob,
      ...(opts.noGround ? ['--no-ground'] : []),
      '--save', absOut,
    ];
    const res = await spawnCapture(blender, args, { timeoutMs: 120_000 });
    if (res.code !== 0) {
      throw new Error(`Blender Bob import failed: ${(res.stderr || res.stdout).trim()}`);
    }
    return { path: absOut, engine: 'bob-importer', stdout: res.stdout.trim() };
  }

  // Generic Blender glTF -> .blend exporter
  const py = [
    'import bpy, sys',
    'argv = sys.argv[sys.argv.index("--") + 1:]',
    'src, dst = argv[0], argv[1]',
    'bpy.ops.wm.read_factory_settings(use_empty=True)',
    'bpy.ops.import_scene.gltf(filepath=src)',
    'bpy.ops.wm.save_as_mainfile(filepath=dst)',
  ].join('\n');
  const tmpPy = path.join(os.tmpdir(), `rubicon-blend-${Date.now()}-${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(tmpPy, py, 'utf8');
  try {
    const res = await spawnCapture(
      blender,
      ['-b', '--factory-startup', '--python-exit-code', '1', '-P', tmpPy, '--', path.resolve(sourceGlbOrPipe), absOut],
      { timeoutMs: 120_000 },
    );
    if (res.code !== 0) {
      throw new Error(`Blender export failed: ${(res.stderr || res.stdout).trim()}`);
    }
    return { path: absOut, engine: 'blender-gltf', stdout: res.stdout.trim() };
  } finally {
    fs.rmSync(tmpPy, { force: true });
  }
}

// ---------- Persistent Workspace Store (for Web UI, REST API & Live Sync) ----------

export interface Studio3DProjectSummary {
  id: string;
  name: string;
  revision: number;
  mode: 'scene' | 'pipe';
  objectCount: number;
  updatedAt: string;
}

interface ProjectHistory {
  undo: Studio3DScene[];
  redo: Studio3DScene[];
}

export type Studio3DListener = (event: { type: 'updated' | 'deleted'; projectId: string; revision: number }) => void;

const MAX_HISTORY = 100;

export class Studio3DStore {
  private dir: string;
  private cacheDir: string;
  private history = new Map<string, ProjectHistory>();
  private listeners = new Set<Studio3DListener>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'studio3d', 'projects');
    this.cacheDir = path.join(dataDir, 'studio3d', 'cache');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  private fileFor(id: string): string {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid project id.');
    return path.join(this.dir, `${id}.r3d.json`);
  }

  subscribe(fn: Studio3DListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(type: 'updated' | 'deleted', projectId: string, revision: number) {
    for (const fn of this.listeners) {
      try { fn({ type, projectId, revision }); } catch {}
    }
  }

  list(): Studio3DProjectSummary[] {
    if (!fs.existsSync(this.dir)) return [];
    const out: Studio3DProjectSummary[] = [];
    for (const entry of fs.readdirSync(this.dir)) {
      if (!entry.endsWith('.r3d.json')) continue;
      try {
        const scene = JSON.parse(fs.readFileSync(path.join(this.dir, entry), 'utf8')) as Studio3DScene;
        out.push({
          id: scene.id,
          name: scene.name,
          revision: scene.revision,
          mode: scene.mode ?? 'scene',
          objectCount: Array.isArray(scene.objects) ? scene.objects.length : 0,
          updatedAt: scene.updatedAt,
        });
      } catch {
        // skip unreadable file
      }
    }
    return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  get(id: string): Studio3DScene | null {
    const file = this.fileFor(id);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene;
  }

  save(scene: Studio3DScene): Studio3DScene {
    const file = this.fileFor(scene.id);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(scene, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    this.emit('updated', scene.id, scene.revision);
    return scene;
  }

  create(opts: { name?: string; preset?: Studio3DPresetName; id?: string } = {}): Studio3DScene {
    const preset: Studio3DPresetName = opts.preset && STUDIO3D_PRESETS.includes(opts.preset)
      ? opts.preset
      : 'studio_pedestal';
    const id = opts.id && /^[a-zA-Z0-9_-]{1,80}$/.test(opts.id) ? opts.id : nextId('scene');
    const scene = createPresetScene(preset, opts.name, id);
    this.history.set(scene.id, { undo: [], redo: [] });
    return this.save(scene);
  }

  delete(id: string): boolean {
    const file = this.fileFor(id);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.history.delete(id);
    this.emit('deleted', id, 0);
    return true;
  }

  private hist(id: string): ProjectHistory {
    let h = this.history.get(id);
    if (!h) {
      h = { undo: [], redo: [] };
      this.history.set(id, h);
    }
    return h;
  }

  apply(id: string, ops: Studio3DOp[], expectedRevision?: number): { scene: Studio3DScene; canUndo: boolean; canRedo: boolean } {
    const current = this.get(id);
    if (!current) throw new Error(`Project "${id}" not found.`);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new Error(`Revision conflict: expected ${expectedRevision}, current is ${current.revision}.`);
    }
    let next = current;
    for (const op of ops) {
      next = applyStudio3DOp(next, op);
    }
    // Single atomic revision bump for a batch
    next.revision = current.revision + 1;
    const h = this.hist(id);
    h.undo.push(current);
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    h.redo = [];
    this.save(next);
    return { scene: next, canUndo: h.undo.length > 0, canRedo: false };
  }

  undo(id: string): { scene: Studio3DScene; canUndo: boolean; canRedo: boolean } {
    const current = this.get(id);
    if (!current) throw new Error(`Project "${id}" not found.`);
    const h = this.hist(id);
    const prev = h.undo.pop();
    if (!prev) return { scene: current, canUndo: false, canRedo: h.redo.length > 0 };
    h.redo.push(current);
    const restored: Studio3DScene = { ...prev, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    this.save(restored);
    return { scene: restored, canUndo: h.undo.length > 0, canRedo: h.redo.length > 0 };
  }

  redo(id: string): { scene: Studio3DScene; canUndo: boolean; canRedo: boolean } {
    const current = this.get(id);
    if (!current) throw new Error(`Project "${id}" not found.`);
    const h = this.hist(id);
    const next = h.redo.pop();
    if (!next) return { scene: current, canUndo: h.undo.length > 0, canRedo: false };
    h.undo.push(current);
    const restored: Studio3DScene = { ...next, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    this.save(restored);
    return { scene: restored, canUndo: h.undo.length > 0, canRedo: h.redo.length > 0 };
  }

  historyState(id: string): { canUndo: boolean; canRedo: boolean } {
    const h = this.history.get(id);
    return { canUndo: Boolean(h?.undo.length), canRedo: Boolean(h?.redo.length) };
  }

  /** Build (and cache by project id + revision) the preview GLB and geometry health report. */
  async buildPreview(id: string, solid = false): Promise<{ glbPath: string; eval: Eval3DResult }> {
    const scene = this.get(id);
    if (!scene) throw new Error(`Project "${id}" not found.`);
    const glbPath = path.join(this.cacheDir, `${id}-r${scene.revision}.glb`);
    const result = await buildStudio3DScene(scene, { solid, outGlb: glbPath });
    // Prune older cached GLBs for this project
    try {
      for (const entry of fs.readdirSync(this.cacheDir)) {
        if (entry.startsWith(`${id}-r`) && entry.endsWith('.glb') && path.join(this.cacheDir, entry) !== glbPath) {
          fs.rmSync(path.join(this.cacheDir, entry), { force: true });
        }
      }
    } catch {}
    return { glbPath, eval: result };
  }

  /** Path-trace render a project using Bob into cacheDir. */
  async renderProject(
    id: string,
    opts: { width?: number; height?: number; spp?: number; format?: 'png' | 'gif' } = {},
  ): Promise<{ renderPath: string; eval: Eval3DResult }> {
    const scene = this.get(id);
    if (!scene) throw new Error(`Project "${id}" not found.`);
    const ext = opts.format === 'gif' ? 'gif' : 'png';
    const renderPath = path.join(this.cacheDir, `${id}-r${scene.revision}-${Date.now()}.${ext}`);
    const evalRes = await buildStudio3DScene(scene, {
      renderPath,
      size: [opts.width ?? scene.render.width, opts.height ?? scene.render.height],
      spp: opts.spp ?? scene.render.spp,
      frames: opts.format === 'gif' ? Math.max(12, scene.animation.frames > 1 ? scene.animation.frames : 24) : 1,
      fps: scene.animation.fps,
    });
    if (!evalRes.ok || !fs.existsSync(renderPath)) {
      throw new Error(evalRes.error || 'Path-traced render failed. Ensure Bob is installed.');
    }
    return { renderPath, eval: evalRes };
  }

  /** Export a project to glb, stl, obj, pipe, or blend inside cacheDir. */
  async exportProject(
    id: string,
    format: 'glb' | 'stl' | 'obj' | 'pipe' | 'blend',
    opts: { blenderPath?: string } = {},
  ): Promise<{ filePath: string; mimeType: string; filename: string }> {
    const scene = this.get(id);
    if (!scene) throw new Error(`Project "${id}" not found.`);
    const safeName = scene.name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || scene.id;
    const filename = `${safeName}.${format}`;
    const outPath = path.join(this.cacheDir, `export-${id}-r${scene.revision}-${Date.now()}.${format}`);
    const { pipe } = compileSceneToPipe(scene);

    if (format === 'pipe') {
      fs.writeFileSync(outPath, pipe, 'utf8');
      return { filePath: outPath, mimeType: 'text/plain; charset=utf-8', filename };
    }

    if (format === 'blend') {
      const pipeTmp = path.join(this.cacheDir, `export-${id}-${Date.now()}.pipe`);
      const glbTmp = path.join(this.cacheDir, `export-${id}-${Date.now()}.glb`);
      try {
        fs.writeFileSync(pipeTmp, pipe, 'utf8');
        const res = await buildStudio3DScene(scene, { outGlb: glbTmp });
        if (!res.ok) throw new Error(res.error || 'Failed to build 3D scene before Blender export.');
        const src = findBobBinary() && fs.existsSync(path.resolve(APP_ROOT, '..', 'bob', 'tools', 'blender', 'bob_import.py'))
          ? pipeTmp
          : glbTmp;
        await exportSceneToBlend(src, outPath, { blenderPath: opts.blenderPath, noGround: !scene.world.ground });
        return { filePath: outPath, mimeType: 'application/octet-stream', filename };
      } finally {
        fs.rmSync(pipeTmp, { force: true });
        fs.rmSync(glbTmp, { force: true });
      }
    }

    const res = await buildStudio3DScene(scene, {
      ...(format === 'glb' ? { outGlb: outPath } : format === 'stl' ? { outStl: outPath } : { outObj: outPath }),
    });
    if (!res.ok || !fs.existsSync(outPath)) {
      throw new Error(res.error || `Failed to export .${format}.`);
    }
    const mimeType = format === 'glb' ? 'model/gltf-binary' : format === 'stl' ? 'model/stl' : 'text/plain; charset=utf-8';
    return { filePath: outPath, mimeType, filename };
  }
}
