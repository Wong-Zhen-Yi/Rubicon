// The Bob script behind wrap_3d_plate: a shell of flat facets round a limb (from web/wrap-geom.js), cut to an outline.
// The script is saved next to the plate, so holes, bevels or a material can be added by hand afterwards.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface WrapRing {
  s: number;
  points: [number, number][];
}

/** One straight cut through the plate. Points are in the plate's own space, in model units. */
export interface WrapOutline {
  /** "facing": [side, along]; "side": [out, along]; "end": [side, out]. */
  view: 'facing' | 'side' | 'end';
  points: [number, number][];
  /** True cuts this shape away; false (default) keeps only what lies inside it. */
  cut: boolean;
}

export interface WrapShell {
  start: number;
  end: number;
  arc: [number, number];
  inner: WrapRing[];
  outer: WrapRing[];
  radius: number;
}

const RAD = Math.PI / 180;
const MARK = '# Made by wrap_3d_plate';

const num = (x: number) => String(Number(x.toPrecision(10)) || 0);
const pair = (x: number, y: number) => `(${num(x)},${num(y)})`;

/** Reads the `outline` option: a list of [x, y] points, one shape, or a list of shapes. */
export function readOutlines(raw: unknown): WrapOutline[] {
  if (raw === undefined || raw === null) return [];
  const isPoint = (p: unknown) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n));
  const list = Array.isArray(raw) ? (raw.length && Array.isArray(raw[0]) ? [{ points: raw }] : raw) : [raw];
  return list.map((item: any, i) => {
    const view = item?.view ?? 'facing';
    if (!['facing', 'side', 'end'].includes(view)) throw new Error(`outline ${i + 1}: "view" must be "facing", "side" or "end".`);
    if (!Array.isArray(item?.points) || item.points.length < 3 || !item.points.every(isPoint)) {
      throw new Error(`outline ${i + 1}: "points" must be at least 3 points [x, y].`);
    }
    if (item.cut !== undefined && typeof item.cut !== 'boolean') throw new Error(`outline ${i + 1}: "cut" must be true or false.`);
    const odd = Object.keys(item).filter((k) => !['view', 'points', 'cut'].includes(k));
    if (odd.length) throw new Error(`outline ${i + 1}: unknown "${odd.join('", "')}". Use view, points and cut.`);
    return { view, points: item.points, cut: item.cut === true };
  });
}

/** Bob axes: x to the plate's side, z along the limb, and the plate faces -y. In the .glb that is x, y and +z. */
export function wrapPlateScript(shell: WrapShell, opts: { name: string; color: [number, number, number]; outlines: WrapOutline[]; about: string[] }): string {
  const loft = (rings: WrapRing[]) => {
    const outlines = rings.map((r) => `    [${r.points.map(([u, v]) => pair(v, -u)).join(', ')}],`);
    return `loft([\n${outlines.join('\n')}\n  ], z=[${rings.map((r) => num(r.s)).join(', ')}])`;
  };
  const far = shell.radius * 1.5;
  const [a0, a1] = shell.arc;
  const full = a1 - a0 >= 360 - 1e-9;
  const steps = Math.max(2, Math.ceil((a1 - a0) / 45));
  const fan: string[] = full ? [] : [pair(0, 0)];
  for (let i = 0; i < (full ? 8 : steps + 1); i++) {
    const a = full ? 22.5 + i * 45 : a0 + ((a1 - a0) * i) / steps;
    fan.push(pair(far * Math.sin(a * RAD), -far * Math.cos(a * RAD)));
  }
  const lines = [
    ...opts.about.map((l) => `# ${l}`),
    '# x: to the side, z: along the limb, -y: the way the plate faces. Distances from the limb\'s centre line.',
    `_outer = ${loft(shell.outer)}`,
    `_inner = ${loft(shell.inner)}`,
    '# How far round and along the limb the plate goes.',
    `_reach = extrude2d([${fan.join(', ')}], ${num(shell.start)}, ${num(shell.end)})`,
  ];
  let body = '(_outer - _inner) * _reach';
  opts.outlines.forEach((o, i) => {
    const pts = o.points.map(([x, y]) => pair(x, o.view === 'end' ? -y : y)).join(', ');
    // Drawn flat, then stood up: seen from the front x is the side, seen from the side x is outwards.
    const shape = o.view === 'end'
      ? `extrude2d([${pts}], ${num(shell.start - far)}, ${num(shell.end + far)})`
      : `extrude2d([${pts}], ${num(-far)}, ${num(far)}) | rot(90, 0, ${o.view === 'side' ? -90 : 0})`;
    lines.push(`_shape${i + 1} = ${shape}`);
    body = `(${body}) ${o.cut ? '-' : '*'} _shape${i + 1}`;
  });
  lines.push(`${opts.name} = (${body})`, `  | mat("plate", color=(${opts.color.map(num).join(', ')}), roughness=0.55)`);
  const text = lines.join('\n') + '\n';
  return `${MARK} (${digest(text)}). Changed by hand? Then the tool won't write over it.\n${text}`;
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** Throws when a script is in the way that the tool didn't write, or that someone has changed since. */
export function checkScriptFree(file: string): void {
  if (!fs.existsSync(file)) return;
  const old = fs.readFileSync(file, 'utf8');
  const cut = old.indexOf('\n') + 1;
  if (old.startsWith(`${MARK} (${digest(old.slice(cut))})`)) return;
  throw new Error(`${path.basename(file)} is already there and was changed by hand or made by something else. Choose another output_path, or move that file away.`);
}
