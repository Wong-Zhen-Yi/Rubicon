// Joins several binary glTF files (.glb) into one scene. Used to put parts that were built one by one back together.
// Meshes, nodes, materials and pictures are kept as they are; joints, clips and cameras are not supported and refused.
interface GlbParts { json: any; bin: Buffer }

/** Splits a .glb into its JSON and its binary part. */
export function readGlbParts(buf: Buffer, label = 'file'): GlbParts {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error(`${label} is not a .glb file.`);
  let at = 12;
  let json: any = null;
  let bin = Buffer.alloc(0) as Buffer;
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32LE(at);
    const type = buf.readUInt32LE(at + 4);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (body.length < len) throw new Error(`${label} is cut short.`);
    if (type === 0x4e4f534a) json = JSON.parse(body.toString('utf8'));
    else if (type === 0x004e4942) bin = body;
    at += 8 + len;
  }
  if (!json) throw new Error(`${label} has no glTF content.`);
  return { json, bin };
}

function packGlb(json: unknown, bin: Buffer): Buffer {
  let text = Buffer.from(JSON.stringify(json), 'utf8');
  if (text.length % 4) text = Buffer.concat([text, Buffer.alloc(4 - (text.length % 4), 0x20)]);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(28 + text.length + bin.length, 8);
  head.writeUInt32LE(text.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(bin.length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, text, binHead, bin]);
}

/** Adds `offset` to every `index` of a texture reference inside a material, extensions included. */
function shiftTextures(value: any, offset: number): any {
  if (Array.isArray(value)) return value.map((v) => shiftTextures(v, offset));
  if (!value || typeof value !== 'object') return value;
  const out: any = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = /texture$/i.test(k) && v && typeof v === 'object' && typeof (v as any).index === 'number'
      ? { ...shiftTextures(v, offset), index: (v as any).index + offset }
      : shiftTextures(v, offset);
  }
  return out;
}

export function joinGlbs(files: { name: string; glb: Buffer }[]): Buffer {
  const out: any = {
    asset: { version: '2.0', generator: 'Rubicon' }, scene: 0, scenes: [{ nodes: [] }],
    nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [], images: [], textures: [], samplers: [],
  };
  const used = new Set<string>();
  const required = new Set<string>();
  const bins: Buffer[] = [];
  const plain = new Map<string, number>();
  let length = 0;
  const read = files.map(({ name, glb }) => ({ name, ...readGlbParts(glb, name) }));
  // Scripts often call their solid the same thing; then the file's name tells them apart.
  const count = new Map<string, number>();
  for (const { json } of read) for (const n of new Set<string>((json.nodes ?? []).map((x: any) => x.name))) count.set(n, (count.get(n) ?? 0) + 1);
  for (const { name, json, bin } of read) {
    const label = (own: string | undefined) => {
      if (!own || (count.get(own) ?? 0) < 2) return own;
      return json.nodes.length === 1 ? name : `${name}_${own}`;
    };
    for (const key of ['skins', 'animations', 'cameras']) {
      if (json[key]?.length) throw new Error(`${name} has ${key}; only plain parts can be joined.`);
    }
    const base = {
      node: out.nodes.length, mesh: out.meshes.length, accessor: out.accessors.length, view: out.bufferViews.length,
      image: out.images.length, texture: out.textures.length, sampler: out.samplers.length,
    };
    for (const v of json.bufferViews ?? []) out.bufferViews.push({ ...v, buffer: 0, byteOffset: (v.byteOffset ?? 0) + length });
    for (const a of json.accessors ?? []) {
      if (a.sparse) throw new Error(`${name} stores sparse data, which can't be joined.`);
      out.accessors.push(a.bufferView === undefined ? a : { ...a, bufferView: a.bufferView + base.view });
    }
    for (const i of json.images ?? []) out.images.push(i.bufferView === undefined ? i : { ...i, bufferView: i.bufferView + base.view });
    for (const s of json.samplers ?? []) out.samplers.push(s);
    for (const t of json.textures ?? []) {
      out.textures.push({
        ...t,
        ...(t.source === undefined ? {} : { source: t.source + base.image }),
        ...(t.sampler === undefined ? {} : { sampler: t.sampler + base.sampler }),
      });
    }
    // The same plain material in many parts is written once.
    const materials = (json.materials ?? []).map((m: any) => {
      const moved = shiftTextures(m, base.texture);
      const key = JSON.stringify(moved);
      let id = plain.get(key);
      if (id === undefined) {
        id = out.materials.length as number;
        out.materials.push(moved);
        plain.set(key, id);
      }
      return id;
    });
    for (const m of json.meshes ?? []) {
      out.meshes.push({
        ...m,
        ...(m.name ? { name: label(m.name) } : {}),
        primitives: m.primitives.map((p: any) => ({
          ...p,
          attributes: Object.fromEntries(Object.entries(p.attributes).map(([k, v]) => [k, (v as number) + base.accessor])),
          ...(p.indices === undefined ? {} : { indices: p.indices + base.accessor }),
          ...(p.material === undefined ? {} : { material: materials[p.material] }),
          ...(p.targets ? { targets: p.targets.map((t: any) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, (v as number) + base.accessor]))) } : {}),
        })),
      });
    }
    for (const n of json.nodes ?? []) {
      out.nodes.push({
        ...n,
        ...(n.name ? { name: label(n.name) } : {}),
        ...(n.mesh === undefined ? {} : { mesh: n.mesh + base.mesh }),
        ...(n.children ? { children: n.children.map((c: number) => c + base.node) } : {}),
      });
    }
    out.scenes[0].nodes.push(...(json.scenes?.[json.scene ?? 0]?.nodes ?? []).map((n: number) => n + base.node));
    for (const e of json.extensionsUsed ?? []) used.add(e);
    for (const e of json.extensionsRequired ?? []) required.add(e);
    bins.push(bin);
    length += bin.length;
    if (length % 4) {
      const pad = 4 - (length % 4);
      bins.push(Buffer.alloc(pad));
      length += pad;
    }
  }
  out.buffers = [{ byteLength: length }];
  for (const key of ['nodes', 'meshes', 'materials', 'accessors', 'bufferViews', 'images', 'textures', 'samplers']) {
    if (!out[key].length) delete out[key];
  }
  if (used.size) out.extensionsUsed = [...used];
  if (required.size) out.extensionsRequired = [...required];
  return packGlb(out, Buffer.concat(bins));
}
