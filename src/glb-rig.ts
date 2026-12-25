// Adds a skeleton and moving clips to a .glb, or edits the clips it already has. Parts are bound through glTF skins:
// a rigid part follows one joint, a flexible part blends between several. Vertices, normals, materials and textures
// are left as they are, so the model at rest looks the same as before.
import fs from 'node:fs';
import path from 'node:path';

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
/** 4x4 matrix, column by column as glTF stores it. */
type Mat4 = number[];

export interface RigJoint {
  name: string;
  /** Joint this one hangs from; leave out for a root. */
  parent?: string;
  /** Where the joint sits when the model is at rest: [x, y, z], or "part:Name" for the middle of that part. */
  position: Vec3 | string;
}

export interface RigBinding {
  /** Part names, exact or with * as a wildcard ("*" = every part not bound yet). */
  parts: string | string[];
  /** Rigid: the one joint the parts follow. */
  bone?: string;
  /** Flexible: the joints the parts bend between. */
  bones?: string[];
  /** Flexible: width of the soft zone in model units (default: half the shortest distance between the joints). */
  blend?: number;
  /** Flexible: "joint" blends across each joint of a chain, "distance" by how near each bone is. Default: "joint" for a chain. */
  by?: 'joint' | 'distance';
}

export interface RigTrack {
  /** [time, x, y, z]: degrees round the model's x, then y, then z axis, away from the rest pose. */
  rotation?: number[][];
  /** [time, x, y, z]: distance moved from the rest place, in model units. */
  move?: number[][];
  /** [time, s] or [time, x, y, z]: size, 1 = as built. */
  scale?: number[][];
}

export interface RigClip {
  name: string;
  /** Between keys: "linear" (default), "smooth" (slows into and out of every key) or "step" (holds, then jumps). */
  ease?: 'linear' | 'smooth' | 'step';
  /** When the clip exists already: "replace" it (default) or "merge", which changes only the tracks given here. */
  mode?: 'replace' | 'merge';
  tracks: Record<string, RigTrack>;
}

export interface RigSpec {
  /** Which axis points up in every position, rotation and move here: "y" as in the .glb (default) or "z" as in Bob scripts. */
  up?: 'y' | 'z';
  joints?: RigJoint[];
  bind?: RigBinding[];
  clips?: RigClip[];
  remove_clips?: string[];
  /** Drop the skeleton and clips the file has and build the ones given here. */
  replace_rig?: boolean;
  /** Return these clips as keyframes in the format of `clips`, ready to edit. */
  read_clips?: string[];
}

export interface RigClipInfo {
  name: string;
  duration: number;
  joints: string[];
  status?: 'added' | 'replaced' | 'merged';
}

export interface RigReport {
  joints: { name: string; parent: string | null; position: Vec3 }[];
  parts: { name: string; bones: string[]; vertices: number; blendedVertices?: number; blend?: number }[];
  clips: RigClipInfo[];
  removedClips?: string[];
  /** Box of the model at rest, in the axes of the request. */
  bounds: { min: Vec3; max: Vec3 };
  readClips?: RigClip[];
  warnings: string[];
}

/** Frames per second written for clips with ease "smooth". */
const SMOOTH_FPS = 30;
/** Largest turn between two written keys. A key pair further apart gets keys in between, so 0 to 360 is a full turn. */
const MAX_STEP_DEG = 45;
const NAME_RE = /^[A-Za-z0-9_-]+$/;

// ---------- Small matrix and quaternion helpers ----------

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/** Inverse of a matrix whose last row is 0 0 0 1. */
function invert(m: Mat4): Mat4 {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(1 / det)) throw new Error('A part or joint of this file is scaled to zero, so nothing can be bound to it.');
  const k = 1 / det;
  const n = [A * k, (c * h - b * i) * k, (b * f - c * e) * k, B * k, (a * i - c * g) * k, (c * d - a * f) * k, C * k, (b * g - a * h) * k, (a * e - b * d) * k];
  return [
    n[0], n[1], n[2], 0, n[3], n[4], n[5], 0, n[6], n[7], n[8], 0,
    -(n[0] * x + n[3] * y + n[6] * z), -(n[1] * x + n[4] * y + n[7] * z), -(n[2] * x + n[5] * y + n[8] * z), 1,
  ];
}

function apply(m: Mat4, p: ArrayLike<number>, at = 0): Vec3 {
  const x = p[at], y = p[at + 1], z = p[at + 2];
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const round = (n: number, places = 6) => {
  const k = 10 ** places;
  return Math.round(n * k) / k + 0;
};

function quatMul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** Turn round x, then y, then z, each about the fixed axes (the order Bob's rot() uses). */
function eulerToQuat(deg: Vec3): Quat {
  const [x, y, z] = deg.map((d) => (d * Math.PI) / 360);
  return quatMul([0, 0, Math.sin(z), Math.cos(z)], quatMul([0, Math.sin(y), 0, Math.cos(y)], [Math.sin(x), 0, 0, Math.cos(x)]));
}

/** The angles of `q`, chosen as near as possible to `near` so a long turn reads as one. */
function quatToEuler(q: Quat, near: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const r20 = 2 * (x * z - w * y), r21 = 2 * (y * z + w * x), r22 = 1 - 2 * (x * x + y * y);
  const r10 = 2 * (x * y + w * z), r00 = 1 - 2 * (y * y + z * z);
  const d = 180 / Math.PI;
  const flat = Math.abs(r20) > 0.999999;
  const a: Vec3 = flat
    ? [Math.atan2(-2 * (y * z - w * x), 1 - 2 * (x * x + z * z)) * d, r20 < 0 ? 90 : -90, 0]
    : [Math.atan2(r21, r22) * d, Math.asin(Math.max(-1, Math.min(1, -r20))) * d, Math.atan2(r10, r00) * d];
  const choices: Vec3[] = [a, [a[0] + 180, 180 - a[1], a[2] + 180]];
  const nearest = choices.map((c) => c.map((v, i) => v + 360 * Math.round((near[i] - v) / 360)) as Vec3);
  const cost = (c: Vec3) => Math.abs(c[0] - near[0]) + Math.abs(c[1] - near[1]) + Math.abs(c[2] - near[2]);
  return cost(nearest[1]) < cost(nearest[0]) - 1e-6 ? nearest[1] : nearest[0];
}

/** Request axes to glTF axes and back. With "z" up, x stays, z becomes y and y becomes -z. */
const toFile = (up: 'y' | 'z', v: Vec3): Vec3 => (up === 'z' ? [v[0], v[2], -v[1]] : v);
const fromFile = (up: 'y' | 'z', v: Vec3): Vec3 => (up === 'z' ? [v[0], -v[2], v[1]] : v);

// ---------- The .glb container ----------

const MAX_JSON = 256 * 1024 * 1024;

class Glb {
  json: any;
  private bin: Buffer;
  private added: Buffer[] = [];
  private addedLength = 0;

  constructor(bytes: Buffer) {
    if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67) {
      throw new Error('Not a .glb file. Joints and clips can only be written into .glb; export the model as .glb first.');
    }
    if (bytes.readUInt32LE(4) !== 2) throw new Error(`This .glb is version ${bytes.readUInt32LE(4)}; only version 2 is supported.`);
    let at = 12;
    let json: Buffer | null = null;
    let bin: Buffer | null = null;
    while (at + 8 <= bytes.length) {
      const size = bytes.readUInt32LE(at);
      const type = bytes.readUInt32LE(at + 4);
      if (at + 8 + size > bytes.length) throw new Error('This .glb is cut short: a block is longer than the file.');
      const body = bytes.subarray(at + 8, at + 8 + size);
      if (type === 0x4e4f534a && !json) json = body;
      else if (type === 0x004e4942 && !bin) bin = body;
      at += 8 + size + ((4 - (size % 4)) % 4);
    }
    if (!json || json.length > MAX_JSON) throw new Error('This .glb has no readable description of its contents.');
    try {
      this.json = JSON.parse(json.toString('utf8'));
    } catch {
      throw new Error('This .glb is damaged: its description is not valid JSON.');
    }
    this.bin = bin ?? Buffer.alloc(0);
    const buffers = this.json.buffers ?? [];
    if (buffers.length > 1 || buffers[0]?.uri) {
      throw new Error('This .glb keeps some of its data in other files. Save it as one self-contained .glb first.');
    }
    for (const key of ['nodes', 'meshes', 'accessors', 'bufferViews']) this.json[key] ??= [];
    this.json.scenes ??= [{ nodes: [] }];
  }

  get scene(): any {
    return this.json.scenes[this.json.scene ?? 0];
  }

  /** The file's data with everything added so far at its end. */
  private data(): Buffer {
    if (this.added.length) {
      this.bin = Buffer.concat([this.bin, Buffer.alloc((4 - (this.bin.length % 4)) % 4), ...this.added]);
      this.added = [];
      this.addedLength = 0;
    }
    return this.bin;
  }

  /** Reads an accessor as plain numbers. */
  read(index: number): Float64Array {
    const acc = this.json.accessors[index];
    const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[acc?.type as string];
    if (!acc || !width) throw new Error('This .glb is damaged: a list of numbers is missing.');
    const bin = this.data();
    if (acc.sparse) throw new Error('This .glb stores its points in the "sparse" form, which this tool can\'t read. Save it again without it.');
    const out = new Float64Array(acc.count * width);
    if (acc.bufferView === undefined) {
      if (Object.keys(acc.extensions ?? {}).length || this.packed) throw new Error(PACKED);
      return out;
    }
    const view = this.json.bufferViews[acc.bufferView];
    if (view.extensions && Object.keys(view.extensions).some((k) => k.includes('meshopt'))) throw new Error(PACKED);
    const size = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[acc.componentType as number];
    if (!size) throw new Error('This .glb is damaged: unknown number format.');
    const stride = view.byteStride || size * width;
    const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    if (acc.count && start + stride * (acc.count - 1) + size * width > bin.length) throw new Error('This .glb is damaged: its data is shorter than it says.');
    const get = (at: number): number => {
      switch (acc.componentType) {
        case 5120: return acc.normalized ? Math.max(bin.readInt8(at) / 127, -1) : bin.readInt8(at);
        case 5121: return acc.normalized ? bin.readUInt8(at) / 255 : bin.readUInt8(at);
        case 5122: return acc.normalized ? Math.max(bin.readInt16LE(at) / 32767, -1) : bin.readInt16LE(at);
        case 5123: return acc.normalized ? bin.readUInt16LE(at) / 65535 : bin.readUInt16LE(at);
        case 5125: return bin.readUInt32LE(at);
        default: return bin.readFloatLE(at);
      }
    };
    for (let i = 0; i < acc.count; i++) {
      for (let k = 0; k < width; k++) out[i * width + k] = get(start + i * stride + k * size);
    }
    return out;
  }

  private get packed(): boolean {
    return (this.json.extensionsUsed ?? []).includes('KHR_draco_mesh_compression');
  }

  /** Adds a list of numbers to the file and returns its accessor. */
  add(data: Float32Array | Uint16Array | Uint8Array, type: string, opts: { target?: number; range?: boolean } = {}): number {
    const width = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 }[type]!;
    const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const pad = (4 - (raw.length % 4)) % 4;
    const offset = this.bin.length + ((4 - (this.bin.length % 4)) % 4) + this.addedLength;
    this.added.push(raw, Buffer.alloc(pad));
    this.addedLength += raw.length + pad;
    this.json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.length, ...(opts.target ? { target: opts.target } : {}) });
    const componentType = data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : 5121;
    const acc: any = { bufferView: this.json.bufferViews.length - 1, componentType, count: data.length / width, type };
    if (opts.range) {
      acc.min = Array.from({ length: width }, (_, k) => data.reduce((m: number, v: number, i: number) => (i % width === k && v < m ? v : m), Infinity));
      acc.max = Array.from({ length: width }, (_, k) => data.reduce((m: number, v: number, i: number) => (i % width === k && v > m ? v : m), -Infinity));
    }
    this.json.accessors.push(acc);
    return this.json.accessors.length - 1;
  }

  /** The finished file, without the numbers nothing refers to any more. */
  bytes(): Buffer {
    const bin = this.compact(this.data());
    if (bin.length) this.json.buffers = [{ ...(this.json.buffers?.[0] ?? {}), byteLength: bin.length }];
    for (const key of ['nodes', 'meshes', 'accessors', 'bufferViews', 'skins', 'animations']) {
      if (Array.isArray(this.json[key]) && !this.json[key].length) delete this.json[key];
    }
    let text = Buffer.from(JSON.stringify(this.json), 'utf8');
    text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
    const head = Buffer.alloc(20);
    head.writeUInt32LE(0x46546c67, 0);
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(20 + text.length + (bin.length ? 8 + bin.length : 0), 8);
    head.writeUInt32LE(text.length, 12);
    head.writeUInt32LE(0x4e4f534a, 16);
    if (!bin.length) return Buffer.concat([head, text]);
    const binHead = Buffer.alloc(8);
    binHead.writeUInt32LE(bin.length, 0);
    binHead.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([head, text, binHead, bin]);
  }

  /** Leaves out unused accessors and data. Skipped when an extension may point at data in a way not known here. */
  private compact(bin: Buffer): Buffer {
    const j = this.json;
    const plain = /^(KHR_materials_|KHR_texture_|KHR_lights_punctual$|KHR_mesh_quantization$|EXT_texture_)/;
    if ((j.extensionsUsed ?? []).some((e: string) => !plain.test(e))) return bin;
    const holders: { owner: any; key: string | number }[] = [];
    const hold = (owner: any, key: string | number) => { if (owner?.[key] !== undefined) holders.push({ owner, key }); };
    for (const mesh of j.meshes) {
      for (const prim of mesh.primitives ?? []) {
        for (const set of [prim.attributes ?? {}, ...(prim.targets ?? [])]) for (const k of Object.keys(set)) hold(set, k);
        hold(prim, 'indices');
      }
    }
    for (const skin of j.skins ?? []) hold(skin, 'inverseBindMatrices');
    for (const anim of j.animations ?? []) for (const s of anim.samplers) { hold(s, 'input'); hold(s, 'output'); }
    const accessors: any[] = [];
    const accMap = new Map<number, number>();
    for (const { owner, key } of holders) {
      const old = owner[key];
      if (!accMap.has(old)) { accMap.set(old, accessors.length); accessors.push(j.accessors[old]); }
      owner[key] = accMap.get(old);
    }
    j.accessors = accessors;
    const views: any[] = [];
    const chunks: Buffer[] = [];
    let at = 0;
    const viewMap = new Map<number, number>();
    const keep = (owner: any) => {
      const old = owner?.bufferView;
      if (old === undefined) return;
      if (!viewMap.has(old)) {
        const v = j.bufferViews[old];
        const body = bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
        const pad = (4 - (body.length % 4)) % 4;
        viewMap.set(old, views.length);
        views.push({ ...v, byteOffset: at });
        chunks.push(body, Buffer.alloc(pad));
        at += body.length + pad;
      }
      owner.bufferView = viewMap.get(old);
    };
    for (const acc of accessors) { keep(acc); keep(acc.sparse?.indices); keep(acc.sparse?.values); }
    for (const image of j.images ?? []) keep(image);
    j.bufferViews = views;
    return Buffer.concat(chunks);
  }
}

const PACKED = 'This .glb stores its points compressed (Draco or meshopt), so a flexible part can\'t be blended. Save it uncompressed first, or bind the part to one bone.';

// ---------- Nodes ----------

interface Trs { t: Vec3; r: Quat; s: Vec3 }

function nodeTrs(node: any): Trs {
  if (!node.matrix) return { t: [...(node.translation ?? [0, 0, 0])] as Vec3, r: [...(node.rotation ?? [0, 0, 0, 1])] as Quat, s: [...(node.scale ?? [1, 1, 1])] as Vec3 };
  const m: Mat4 = node.matrix;
  const s: Vec3 = [Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10])];
  if (m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]) < 0) s[0] = -s[0];
  const [a, b, c, d, e, f, g, h, i] = [m[0] / s[0], m[1] / s[0], m[2] / s[0], m[4] / s[1], m[5] / s[1], m[6] / s[1], m[8] / s[2], m[9] / s[2], m[10] / s[2]];
  const w = Math.sqrt(Math.max(0, 1 + a + e + i)) / 2;
  const x = Math.sqrt(Math.max(0, 1 + a - e - i)) / 2 * (f - h < 0 ? -1 : 1);
  const y = Math.sqrt(Math.max(0, 1 - a + e - i)) / 2 * (g - c < 0 ? -1 : 1);
  const z = Math.sqrt(Math.max(0, 1 - a - e + i)) / 2 * (b - d < 0 ? -1 : 1);
  const l = Math.hypot(x, y, z, w) || 1;
  return { t: [m[12], m[13], m[14]], r: [x / l, y / l, z / l, w / l], s };
}

function nodeMatrix(node: any): Mat4 {
  if (node.matrix) return node.matrix;
  const { t, r: [x, y, z, w], s } = nodeTrs(node);
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + w * z) * s[0], 2 * (x * z - w * y) * s[0], 0,
    2 * (x * y - w * z) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + w * x) * s[1], 0,
    2 * (x * z + w * y) * s[2], 2 * (y * z - w * x) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

function parentsOf(json: any): Map<number, number> {
  const out = new Map<number, number>();
  json.nodes.forEach((n: any, i: number) => { for (const c of n.children ?? []) out.set(c, i); });
  return out;
}

function worldMatrix(json: any, parents: Map<number, number>, node: number): Mat4 {
  let m = nodeMatrix(json.nodes[node]);
  let steps = 0;
  for (let p = parents.get(node); p !== undefined; p = parents.get(p)) {
    if (++steps > 10_000) throw new Error('This .glb is damaged: a node is its own ancestor.');
    m = mul(nodeMatrix(json.nodes[p]), m);
  }
  return m;
}

/** Takes nodes out of the file and renumbers what is left. */
function removeNodes(json: any, gone: Set<number>): void {
  const map = new Map<number, number>();
  json.nodes.forEach((_: any, i: number) => { if (!gone.has(i)) map.set(i, map.size); });
  const list = (l: number[]) => l.filter((i) => map.has(i)).map((i) => map.get(i)!);
  json.nodes = json.nodes.filter((_: any, i: number) => !gone.has(i));
  for (const n of json.nodes) {
    if (!n.children) continue;
    n.children = list(n.children);
    if (!n.children.length) delete n.children;
  }
  for (const s of json.scenes) if (s.nodes) s.nodes = list(s.nodes);
}

interface Part {
  name: string;
  node: number;
  /** Rest placement: from the mesh's own points to the scene. */
  rest: Mat4;
}

function listParts(glb: Glb): Part[] {
  const json = glb.json;
  const parents = parentsOf(json);
  const inScene = new Set<number>();
  const walk = (i: number) => {
    if (inScene.has(i)) return;
    inScene.add(i);
    for (const c of json.nodes[i]?.children ?? []) walk(c);
  };
  for (const i of glb.scene?.nodes ?? []) walk(i);
  const out: Part[] = [];
  json.nodes.forEach((n: any, i: number) => {
    if (n.mesh === undefined || !inScene.has(i)) return;
    let rest = worldMatrix(json, parents, i);
    const skin = n.skin === undefined ? undefined : json.skins?.[n.skin];
    if (skin) {
      // A skinned mesh sits where its skeleton puts it, not where its node is.
      const ibm = skin.inverseBindMatrices === undefined ? IDENTITY : [...glb.read(skin.inverseBindMatrices).subarray(0, 16)];
      rest = mul(worldMatrix(json, parents, skin.joints[0]), ibm);
    }
    out.push({ name: n.name || json.meshes[n.mesh]?.name || `mesh_${i}`, node: i, rest });
  });
  return out;
}

// ---------- Checking what was asked for ----------

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const show = (v: unknown) => JSON.stringify(v);
const some = (names: string[], n = 30) => (names.length ? names.slice(0, n).join(', ') + (names.length > n ? `, and ${names.length - n} more` : '') : '(none)');

function noStrangers(what: string, got: unknown, known: string[]): void {
  if (!got || typeof got !== 'object' || Array.isArray(got)) throw new Error(`${what} must be an object with ${known.join(', ')}.`);
  for (const k of Object.keys(got)) {
    if (!known.includes(k)) throw new Error(`${what} has an unknown field "${k}". Known: ${known.join(', ')}.`);
  }
}

function listOf<T>(what: string, v: T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`"${what}" must be a list.`);
  return v;
}

function checkVec(what: string, v: unknown): Vec3 {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isNumber)) throw new Error(`${what} must be three numbers [x, y, z], not ${show(v)}.`);
  return v as Vec3;
}

/** Orders joints parents first and checks the names. */
function checkJoints(joints: RigJoint[], taken: Set<string>): RigJoint[] {
  const byName = new Map<string, RigJoint>();
  joints.forEach((jt, i) => {
    noStrangers(`Joint ${i + 1}`, jt, ['name', 'parent', 'position']);
    if (typeof jt.name !== 'string' || !NAME_RE.test(jt.name)) {
      throw new Error(`Joint ${i + 1} needs a name made of letters, digits, _ and - (got ${show(jt.name)}).`);
    }
    if (byName.has(jt.name)) throw new Error(`Two joints are called "${jt.name}".`);
    if (taken.has(jt.name)) throw new Error(`"${jt.name}" is already the name of a part, so a joint can't use it. Call the joint "${jt.name}_joint", say.`);
    byName.set(jt.name, jt);
  });
  const done = new Set<string>();
  const out: RigJoint[] = [];
  const visit = (jt: RigJoint, trail: string[]) => {
    if (done.has(jt.name)) return;
    if (trail.includes(jt.name)) throw new Error(`Joints hang from each other in a circle: ${[...trail, jt.name].join(' -> ')}.`);
    if (jt.parent !== undefined && jt.parent !== null) {
      const parent = byName.get(jt.parent);
      if (!parent) throw new Error(`Joint "${jt.name}" hangs from "${jt.parent}", which is not in the list. Joints: ${some([...byName.keys()])}.`);
      visit(parent, [...trail, jt.name]);
    }
    done.add(jt.name);
    out.push(jt);
  };
  for (const jt of joints) visit(jt, []);
  return out;
}

function matcher(pattern: string): (name: string) => boolean {
  if (!pattern.includes('*')) return (n) => n === pattern;
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return (n) => re.test(n);
}

/** Checks one list of keys and returns it as [time, x, y, z] rows. */
function checkKeys(where: string, keys: unknown, scale: boolean): number[][] {
  const shape = scale ? '[time, size] or [time, x, y, z]' : '[time, x, y, z]';
  if (!Array.isArray(keys) || !keys.length) throw new Error(`${where} must be a list of keys ${shape}.`);
  let last = -Infinity;
  return keys.map((k, i) => {
    const row = scale && Array.isArray(k) && k.length === 2 ? [k[0], k[1], k[1], k[1]] : k;
    if (!Array.isArray(row) || row.length !== 4 || !row.every(isNumber)) throw new Error(`${where}, key ${i + 1} must be ${shape}, not ${show(k)}.`);
    if (row[0] < 0) throw new Error(`${where}, key ${i + 1} is at ${row[0]} s. Times start at 0.`);
    if (row[0] <= last) throw new Error(`${where}, key ${i + 1} is at ${row[0]} s, not later than the key before it (${last} s).`);
    if (scale && row.slice(1).some((v) => v === 0)) throw new Error(`${where}, key ${i + 1} has size 0. Use a small number such as 0.001 to hide something.`);
    last = row[0];
    return row as number[];
  });
}

/** Puts extra keys between the given ones where a smooth change or a long turn needs them. */
function fillKeys(keys: number[][], ease: string, turn: boolean): number[][] {
  if (ease === 'step') return keys;
  const out: number[][] = [keys[0]];
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1];
    const b = keys[i];
    const still = a.every((v, k) => k === 0 || v === b[k]);
    let steps = ease === 'smooth' && !still ? Math.max(1, Math.round((b[0] - a[0]) * SMOOTH_FPS)) : 1;
    if (turn) steps = Math.max(steps, Math.ceil(Math.max(...[1, 2, 3].map((k) => Math.abs(b[k] - a[k]))) / MAX_STEP_DEG));
    if (steps > 20_000) throw new Error(`Keys at ${a[0]} s and ${b[0]} s are too far apart to fill in.`);
    for (let s = 1; s < steps; s++) {
      const f = s / steps;
      const e = ease === 'smooth' ? f * f * (3 - 2 * f) : f;
      out.push([a[0] + (b[0] - a[0]) * f, ...[1, 2, 3].map((k) => a[k] + (b[k] - a[k]) * e)]);
    }
    out.push(b);
  }
  return out;
}

// ---------- Weights ----------

/** Blends across the plane through each joint of a chain; the zone is `blend` wide along the chain. */
function chainWeights(p: Vec3, joints: Vec3[], normals: Vec3[], blend: number): number[] {
  const out: number[] = [];
  let left = 1;
  for (let k = 1; k < joints.length; k++) {
    const f = Math.max(0, Math.min(1, dot(sub(p, joints[k]), normals[k]) / blend + 0.5));
    const past = f * f * (3 - 2 * f);
    out.push(left * (1 - past));
    left *= past;
  }
  out.push(left);
  return out;
}

function segmentDistance(p: Vec3, a: Vec3, b: Vec3): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  const t = l2 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2)) : 0;
  return len(sub(p, [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]));
}

/** The nearest bone counts fully, others fade out over `blend` beyond it. */
function distanceWeights(p: Vec3, bones: { a: Vec3; ends: Vec3[] }[], blend: number): number[] {
  const d = bones.map((b) => Math.min(...b.ends.map((e) => segmentDistance(p, b.a, e))));
  const near = Math.min(...d);
  const w = d.map((v) => Math.max(0, 1 - (v - near) / blend) ** 2);
  const sum = w.reduce((s, v) => s + v, 0);
  return w.map((v) => v / sum);
}

// ---------- The work itself ----------

/** Applies `spec` to the bytes of a .glb. Returns the new bytes and a report; throws with a plain reason on bad input. */
export function rigGlb(input: Buffer, spec: RigSpec): { glb: Buffer; report: RigReport; changed: boolean } {
  noStrangers('The request', spec, ['up', 'joints', 'bind', 'clips', 'remove_clips', 'replace_rig', 'read_clips']);
  const up = spec.up ?? 'y';
  if (up !== 'y' && up !== 'z') throw new Error(`"up" must be "y" or "z", not ${show(up)}.`);
  const joints = listOf('joints', spec.joints);
  const bind = listOf('bind', spec.bind);
  const clips = listOf('clips', spec.clips);
  const removeClips = listOf('remove_clips', spec.remove_clips);
  const warnings: string[] = [];

  const glb = new Glb(input);
  const json = glb.json;
  if (joints.length && ((json.skins ?? []).length || (json.animations ?? []).length)) {
    if (!spec.replace_rig) {
      throw new Error('This file already has a skeleton or clips. Leave out "joints" to add or edit clips, or pass "replace_rig": true to drop them and build the new ones.');
    }
  }
  const parts = listParts(glb);
  if (joints.length) dropRig(glb, parts);
  else if (spec.replace_rig) throw new Error('"replace_rig" needs the new "joints" as well.');
  if (joints.length && !bind.length) throw new Error('"joints" needs "bind" too: say which parts follow which joint, e.g. [{"parts":"*","bone":"root"}].');
  if (bind.length && !joints.length) throw new Error('"bind" needs "joints". To bind an already rigged file again, give the whole skeleton and "replace_rig": true.');

  const box = modelBox(glb, parts);
  let partReport: RigReport['parts'] = [];
  if (joints.length) {
    const placed = addJoints(glb, checkJoints(joints, new Set(parts.map((p) => p.name))), parts, up, box, warnings);
    partReport = bindParts(glb, parts, bind, placed, warnings);
  }

  // Clips
  const removed: string[] = [];
  json.animations ??= [];
  for (const name of removeClips) {
    const at = json.animations.findIndex((a: any) => a.name === name);
    if (at < 0) throw new Error(`There is no clip "${name}" to remove. Clips: ${some(json.animations.map((a: any) => a.name))}.`);
    json.animations.splice(at, 1);
    removed.push(name);
  }
  const status = new Map<string, RigClipInfo['status']>();
  clips.forEach((clip, i) => {
    if (status.has(clip?.name)) throw new Error(`Clip "${clip.name}" is given twice.`);
    status.set(clip?.name, writeClip(glb, clip, i, up));
  });

  const jointNodes = new Set<number>((json.skins ?? []).flatMap((s: any) => s.joints));
  const parents = parentsOf(json);
  const report: RigReport = {
    joints: [...jointNodes].sort((a, b) => a - b).map((n) => {
      const m = worldMatrix(json, parents, n);
      const parent = parents.get(n);
      return {
        name: json.nodes[n].name ?? `node_${n}`,
        parent: parent !== undefined && jointNodes.has(parent) ? json.nodes[parent].name ?? null : null,
        position: fromFile(up, [m[12], m[13], m[14]]).map((v) => round(v)) as Vec3,
      };
    }),
    parts: partReport.length ? partReport : parts.map((p) => ({ name: p.name, bones: boundTo(json, p.node), vertices: vertexCount(json, p.node) })),
    clips: json.animations.map((a: any, i: number) => ({
      name: a.name ?? `Animation ${i + 1}`,
      duration: round(Math.max(0, ...a.samplers.map((s: any) => json.accessors[s.input]?.max?.[0] ?? 0))),
      joints: [...new Set<string>(a.channels.map((c: any) => json.nodes[c.target?.node]?.name ?? '?'))],
      ...(status.get(a.name) ? { status: status.get(a.name) } : {}),
    })),
    ...(removed.length ? { removedClips: removed } : {}),
    bounds: turnBox(box, up),
    warnings,
  };
  const wanted = listOf('read_clips', spec.read_clips);
  if (wanted.length) report.readClips = wanted.map((n) => readClip(glb, n, up));
  const changed = joints.length > 0 || clips.length > 0 || removed.length > 0;
  return { glb: changed ? glb.bytes() : input, report, changed };
}

/** Bones a part's skin gives weight to in a file that was rigged before (its whole skin, when that can't be read cheaply). */
function boundTo(json: any, node: number): string[] {
  const n = json.nodes[node];
  if (n.skin === undefined) return [];
  const noted = n.extras?.rubicon_bones;
  if (Array.isArray(noted)) return noted;
  return (json.skins[n.skin]?.joints ?? []).slice(0, 12).map((i: number) => json.nodes[i]?.name ?? `node_${i}`);
}

function vertexCount(json: any, node: number): number {
  return (json.meshes[json.nodes[node].mesh]?.primitives ?? []).reduce((s: number, p: any) => s + (json.accessors[p.attributes?.POSITION]?.count ?? 0), 0);
}

type Box = { min: Vec3; max: Vec3 };

/** Box of the parts at rest, from the corner boxes stored with each mesh. */
function modelBox(glb: Glb, parts: Part[], only?: Part): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const part of only ? [only] : parts) {
    for (const prim of glb.json.meshes[glb.json.nodes[part.node].mesh]?.primitives ?? []) {
      const acc = glb.json.accessors[prim.attributes?.POSITION];
      if (!acc?.min || !acc?.max) continue;
      const k = acc.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[acc.componentType as number] ?? 1 : 1;
      for (let c = 0; c < 8; c++) {
        const p = apply(part.rest, [0, 1, 2].map((a) => (c & (1 << a) ? acc.max[a] : acc.min[a]) / k));
        for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
      }
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] };
}

function turnBox(b: Box, up: 'y' | 'z'): Box {
  const p = fromFile(up, b.min);
  const q = fromFile(up, b.max);
  return { min: [0, 1, 2].map((a) => round(Math.min(p[a], q[a]))) as Vec3, max: [0, 1, 2].map((a) => round(Math.max(p[a], q[a]))) as Vec3 };
}

/** Takes the old skeleton, its joints and every clip out of the file. */
function dropRig(glb: Glb, parts: Part[]): void {
  const json = glb.json;
  delete json.animations;
  const old = new Set<number>((json.skins ?? []).flatMap((s: any) => s.joints as number[]));
  delete json.skins;
  for (const mesh of json.meshes) {
    for (const prim of mesh.primitives ?? []) {
      for (const k of Object.keys(prim.attributes ?? {})) if (/^(JOINTS|WEIGHTS)_\d+$/.test(k)) delete prim.attributes[k];
    }
  }
  for (const n of json.nodes) {
    delete n.skin;
    if (n.extras) delete n.extras.rubicon_bones;
  }
  // A joint that carries a part, a camera or a light stays as a plain node.
  const useful = (i: number): boolean => {
    const n = json.nodes[i];
    return n.mesh !== undefined || n.camera !== undefined || Boolean(n.extensions) || (n.children ?? []).some((c: number) => !old.has(c) || useful(c));
  };
  const gone = new Set([...old].filter((i) => !useful(i)));
  json.nodes.forEach((n: any, i: number) => {
    if (n.extras?.rubicon_rig && (n.children ?? []).every((c: number) => gone.has(c))) gone.add(i);
  });
  if (!gone.size) return;
  const before = json.nodes;
  const nodes = parts.map((p) => before[p.node]);
  removeNodes(json, gone);
  parts.forEach((p, i) => { p.node = json.nodes.indexOf(nodes[i]); });
}

interface Placed { index: number; node: number; at: Vec3; parent?: string; children: string[] }

function addJoints(glb: Glb, joints: RigJoint[], parts: Part[], up: 'y' | 'z', box: Box, warnings: string[]): Map<string, Placed> {
  const json = glb.json;
  const taken = new Set(json.nodes.map((n: any) => n.name).filter(Boolean));
  const out = new Map<string, Placed>();
  const roots: number[] = [];
  const reach = 0.05 * Math.max(...sub(box.max, box.min));
  joints.forEach((jt, index) => {
    if (taken.has(jt.name)) throw new Error(`"${jt.name}" is already a name in this file, so a joint can't use it. Call the joint "${jt.name}_joint", say.`);
    let at: Vec3;
    if (typeof jt.position === 'string') {
      const want = jt.position.replace(/^part:/, '');
      const part = parts.find((p) => p.name === want);
      if (!part) throw new Error(`Joint "${jt.name}" sits at part "${want}", which this file doesn't have. Parts: ${some(parts.map((p) => p.name))}.`);
      const b = modelBox(glb, parts, part);
      at = [0, 1, 2].map((a) => (b.min[a] + b.max[a]) / 2) as Vec3;
    } else {
      at = toFile(up, checkVec(`The position of joint "${jt.name}"`, jt.position));
    }
    if (at.some((v, a) => v < box.min[a] - reach || v > box.max[a] + reach)) {
      const b = turnBox(box, up);
      warnings.push(`Joint "${jt.name}" lies outside the model, which spans ${show(b.min)} to ${show(b.max)}${up === 'y' ? '. For positions from a Bob script pass "up": "z"' : ''}.`);
    }
    const parent = jt.parent === undefined || jt.parent === null ? undefined : out.get(jt.parent)!;
    const node = json.nodes.length;
    json.nodes.push({ name: jt.name, translation: sub(at, parent ? parent.at : [0, 0, 0]).map((v) => round(v, 9)) });
    if (parent) {
      (json.nodes[parent.node].children ??= []).push(node);
      parent.children.push(jt.name);
    } else roots.push(node);
    out.set(jt.name, { index, node, at, parent: jt.parent ?? undefined, children: [] });
  });
  if (!glb.scene) json.scenes[json.scene ?? 0] = { nodes: [] };
  glb.scene.nodes ??= [];
  if (roots.length === 1) glb.scene.nodes.push(roots[0]);
  else {
    // The joints of a skin need one common ancestor.
    let name = 'skeleton';
    while (taken.has(name) || out.has(name)) name += '_';
    json.nodes.push({ name, children: roots, extras: { rubicon_rig: true } });
    glb.scene.nodes.push(json.nodes.length - 1);
  }
  return out;
}

function bindParts(glb: Glb, parts: Part[], bind: RigBinding[], joints: Map<string, Placed>, warnings: string[]): RigReport['parts'] {
  const json = glb.json;
  const chosen = new Map<Part, RigBinding>();
  const need = (name: unknown, where: string): Placed => {
    const j = typeof name === 'string' ? joints.get(name) : undefined;
    if (!j) throw new Error(`${where} names joint ${show(name)}, which is not in "joints". Joints: ${some([...joints.keys()])}.`);
    return j;
  };
  bind.forEach((b, i) => {
    const where = `Binding ${i + 1}`;
    noStrangers(where, b, ['parts', 'bone', 'bones', 'blend', 'by']);
    const patterns = typeof b.parts === 'string' ? [b.parts] : b.parts;
    if (!Array.isArray(patterns) || !patterns.length || !patterns.every((p) => typeof p === 'string' && p)) throw new Error(`${where} needs "parts": a part name, a pattern with *, or a list of them.`);
    if ((b.bone === undefined) === (b.bones === undefined)) throw new Error(`${where} needs either "bone" (rigid) or "bones" (flexible).`);
    if (b.bone !== undefined) {
      need(b.bone, where);
      if (b.blend !== undefined || b.by !== undefined) throw new Error(`${where}: "blend" and "by" go with "bones", for a part that bends.`);
    } else {
      if (!Array.isArray(b.bones) || b.bones.length < 2 || new Set(b.bones).size !== b.bones.length) throw new Error(`${where}: "bones" needs at least two different joints. Use "bone" for a rigid part.`);
      b.bones.forEach((n) => need(n, where));
      if (b.blend !== undefined && !(isNumber(b.blend) && b.blend > 0)) throw new Error(`${where}: "blend" must be a width above 0 in model units, not ${show(b.blend)}.`);
      if (b.by !== undefined && b.by !== 'joint' && b.by !== 'distance') throw new Error(`${where}: "by" must be "joint" or "distance", not ${show(b.by)}.`);
    }
    for (const pattern of patterns) {
      const fits = matcher(pattern);
      const hits = parts.filter((p) => fits(p.name));
      if (!hits.length) throw new Error(`${where}: no part is called "${pattern}". Parts: ${some(parts.map((p) => p.name))}.`);
      for (const p of hits) {
        // An exact name beats an earlier pattern; otherwise the first binding that fits a part is the one used.
        const had = chosen.get(p);
        if (had && !pattern.includes('*')) {
          const list = typeof had.parts === 'string' ? [had.parts] : had.parts;
          if (list.includes(p.name)) throw new Error(`Part "${p.name}" is bound twice.`);
          chosen.set(p, b);
        } else if (!had) chosen.set(p, b);
      }
    }
  });
  const loose = parts.filter((p) => !chosen.has(p)).map((p) => p.name);
  if (loose.length) throw new Error(`These parts are not bound to any joint: ${some(loose)}. Add {"parts":"*","bone":"…"} as the last binding for everything else.`);

  const order = [...joints.values()].sort((a, b) => a.index - b.index);
  const wide = order.length > 256;
  const skins = new Map<string, number>();
  const uses = new Map<number, number>();
  json.skins ??= [];
  const report: RigReport['parts'] = [];
  for (const [part, b] of [...chosen].sort((x, y) => x[0].node - y[0].node)) {
    const node = json.nodes[part.node];
    // Two nodes may share one mesh; each gets its own weights then.
    if (uses.has(node.mesh)) {
      const copy = structuredClone(json.meshes[node.mesh]);
      node.mesh = json.meshes.push(copy) - 1;
    }
    uses.set(node.mesh, part.node);
    const key = part.rest.map((v) => round(v, 7)).join();
    if (!skins.has(key)) {
      const ibm = new Float32Array(order.flatMap((j) => mul([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -j.at[0], -j.at[1], -j.at[2], 1], part.rest)));
      skins.set(key, json.skins.push({ joints: order.map((j) => j.node), inverseBindMatrices: glb.add(ibm, 'MAT4') }) - 1);
    }
    node.skin = skins.get(key);
    const names = b.bones ?? [b.bone!];
    (node.extras ??= {}).rubicon_bones = names;
    const bones = names.map((n) => joints.get(n)!);
    const weigh = b.bones ? weigher(b, bones, joints) : null;
    let vertices = 0;
    let blended = 0;
    for (const prim of json.meshes[node.mesh].primitives ?? []) {
      const count = json.accessors[prim.attributes.POSITION].count;
      vertices += count;
      const idx = wide ? new Uint16Array(count * 4) : new Uint8Array(count * 4);
      const wgt = new Float32Array(count * 4);
      const pos = weigh ? glb.read(prim.attributes.POSITION) : null;
      for (let v = 0; v < count; v++) {
        if (!weigh) {
          idx[v * 4] = bones[0].index;
          wgt[v * 4] = 1;
          continue;
        }
        const w = weigh.at(apply(part.rest, pos!, v * 3));
        const top = w.map((x, i) => [x, i]).filter(([x]) => x > 1e-4).sort((x, y) => y[0] - x[0]).slice(0, 4);
        const sum = top.reduce((s, [x]) => s + x, 0);
        top.forEach(([x, i], k) => { idx[v * 4 + k] = bones[i].index; wgt[v * 4 + k] = x / sum; });
        if (top.length > 1) blended++;
      }
      prim.attributes.JOINTS_0 = glb.add(idx, 'VEC4', { target: 34962 });
      prim.attributes.WEIGHTS_0 = glb.add(wgt, 'VEC4', { target: 34962 });
    }
    if (weigh && !blended) {
      warnings.push(`Part "${part.name}" has no points within the soft zone (${weigh.blend} wide) of its joints, so it will crease instead of bending. Build it with more rings along its length, or give a wider "blend".`);
    }
    report.push({ name: part.name, bones: names, vertices, ...(weigh ? { blendedVertices: blended, blend: weigh.blend } : {}) });
  }
  return report;
}

function weigher(b: RigBinding, bones: Placed[], joints: Map<string, Placed>): { at: (p: Vec3) => number[]; blend: number } {
  const names = b.bones!;
  const chain = names.every((_, i) => i === 0 || bones[i].parent === names[i - 1]);
  if (b.by === 'joint' && !chain) throw new Error(`"by": "joint" needs "bones" to be a chain, each the parent of the next. ${names.join(', ')} is not. Use "by": "distance".`);
  const gaps = bones.map((j) => (j.parent === undefined ? Infinity : len(sub(j.at, joints.get(j.parent)!.at)))).filter((g) => g > 0);
  const shortest = Math.min(...(chain ? gaps.slice(bones[0].parent === undefined ? 0 : 1) : gaps));
  const blend = b.blend ?? (Number.isFinite(shortest) ? round(shortest / 2) : 0);
  if (!(blend > 0)) throw new Error(`Joints ${names.join(', ')} are at the same place, so there is no natural soft zone. Give "blend".`);
  if (chain && b.by !== 'distance') {
    const at = bones.map((j) => j.at);
    const normals = at.map((p, k): Vec3 => {
      if (k === 0) return [0, 0, 0];
      const before = unit(sub(p, at[k - 1]));
      const after = k + 1 < at.length ? unit(sub(at[k + 1], p)) : before;
      const n = unit([before[0] + after[0], before[1] + after[1], before[2] + after[2]]);
      return len(n) > 0.5 ? n : before;
    });
    const flat = at.findIndex((p, k) => k > 0 && len(sub(p, at[k - 1])) < 1e-9);
    if (flat > 0) throw new Error(`Joints "${names[flat - 1]}" and "${names[flat]}" are at the same place, so a part can't bend between them.`);
    return { at: (p) => chainWeights(p, at, normals, blend), blend };
  }
  const spans = bones.map((j) => {
    const ends = j.children.map((c) => joints.get(c)!.at);
    if (!ends.length && j.parent !== undefined) {
      // A last bone carries on the way its parent went.
      const from = joints.get(j.parent)!.at;
      ends.push([2 * j.at[0] - from[0], 2 * j.at[1] - from[1], 2 * j.at[2] - from[2]]);
    }
    return { a: j.at, ends: ends.length ? ends : [j.at] };
  });
  return { at: (p) => distanceWeights(p, spans, blend), blend };
}

function findNode(json: any, name: string, where: string): number {
  const hits = json.nodes.flatMap((n: any, i: number) => (n.name === name ? [i] : []));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`${where}: ${hits.length} things in this file are called "${name}", so it is not clear which to move.`);
  const known = [...new Set<number>((json.skins ?? []).flatMap((s: any) => s.joints))].map((i) => json.nodes[i]?.name ?? `node_${i}`);
  throw new Error(`${where} moves "${name}", which is not a joint of this file. Joints: ${some(known)}.`);
}

function writeClip(glb: Glb, clip: RigClip, i: number, up: 'y' | 'z'): RigClipInfo['status'] {
  const json = glb.json;
  noStrangers(`Clip ${i + 1}`, clip, ['name', 'ease', 'mode', 'tracks']);
  if (typeof clip.name !== 'string' || !clip.name.trim()) throw new Error(`Clip ${i + 1} needs a name.`);
  if (/^(none|bind)$/i.test(clip.name.trim())) throw new Error(`A clip can't be called "${clip.name}": that word stands for the rest pose when a model is drawn.`);
  const where = `Clip "${clip.name}"`;
  const ease = clip.ease ?? 'linear';
  if (!['linear', 'smooth', 'step'].includes(ease)) throw new Error(`${where}: "ease" must be "linear", "smooth" or "step", not ${show(ease)}.`);
  if (clip.mode !== undefined && clip.mode !== 'replace' && clip.mode !== 'merge') throw new Error(`${where}: "mode" must be "replace" or "merge", not ${show(clip.mode)}.`);
  if (!clip.tracks || typeof clip.tracks !== 'object' || Array.isArray(clip.tracks) || !Object.keys(clip.tracks).length) {
    throw new Error(`${where} needs "tracks", e.g. {"elbow":{"rotation":[[0,0,0,0],[1,0,0,90]]}}.`);
  }
  const at = json.animations.findIndex((a: any) => a.name === clip.name);
  if (clip.mode === 'merge' && at < 0) throw new Error(`${where} is not in this file, so there is nothing to merge into. Clips: ${some(json.animations.map((a: any) => a.name))}.`);
  const old = clip.mode === 'merge' ? json.animations[at] : null;
  const samplers: any[] = old ? old.samplers : [];
  let channels: any[] = old ? old.channels : [];
  const times = new Map<string, number>();
  const write = (node: number, target: string, rows: number[][], type: string) => {
    channels = channels.filter((c) => !(c.target.node === node && c.target.path === target));
    const t = Float32Array.from(rows, (r) => r[0]);
    if (t.some((v, k) => k > 0 && v <= t[k - 1])) throw new Error(`${where}: two keys are too close together in time.`);
    const key = t.join();
    if (!times.has(key)) times.set(key, glb.add(t, 'SCALAR', { range: true }));
    const output = glb.add(Float32Array.from(rows.flatMap((r) => r.slice(1))), type);
    samplers.push({ input: times.get(key), output, interpolation: ease === 'step' ? 'STEP' : 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node, path: target } });
  };
  for (const [name, track] of Object.entries(clip.tracks)) {
    const spot = `${where}, "${name}"`;
    const node = findNode(json, name, where);
    noStrangers(spot, track, ['rotation', 'move', 'scale']);
    if (!track.rotation && !track.move && !track.scale) throw new Error(`${spot} needs "rotation", "move" or "scale".`);
    if (json.nodes[node].skin !== undefined) throw new Error(`${spot} is a part held by a skeleton; move one of its joints instead: ${boundTo(json, node).join(', ')}.`);
    const rest = nodeTrs(json.nodes[node]);
    if (json.nodes[node].matrix) {
      // Only a node with separate move, turn and size can be animated.
      delete json.nodes[node].matrix;
      Object.assign(json.nodes[node], { translation: rest.t, rotation: rest.r, scale: rest.s });
    }
    if (track.rotation) {
      let last: Quat = [0, 0, 0, 1];
      write(node, 'rotation', fillKeys(checkKeys(`${spot} rotation`, track.rotation, false), ease, true).map(([t, x, y, z]) => {
        const e = eulerToQuat([x, y, z]);
        let q = quatMul([...toFile(up, [e[0], e[1], e[2]]), e[3]], rest.r);
        if (q[0] * last[0] + q[1] * last[1] + q[2] * last[2] + q[3] * last[3] < 0) q = q.map((v) => -v) as Quat;
        last = q;
        return [t, ...q];
      }), 'VEC4');
    }
    if (track.move) {
      write(node, 'translation', fillKeys(checkKeys(`${spot} move`, track.move, false), ease, false).map(([t, x, y, z]) => {
        const d = toFile(up, [x, y, z]);
        return [t, rest.t[0] + d[0], rest.t[1] + d[1], rest.t[2] + d[2]];
      }), 'VEC3');
    }
    if (track.scale) {
      write(node, 'scale', fillKeys(checkKeys(`${spot} scale`, track.scale, true), ease, false).map(([t, x, y, z]) => {
        const s = up === 'z' ? [x, z, y] : [x, y, z];
        return [t, rest.s[0] * s[0], rest.s[1] * s[1], rest.s[2] * s[2]];
      }), 'VEC3');
    }
  }
  // Leave out samplers the merge replaced.
  const used = [...new Set(channels.map((c) => c.sampler as number))].sort((a, b) => a - b);
  const made = {
    ...(old ?? {}),
    name: clip.name,
    samplers: used.map((s) => samplers[s]),
    channels: channels.map((c) => ({ ...c, sampler: used.indexOf(c.sampler) })),
  };
  if (at < 0) json.animations.push(made);
  else json.animations[at] = made;
  return at < 0 ? 'added' : old ? 'merged' : 'replaced';
}

/** A clip's keys as `clips` takes them. Keys written for "smooth" come back one by one. */
function readClip(glb: Glb, name: string, up: 'y' | 'z'): RigClip {
  const json = glb.json;
  const clip = (json.animations ?? []).find((a: any) => a.name === name);
  if (!clip) throw new Error(`There is no clip "${name}" to read. Clips: ${some((json.animations ?? []).map((a: any) => a.name))}.`);
  const tracks: Record<string, RigTrack> = {};
  let step = clip.samplers.length > 0;
  for (const c of clip.channels) {
    const node = json.nodes[c.target?.node];
    if (!node || c.target.path === 'weights') continue;
    const s = clip.samplers[c.sampler];
    if (s.interpolation !== 'STEP') step = false;
    const t = glb.read(s.input);
    const v = glb.read(s.output);
    const width = c.target.path === 'rotation' ? 4 : 3;
    // Curved keys hold three values each: slope in, value, slope out.
    const [stride, skip] = s.interpolation === 'CUBICSPLINE' ? [width * 3, width] : [width, 0];
    const rest = nodeTrs(node);
    const back: Quat = [-rest.r[0], -rest.r[1], -rest.r[2], rest.r[3]];
    let near: Vec3 = [0, 0, 0];
    const rows = Array.from(t, (time, i) => {
      const k = [...v.subarray(i * stride + skip, i * stride + skip + width)];
      let out: Vec3;
      if (width === 4) {
        const q = quatMul(k as Quat, back);
        near = quatToEuler([...fromFile(up, [q[0], q[1], q[2]]), q[3]], near);
        out = near;
      } else if (c.target.path === 'translation') out = fromFile(up, sub(k as Vec3, rest.t));
      else {
        const r = k.map((x, a) => x / (rest.s[a] || 1));
        out = up === 'z' ? [r[0], r[2], r[1]] : (r as Vec3);
      }
      return [round(time, 5), ...out.map((x) => round(x, 4))];
    });
    const track = (tracks[node.name ?? `node_${c.target.node}`] ??= {});
    if (c.target.path === 'rotation') track.rotation = rows;
    else if (c.target.path === 'translation') track.move = rows;
    else track.scale = rows;
  }
  return { name, ...(step ? { ease: 'step' as const } : {}), tracks };
}

/** Reads `file`, applies `spec` and writes `outputPath`. With nothing to change, only the report is returned. */
export async function rigGlbFile(file: string, spec: RigSpec, outputPath?: string): Promise<RigReport & { file: string; output?: string; bytes?: number }> {
  const source = path.resolve(file);
  if (path.extname(source).toLowerCase() !== '.glb') throw new Error(`Joints and clips can only be written into .glb files, not ${path.extname(source) || 'this one'}. Export the model as .glb first.`);
  let input: Buffer;
  try {
    input = await fs.promises.readFile(source);
  } catch {
    throw new Error(`Model file not found: ${source}`);
  }
  const { glb, report, changed } = rigGlb(input, spec);
  if (!changed) return { file: source, ...report };
  if (!outputPath) throw new Error('Give "output_path" for the new .glb. It may be the input file itself, to change it in place.');
  const output = path.resolve(outputPath);
  if (path.extname(output).toLowerCase() !== '.glb') throw new Error('"output_path" must end in .glb.');
  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  // Written beside the target first, so a full disk never leaves half a model.
  const part = `${output}.${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(part, glb);
    await fs.promises.rename(part, output);
  } finally {
    await fs.promises.rm(part, { force: true });
  }
  return { file: source, output, bytes: glb.length, ...report };
}
