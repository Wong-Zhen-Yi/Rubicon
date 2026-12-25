// The shot list of a storyboard: what a board file may hold, clear messages for what it may not, and the same list with
// every default filled in, in metres and with +Y up, ready to be drawn. Reads no files except through `readBoard`.
import fs from 'node:fs';
import path from 'node:path';
import { nearestNames } from '../../web/nearest-names.js';

export type Vec3 = [number, number, number];
export type Look = 'sketch' | 'manga';
export const LOOKS = ['sketch', 'manga'] as const;
export const FRAMINGS = ['extreme_wide', 'wide', 'full', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder'] as const;
export type Framing = (typeof FRAMINGS)[number];
export const HEIGHTS = ['ground', 'low', 'eye', 'high', 'top'] as const;
export const SIDES = { front: 0, front_left: 40, left: 90, back_left: 140, back: 180, back_right: 220, right: 270, front_right: 320 } as const;
export const MOVES = ['still', 'push_in', 'pull_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down', 'shake'] as const;
export const SHAPES = ['box', 'cylinder', 'cone', 'sphere', 'panel', 'tube', 'ground', 'smoke', 'trail', 'flame', 'debris', 'model'] as const;
export const BALLOONS = ['speech', 'thought', 'whisper', 'shout', 'radio', 'none'] as const;
export const EFFECTS = ['focus', 'speed', 'flash', 'burst', 'snow'] as const;
export const SHEET_SIZES = ['a4', 'a4_landscape', 'phone'] as const;

/** Bones turned a little for one shot only. More than this is animation, which belongs in Blender. */
export const MAX_BONE_CHANGES = 12;
const MAX_SHOTS = 500;
const ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;
/** Names Windows keeps for devices. Ids become file names. */
const RESERVED_RE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export interface BoardModel {
  file: string;
  scale: number;
  hide?: string[];
  only?: string[];
  /** Bone (or, without bones, mesh) that is the head; found by its name when left out. */
  head?: string;
  hips?: string;
  /** Which way the model looks in its file, when that isn't +Z: degrees to turn it by. */
  facing: number;
}

export interface BoardFigure {
  name: string;
  model: string;
  clip: string | null;
  time: number;
  mix?: { clip: string; time: number; from: string[] };
  /** Degrees round the figure's own axes: x nods forward, y turns to its left, z tips to its right. */
  bones: Record<string, Vec3>;
  at: Vec3;
  /** `ground`: the lowest point of the pose stands at `at`. `origin`: the model's own zero point does. */
  place: 'ground' | 'origin';
  turn: number;
  face?: Aim;
  lean: number;
  roll: number;
  hide?: string[];
  only?: string[];
}

/** A place: a point, or a figure and one of its bones. */
export type Aim = { point: Vec3 } | { figure: string; bone?: string };

export interface BoardCamera {
  /** mm on 36 mm film; by the framing when left out. */
  lens?: number;
  roll: number;
  /** Placed by hand: from a point to a point or bone. */
  from?: Vec3;
  at?: Aim;
  offset: Vec3;
  /** Placed by its framing. */
  framing?: Framing;
  on?: string[];
  over?: string;
  /** Degrees round the figure from its front, counted towards its left. */
  side?: number;
  height?: (typeof HEIGHTS)[number] | number;
  zoom: number;
}

export interface BoardShape {
  shape: (typeof SHAPES)[number];
  name?: string;
  at: Vec3;
  /** Unit quaternion x, y, z, w. */
  spin: [number, number, number, number];
  size?: Vec3;
  radius?: number;
  radius2?: number;
  height?: number;
  to?: Vec3;
  hole?: { at: [number, number]; size: [number, number]; kind: 'round' | 'square' | 'torn' };
  model?: string;
  arc?: [number, number];
  count?: number;
  spread?: Vec3;
  seed: number;
  rough?: number;
  grey: number;
  lines: boolean;
}

export interface BoardLine {
  who?: string;
  text: string;
  style: (typeof BALLOONS)[number];
  at?: [number, number];
  /** Where the tail points; false for none. */
  tail?: [number, number] | false;
}
export interface BoardCaption { text: string; at?: [number, number]; dark: boolean }
export interface BoardSound { text: string; at?: [number, number]; size: number; turn: number; white: boolean }
export type BoardEffect =
  | { kind: 'focus'; at: [number, number]; count: number }
  | { kind: 'speed'; angle: number; count: number }
  | { kind: 'flash' | 'burst'; at: [number, number]; size: number }
  | { kind: 'snow'; count: number; size: number };

export interface BoardShot {
  id: string;
  number: string;
  title?: string;
  seconds: number;
  size?: [number, number];
  figures: BoardFigure[];
  set: BoardShape[];
  camera: BoardCamera;
  /** Direction the light comes from. */
  light: Vec3;
  /** 0 leaves the picture as it is, 1 is night: everything but the lit sides goes dark. */
  dark: number;
  action?: string;
  dialogue: BoardLine[];
  captions: BoardCaption[];
  sounds: BoardSound[];
  effects: BoardEffect[];
  move: { kind: (typeof MOVES)[number]; note?: string; amount: number };
  /** Seconds of black after the picture. */
  blackAfter: number;
  /** No scene at all: only a black or white picture for lettering and effects. */
  fill?: 'black' | 'white';
}

export interface BoardPanel { shot: string; width: number }
export interface BoardPage { rows: { height: number; panels: BoardPanel[] }[]; number?: string }

export interface Board {
  title: string;
  /** Folder that model paths count from. */
  dir: string;
  size: [number, number];
  look: Look;
  models: Record<string, BoardModel>;
  shots: BoardShot[];
  pages: BoardPage[];
  page: { size: [number, number]; margin: number; gutter: number; reading: 'left_to_right' | 'right_to_left' };
  sheet: { size: (typeof SHEET_SIZES)[number]; columns?: number };
}

export class BoardError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    const shown = problems.slice(0, 12);
    super(`The shot list has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n${shown.map((p) => `- ${p}`).join('\n')}${problems.length > 12 ? `\n- and ${problems.length - 12} more` : ''}`);
    this.name = 'BoardError';
    this.problems = problems;
  }
}

const quote = (list: readonly string[]) => list.map((v) => `"${v}"`).join(', ');
const show = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? 'nothing' : s.length > 60 ? `${s.slice(0, 57)}...` : s;
};

/** Reads one object of the file field by field, collecting every problem with the place it is in. */
class Fields {
  used = new Set<string>();
  data: Record<string, unknown>;
  where: string;
  problems: string[];
  constructor(value: unknown, where: string, problems: string[]) {
    this.where = where;
    this.problems = problems;
    this.data = {};
    if (value && typeof value === 'object' && !Array.isArray(value)) this.data = value as Record<string, unknown>;
    else problems.push(`${where}: expected an object { ... }, got ${show(value)}.`);
  }
  has(key: string) { return this.data[key] !== undefined && this.data[key] !== null; }
  raw(key: string) { this.used.add(key); return this.data[key] ?? undefined; }
  bad(key: string, text: string) { this.problems.push(`${this.where}: "${key}" ${text}`); return undefined; }
  text(key: string, required = false): string | undefined {
    const v = this.raw(key);
    if (v === undefined) return required ? this.bad(key, 'is missing.') : undefined;
    if (typeof v !== 'string') return this.bad(key, `must be text, got ${show(v)}.`);
    if (!v.trim()) return required ? this.bad(key, 'is empty.') : undefined;
    return v.trim();
  }
  number(key: string, min = -1e6, max = 1e6): number | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      return this.bad(key, `must be a number${min > -1e6 || max < 1e6 ? ` from ${min} to ${max}` : ''}, got ${show(v)}.`);
    }
    return v;
  }
  flag(key: string): boolean | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    return typeof v === 'boolean' ? v : this.bad(key, `must be true or false, got ${show(v)}.`);
  }
  choice<T extends string>(key: string, allowed: readonly T[]): T | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    const plain = typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : v;
    return allowed.includes(plain as T) ? plain as T : this.bad(key, `must be one of ${quote(allowed)}, got ${show(v)}.`);
  }
  numbers(key: string, length: number): number[] | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length !== length || !v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e6)) {
      return this.bad(key, `must be ${length} numbers [${'xyzw'.slice(0, length).split('').join(', ')}], got ${show(v)}.`);
    }
    return v;
  }
  names(key: string): string[] | undefined {
    const v = this.raw(key);
    if (v === undefined) return undefined;
    const list = Array.isArray(v) ? v : [v];
    if (!list.every((n) => typeof n === 'string' && n.trim())) return this.bad(key, `must be a name or a list of names, got ${show(v)}.`);
    return list.length ? list.map((n) => (n as string).trim()) : undefined;
  }
  list(key: string): unknown[] {
    const v = this.raw(key);
    if (v === undefined) return [];
    if (!Array.isArray(v)) { this.bad(key, `must be a list [ ... ], got ${show(v)}.`); return []; }
    return v;
  }
  /** Any field that wasn't asked for is a typing mistake. Names that start with "_" are notes. */
  end() {
    for (const key of Object.keys(this.data)) {
      if (!this.used.has(key) && !key.startsWith('_')) this.problems.push(`${this.where}: unknown field "${key}". Known here: ${nearestNames([...this.used], key).replace(/ \(\+(\d+) more.*\)$/, ' (+$1 more)')}.`);
    }
  }
}

const RAD = Math.PI / 180;
type Quat = [number, number, number, number];
const quatMul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
/** Degrees round x, then y, then z of the scene (as Blender's XYZ), as a quaternion. */
function eulerQuat([x, y, z]: Vec3): Quat {
  const q = (axis: 0 | 1 | 2, deg: number): Quat => {
    const out: Quat = [0, 0, 0, Math.cos(deg * RAD / 2)];
    out[axis] = Math.sin(deg * RAD / 2);
    return out;
  };
  return quatMul(q(2, z), quatMul(q(1, y), q(0, x)));
}

const isPoint = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && n >= -0.5 && n <= 1.5);

/**
 * Checks a board and fills in its defaults. `up: "z"` takes every position, size and rotation as Blender and Bob have
 * them (x right, y back, z up; a figure looks towards -y); the result is always +Y up with figures looking towards +Z.
 */
export function parseBoard(input: unknown, dir = process.cwd()): Board {
  const problems: string[] = [];
  const top = new Fields(input, 'board', problems);
  const zUp = top.choice('up', ['y', 'z']) === 'z';
  const turned = ([x, y, z]: Vec3): Vec3 => (zUp ? [x, z, -y] : [x, y, z]);
  /** Sizes only swap places. */
  const swapped = ([x, y, z]: Vec3): Vec3 => (zUp ? [x, z, y] : [x, y, z]);
  const spin = (deg: Vec3): Quat => {
    const [x, y, z, w] = eulerQuat(deg);
    return zUp ? [x, z, -y, w] : [x, y, z, w];
  };
  const vec = (f: Fields, key: string) => {
    const v = f.numbers(key, 3) as Vec3 | undefined;
    return v && turned(v);
  };
  const size = f2size(top, 'size') ?? [1280, 720];

  function f2size(f: Fields, key: string): [number, number] | undefined {
    const v = f.raw(key);
    if (v === undefined) return undefined;
    if (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 160 && n <= 2400)) return v as [number, number];
    return f.bad(key, `must be [width, height] in pixels, each 160 to 2400, got ${show(v)}.`);
  }

  // Models
  const models: Record<string, BoardModel> = {};
  const modelList = new Fields(top.raw('models') ?? {}, 'models', problems);
  for (const [name, value] of Object.entries(modelList.data)) {
    if (name.startsWith('_')) continue;
    const f = new Fields(typeof value === 'string' ? { file: value } : value, `models.${name}`, problems);
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(name)) problems.push(`models: "${name}" can't be a model's name. Use letters, numbers, spaces, "_", "-" and ".".`);
    const file = f.text('file', true);
    models[name] = {
      file: file ? path.resolve(dir, file) : '',
      scale: f.number('scale', 1e-4, 1e4) ?? 1,
      hide: f.names('hide'), only: f.names('only'), head: f.text('head'), hips: f.text('hips'),
      facing: f.number('facing', -360, 360) ?? 0,
    };
    f.end();
  }
  const needModel = (f: Fields, key: string, required = true) => {
    const name = f.text(key, required);
    if (name !== undefined && !Object.hasOwn(models, name)) f.bad(key, `names no model of this board: ${show(name)}. Models: ${nearestNames(Object.keys(models), name) || 'none yet'}.`);
    return name ?? '';
  };

  const readShape = (value: unknown, where: string): BoardShape | null => {
    const f = new Fields(value, where, problems);
    const shape = f.choice('shape', SHAPES) ?? (f.has('shape') ? undefined : f.bad('shape', `is missing: one of ${quote(SHAPES)}.`));
    if (!shape) return null;
    const out: BoardShape = {
      shape, name: f.text('name'), at: vec(f, 'at') ?? [0, 0, 0],
      spin: spin((f.numbers('rotate', 3) as Vec3 | undefined) ?? [0, 0, 0]),
      seed: f.number('seed', 0, 1e6) ?? 1, grey: f.number('grey', 0, 1) ?? 0.75, lines: f.flag('lines') ?? true,
    };
    const need = (key: string, v: unknown) => { if (v === undefined && !f.has(key)) f.bad(key, `is needed for a ${shape}.`); };
    const positive = (key: string) => f.number(key, 1e-4, 1e5);
    if (shape === 'box' || shape === 'panel') {
      const s = f.numbers('size', 3) as Vec3 | undefined;
      need('size', s);
      if (s && !s.every((n) => n > 0)) f.bad('size', 'must be three lengths above 0.');
      out.size = s ? swapped(s) : [1, 1, 1];
    }
    if (shape === 'cylinder' || shape === 'cone' || shape === 'tube' || shape === 'sphere' || shape === 'flame' || shape === 'smoke' || shape === 'trail') {
      out.radius = positive('radius');
      need('radius', out.radius);
      out.radius ??= 1;
    }
    if (shape === 'cone' || shape === 'trail') out.radius2 = f.number('radius2', 0, 1e5);
    if (shape === 'cylinder' || shape === 'cone' || shape === 'tube') {
      out.height = positive('height');
      need('height', out.height);
      out.height ??= 1;
    }
    if (shape === 'tube') {
      const arc = f.numbers('arc', 2);
      if (arc && !(arc[1] > arc[0] && arc[1] - arc[0] <= 360)) f.bad('arc', 'must be [from, to] in degrees, at most one full turn.');
      out.arc = (arc as [number, number] | undefined) ?? [0, 360];
    }
    if (shape === 'flame' || shape === 'trail') {
      out.to = vec(f, 'to');
      need('to', out.to);
      out.to ??= [0, 1, 0];
    }
    if (shape === 'panel' && f.has('hole')) {
      const h = new Fields(f.raw('hole'), `${where}.hole`, problems);
      const s = h.numbers('size', 2);
      if (!s) { if (!h.has('size')) h.bad('size', 'is missing: [width, height] of the hole.'); }
      else if (!s.every((n) => n > 0)) h.bad('size', 'must be two lengths above 0.');
      out.hole = { at: (h.numbers('at', 2) as [number, number] | undefined) ?? [0, 0], size: (s as [number, number] | undefined) ?? [0.5, 0.5], kind: h.choice('kind', ['round', 'square', 'torn']) ?? 'square' };
      h.end();
      // With z up, "across" of a side wall and "up" of a floor count along the file's y, which points the other way here.
      if (zUp && out.size![0] < out.size![1] && out.size![0] < out.size![2]) out.hole.at = [-out.hole.at[0], out.hole.at[1]];
      else if (zUp && out.size![1] <= out.size![0] && out.size![1] <= out.size![2]) out.hole.at = [out.hole.at[0], -out.hole.at[1]];
      // In the panel's own plane: across, and up. A panel is as thin as its shortest side.
      const [a, b] = panelSides(out.size!);
      if (s && (Math.abs(out.hole.at[0]) + s[0] / 2 >= a / 2 || Math.abs(out.hole.at[1]) + s[1] / 2 >= b / 2)) f.bad('hole', `must lie inside the panel, which is ${a} wide and ${b} high; "at" counts from its middle.`);
    }
    if (shape === 'smoke' || shape === 'debris') {
      const spread = f.numbers('spread', 3) as Vec3 | undefined;
      out.spread = spread && swapped(spread);
      if (shape === 'debris') need('spread', out.spread);
    }
    if (shape === 'smoke' || shape === 'debris' || shape === 'trail') out.count = f.number('count', 1, 400);
    if (shape === 'debris') { const s = positive('radius'); need('radius', s); out.radius = s ?? 0.2; }
    if (shape === 'ground') { out.radius = positive('radius'); out.rough = f.number('rough', 0, 1e4) ?? 0; }
    if (shape === 'model') out.model = needModel(f, 'model');
    f.end();
    return out;
  };

  // Named sets, used by several shots.
  const sets: Record<string, BoardShape[]> = {};
  const setList = new Fields(top.raw('sets') ?? {}, 'sets', problems);
  for (const [name, value] of Object.entries(setList.data)) {
    if (name.startsWith('_')) continue;
    if (!Array.isArray(value)) { problems.push(`sets.${name}: must be a list of shapes, got ${show(value)}.`); continue; }
    sets[name] = value.map((v, i) => readShape(v, `sets.${name}[${i}]`)).filter((s) => s !== null);
  }

  const readShot = (value: unknown, index: number): BoardShot => {
    const named = value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string' ? (value as { id: string }).id : '';
    const f = new Fields(value, named ? `shot "${named}"` : `shots[${index}]`, problems);
    const where = f.where;
    const id = f.text('id', true) ?? `shot-${index + 1}`;
    if (!ID_RE.test(id) || RESERVED_RE.test(id)) f.bad('id', 'must be 1 to 64 letters, numbers, "-" or "_" (it is used as a file name).');
    const rawNumber = f.raw('number');
    if (rawNumber !== undefined && !(typeof rawNumber === 'number' || (typeof rawNumber === 'string' && rawNumber.trim() && rawNumber.length <= 8))) f.bad('number', 'must be a number or a short text such as "3A".');
    const fill = f.choice('fill', ['black', 'white']);

    // Figures
    const figures: BoardFigure[] = [];
    const figureValues = f.list('figures');
    const names: string[] = [];
    for (const v of figureValues) {
      const o = v as { name?: unknown; model?: unknown } | string;
      const n = typeof o === 'string' ? o : typeof o?.name === 'string' ? o.name.trim() : typeof o?.model === 'string' ? o.model.trim() : '';
      names.push(n);
    }
    const aim = (g: Fields, key: string): Aim | undefined => {
      const v = g.raw(key);
      if (v === undefined) return undefined;
      if (Array.isArray(v)) {
        const p = g.numbers(key, 3) as Vec3 | undefined;
        return p && { point: turned(p) };
      }
      if (typeof v !== 'string') return g.bad(key, `must be a point [x, y, z], a figure's name, or "figure:Bone", got ${show(v)}.`);
      const at = names.includes(v.trim()) ? -1 : v.indexOf(':');
      const figure = (at < 0 ? v : v.slice(0, at)).trim();
      if (!names.includes(figure)) return g.bad(key, `names no figure of this shot: ${show(figure)}. Figures: ${names.join(', ') || 'none'}.`);
      const bone = at < 0 ? undefined : v.slice(at + 1).trim();
      return bone ? { figure, bone } : { figure };
    };
    const taken = new Set<string>();
    for (const [i, v] of figureValues.entries()) {
      const g = new Fields(typeof v === 'string' ? { model: v } : v, `${where}, figure ${names[i] ? `"${names[i]}"` : i + 1}`, problems);
      const model = needModel(g, 'model');
      const name = g.text('name') ?? model;
      if (taken.has(name)) problems.push(`${where}: two figures are called "${name}". Give each its own "name".`);
      taken.add(name);
      const at = g.raw('at');
      const spot = Array.isArray(at) && at.length === 2 && at.every((n) => typeof n === 'number' && Number.isFinite(n))
        ? (zUp ? [at[0], 0, -at[1]] : [at[0], 0, at[1]]) as Vec3
        : vec(g, 'at') ?? [0, 0, 0];
      const bones: Record<string, Vec3> = {};
      if (g.has('bones')) {
        const b = new Fields(g.raw('bones'), `${g.where}, bones`, problems);
        for (const key of Object.keys(b.data)) {
          const deg = b.numbers(key, 3) as Vec3 | undefined;
          if (deg?.some((d) => Math.abs(d) > 180)) b.bad(key, 'must be degrees from -180 to 180.');
          else if (deg) bones[key] = deg;
        }
        if (Object.keys(b.data).length > MAX_BONE_CHANGES) g.bad('bones', `changes ${Object.keys(b.data).length} bones; at most ${MAX_BONE_CHANGES}. Make a new pose in Blender instead and export it as a clip.`);
      }
      let mix: BoardFigure['mix'];
      if (g.has('mix')) {
        const m = new Fields(g.raw('mix'), `${g.where}, mix`, problems);
        mix = { clip: clip(m, 'clip', true) ?? '', time: m.number('time', 0, 1e5) ?? 0, from: m.names('from') ?? [] };
        if (!mix.from.length && !m.has('from')) m.bad('from', 'is missing: the bone (or bones) from which on the second clip is used.');
        m.end();
      }
      figures.push({
        name, model, clip: clip(g, 'clip') ?? null, time: g.number('time', 0, 1e5) ?? 0, mix, bones,
        at: spot, place: g.choice('place', ['ground', 'origin']) ?? 'ground',
        turn: g.number('turn', -3600, 3600) ?? 0, face: aim(g, 'face'),
        lean: g.number('lean', -360, 360) ?? 0, roll: g.number('roll', -360, 360) ?? 0,
        hide: g.names('hide'), only: g.names('only'),
      });
      g.end();
    }

    // Set
    const set: BoardShape[] = [];
    const rawSet = f.raw('set');
    for (const [i, v] of (rawSet === undefined ? [] : Array.isArray(rawSet) ? rawSet : [rawSet]).entries()) {
      if (typeof v === 'string') {
        if (Object.hasOwn(sets, v)) set.push(...sets[v]);
        else f.bad('set', `names no set of this board: ${show(v)}. Sets: ${nearestNames(Object.keys(sets), v) || 'none yet'}.`);
      } else {
        const s = readShape(v, `${where}, set[${i}]`);
        if (s) set.push(s);
      }
    }

    // Camera
    const c = new Fields(f.raw('camera') ?? {}, `${where}, camera`, problems);
    const from = vec(c, 'from');
    const camera: BoardCamera = {
      lens: c.number('lens', 8, 600), roll: c.number('roll', -180, 180) ?? 0, from, at: aim(c, 'at'),
      offset: vec(c, 'offset') ?? [0, 0, 0], zoom: c.number('zoom', 0.05, 50) ?? 1,
    };
    const framing = c.choice('framing', FRAMINGS);
    const on = c.names('on');
    const over = c.text('over');
    for (const n of [...(on ?? []), ...(over ? [over] : [])]) if (!names.includes(n)) c.bad(on?.includes(n) ? 'on' : 'over', `names no figure of this shot: ${show(n)}. Figures: ${names.join(', ') || 'none'}.`);
    const side = c.raw('side');
    let sideDeg: number | undefined;
    if (typeof side === 'number' && Number.isFinite(side)) sideDeg = side;
    else if (side !== undefined) {
      const key = String(side).trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (Object.hasOwn(SIDES, key)) sideDeg = SIDES[key as keyof typeof SIDES];
      else c.bad('side', `must be degrees or one of ${quote(Object.keys(SIDES))}, got ${show(side)}.`);
    }
    const height = typeof c.data.height === 'number' ? c.number('height', -89, 89) : c.choice('height', HEIGHTS);
    if (from) {
      if (framing || on || over || side !== undefined || height !== undefined) problems.push(`${c.where}: use either "from" and "at", or "framing" with "on", "side" and "height", not both.`);
      if (!camera.at && !c.has('at')) c.bad('at', 'is missing: where the camera looks, as a point, a figure or "figure:Bone".');
    } else if (!fill) {
      if (camera.at) problems.push(`${c.where}: "at" needs "from". To frame a figure without placing the camera, use "framing" and "on".`);
      if (!names.length) problems.push(`${c.where}: this shot has no figure to frame, so the camera needs "from" and "at".`);
      camera.framing = framing ?? 'full';
      camera.on = on ?? (names.length ? (camera.framing === 'over_shoulder' ? names.filter((n) => n !== over).slice(0, 1) : ['close_up', 'extreme_close_up', 'medium'].includes(camera.framing) ? names.slice(0, 1) : names) : []);
      camera.side = sideDeg;
      camera.height = height ?? 'eye';
      if (camera.framing === 'over_shoulder') {
        camera.over = over ?? names.find((n) => !camera.on!.includes(n));
        if (!camera.over && names.length) problems.push(`${c.where}: "over_shoulder" needs two figures: "over" (whose shoulder) and "on" (who is seen).`);
      } else if (over) c.bad('over', 'only goes with framing "over_shoulder".');
    }
    c.end();

    const light = vec(f, 'light');
    if (light && Math.hypot(...light) < 1e-6) f.bad('light', 'must not be [0, 0, 0].');

    // Words
    const at2 = (g: Fields, key: string) => {
      const v = g.raw(key);
      if (v === undefined) return undefined;
      return isPoint(v) ? v : g.bad(key, `must be [across, down] as fractions of the picture (0 to 1), got ${show(v)}.`);
    };
    const many = (key: string) => {
      const v = f.raw(key);
      return v === undefined ? [] : Array.isArray(v) ? v : [v];
    };
    const dialogue = many('dialogue').map((v, i): BoardLine => {
      const g = new Fields(typeof v === 'string' ? { text: v } : v, `${where}, dialogue ${i + 1}`, problems);
      const tail = g.data.tail === false ? (g.raw('tail'), false as const) : at2(g, 'tail');
      const line = { who: g.text('who'), text: g.text('text', true) ?? '', style: g.choice('style', BALLOONS) ?? 'speech' as const, at: at2(g, 'at'), tail };
      g.end();
      return line;
    });
    const captions = many('caption').map((v, i): BoardCaption => {
      const g = new Fields(typeof v === 'string' ? { text: v } : v, `${where}, caption ${i + 1}`, problems);
      const line = { text: g.text('text', true) ?? '', at: at2(g, 'at'), dark: g.flag('dark') ?? false };
      g.end();
      return line;
    });
    const sounds = many('sound').map((v, i): BoardSound => {
      const g = new Fields(typeof v === 'string' ? { text: v } : v, `${where}, sound ${i + 1}`, problems);
      const line = { text: g.text('text', true) ?? '', at: at2(g, 'at'), size: g.number('size', 0.02, 1) ?? 0.2, turn: g.number('turn', -90, 90) ?? -8, white: g.flag('white') ?? fill === 'black' };
      g.end();
      return line;
    });
    const effects = many('effects').map((v, i): BoardEffect | null => {
      const g = new Fields(typeof v === 'string' ? { kind: v } : v, `${where}, effect ${i + 1}`, problems);
      const kind = g.choice('kind', EFFECTS) ?? (g.has('kind') ? undefined : g.bad('kind', `is missing: one of ${quote(EFFECTS)}.`));
      if (!kind) return null;
      const count = kind === 'focus' || kind === 'speed' || kind === 'snow' ? g.number('count', 1, 2000) : undefined;
      const out: BoardEffect = kind === 'focus' ? { kind, at: at2(g, 'at') ?? [0.5, 0.5], count: count ?? 110 }
        : kind === 'speed' ? { kind, angle: g.number('angle', -360, 360) ?? 0, count: count ?? 70 }
          : kind === 'snow' ? { kind, count: count ?? 120, size: g.number('size', 0.0005, 0.1) ?? 0.004 }
            : { kind, at: at2(g, 'at') ?? [0.5, 0.5], size: g.number('size', 0.05, 3) ?? 1 };
      g.end();
      return out;
    }).filter((e) => e !== null);

    const rawMove = f.raw('move');
    let move: BoardShot['move'] = { kind: 'still', amount: 0.12 };
    if (typeof rawMove === 'string') {
      const key = rawMove.trim().toLowerCase().replace(/[\s-]+/g, '_');
      // Anything else is a note for the reader; the picture then stands still in the video.
      move = (MOVES as readonly string[]).includes(key) ? { ...move, kind: key as BoardShot['move']['kind'] } : { ...move, note: rawMove.trim() || undefined };
    } else if (rawMove !== undefined) {
      const m = new Fields(rawMove, `${where}, move`, problems);
      move = { kind: m.choice('kind', MOVES) ?? 'still', note: m.text('note'), amount: m.number('amount', 0, 0.5) ?? 0.12 };
      m.end();
    }

    const shot: BoardShot = {
      id, number: rawNumber === undefined ? String(index + 1) : String(rawNumber).trim(), title: f.text('title'),
      seconds: f.number('seconds', 0.1, 600) ?? 3, size: f2size(f, 'size'), figures, set, camera,
      light: light ?? [0.5, 0.75, 0.55], dark: f.number('dark', 0, 1) ?? 0, action: f.text('action'),
      dialogue, captions, sounds, effects, move, blackAfter: f.number('black_after', 0, 60) ?? 0, fill,
    };
    f.end();
    return shot;
  };

  function clip(f: Fields, key: string, required = false): string | undefined {
    const v = f.raw(key);
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return String(v);
    f.used.add(key);
    return f.text(key, required);
  }

  const rawShots = top.list('shots');
  if (!rawShots.length && Array.isArray(top.data.shots ?? [])) problems.push('board: "shots" is empty. A board needs at least one shot.');
  if (rawShots.length > MAX_SHOTS) problems.push(`board: ${rawShots.length} shots; at most ${MAX_SHOTS} in one board.`);
  const shots = rawShots.slice(0, MAX_SHOTS).map(readShot);
  const seen = new Map<string, string>();
  for (const s of shots) {
    // Files of ids that differ only in case would replace each other on Windows and macOS.
    const key = s.id.toLowerCase();
    if (seen.has(key)) problems.push(`shots: the id "${s.id}" is used twice${seen.get(key) === s.id ? '' : ' (upper and lower case count as the same)'}. Ids never change, so give the newer shot another one.`);
    seen.set(key, s.id);
  }

  const pages = top.list('pages').map((v, i): BoardPage => {
    const f = new Fields(Array.isArray(v) ? { rows: v } : v, `pages[${i}]`, problems);
    const rows = f.list('rows').map((r, j) => {
      const g = new Fields(Array.isArray(r) ? { panels: r } : r, `pages[${i}], row ${j + 1}`, problems);
      const panels = g.list('panels').map((p, k): BoardPanel => {
        const h = new Fields(typeof p === 'string' ? { shot: p } : p, `pages[${i}], row ${j + 1}, panel ${k + 1}`, problems);
        const shot = h.text('shot', true) ?? '';
        if (shot && !shots.some((s) => s.id === shot)) h.bad('shot', `names no shot: ${show(shot)}. Shots: ${nearestNames(shots.map((s) => s.id), shot).replace(/;.*\)$/, ')')}.`);
        const panel = { shot, width: h.number('width', 0.01, 100) ?? 1 };
        h.end();
        return panel;
      });
      if (!panels.length) problems.push(`${g.where}: has no panels.`);
      const row = { height: g.number('height', 0.01, 100) ?? 1, panels };
      g.end();
      return row;
    });
    if (!rows.length) problems.push(`${f.where}: has no rows.`);
    const page = { rows, number: f.text('number') };
    f.end();
    return page;
  });

  const p = new Fields(top.raw('page') ?? {}, 'page', problems);
  const page: Board['page'] = {
    size: f2size(p, 'size') ?? [1600, 2400], margin: p.number('margin', 0, 400) ?? 80, gutter: p.number('gutter', 0, 200) ?? 26,
    reading: p.choice('reading', ['left_to_right', 'right_to_left']) ?? 'left_to_right',
  };
  p.end();
  const s = new Fields(top.raw('sheet') ?? {}, 'sheet', problems);
  const columns = s.number('columns', 1, 6);
  if (columns !== undefined && !Number.isInteger(columns)) s.bad('columns', 'must be a whole number.');
  const sheet: Board['sheet'] = { size: s.choice('size', SHEET_SIZES) ?? 'a4', columns };
  s.end();

  const board: Board = {
    title: top.text('title') ?? 'Storyboard', dir, size, look: top.choice('look', LOOKS) ?? 'sketch', models, shots, pages, page, sheet,
  };
  top.end();
  if (problems.length) throw new BoardError(problems);
  return board;
}

/** A panel's width and height: its two longer sides, height last where that is one of them. */
export function panelSides([x, y, z]: Vec3): [number, number] {
  return y <= x && y <= z ? [x, z] : x <= z ? [z, y] : [x, y];
}

/** Reads a board file, or takes the board itself. Model paths count from the file's folder. */
export function readBoard(source: string | object, cwd = process.cwd()): { board: Board; file?: string; raw: Record<string, unknown> } {
  if (typeof source !== 'string') return { board: parseBoard(source, cwd), raw: source as Record<string, unknown> };
  const file = path.resolve(cwd, source);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`Board file not found: ${file}`);
  }
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  return { board: parseBoard(raw, path.dirname(file)), file, raw };
}
