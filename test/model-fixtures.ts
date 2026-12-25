// Tiny made-up 3D model files for tests, built byte by byte so no real model is ever needed.
import zlib from 'node:zlib';

/** One triangle as binary glTF (GLB), optionally coloured. */
export function glbTriangle(color: [number, number, number] = [0.8, 0.3, 0.2]): Buffer {
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0, roughnessFactor: 0.8 }, doubleSided: true }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: positions.length }],
    buffers: [{ byteLength: positions.length }],
  };
  return glb(json, positions);
}

/** An RGB PNG of noise, which doesn't compress: big for its size, like a real texture. */
export function noisePng(width: number, height: number, alpha = false): Buffer {
  const channels = alpha ? 4 : 3;
  let seed = 1;
  const raw = Buffer.alloc((1 + width * channels) * height);
  for (let i = 0; i < raw.length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    raw[i] = i % (1 + width * channels) === 0 ? 0 : seed >> 16;
  }
  return pngFile(width, height, alpha ? 6 : 2, raw);
}

/** A textured triangle as a GLB, with `clips` animations that slide it along. */
export function glbTextured(texture: Buffer, { alphaMode = 'OPAQUE', clips = [] as string[], mimeType = 'image/png' } = {}): Buffer {
  const parts = [
    Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer), texture,
    Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer),
    Buffer.from(new Float32Array([0, 1]).buffer), Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0]).buffer),
  ];
  const bufferViews: object[] = [];
  const chunks: Buffer[] = [];
  let at = 0;
  for (const p of parts) {
    bufferViews.push({ buffer: 0, byteOffset: at, byteLength: p.length });
    chunks.push(p, Buffer.alloc((4 - (p.length % 4)) % 4));
    at += p.length + ((4 - (p.length % 4)) % 4);
  }
  return glb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 }, doubleSided: true, alphaMode }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 1, mimeType }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: 3, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 4, componentType: 5126, count: 2, type: 'VEC3' },
    ],
    ...(clips.length ? {
      animations: clips.map((name) => ({ name, samplers: [{ input: 2, output: 3 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] })),
    } : {}),
    bufferViews,
    buffers: [{ byteLength: at }],
  }, Buffer.concat(chunks));
}

/** A valid GLB whose scene holds no meshes, optionally padded in JSON to test size ordering. */
export function glbEmpty(pad = 0): Buffer {
  const json = {
    asset: { version: '2.0', ...(pad > 0 ? { extras: { pad: 'x'.repeat(pad) } } : {}) },
    scene: 0,
    scenes: [{ nodes: [] }],
  };
  return glb(json, Buffer.alloc(4));
}

/** A skinned red quad with a 3-bone armature (Root -> Spine -> Head) and a subtle animation clip. */
export function glbRigged(color: [number, number, number] = [0.85, 0.05, 0.05]): Buffer {
  const positions = Buffer.from(new Float32Array([
    -0.5, 0, 0,
    0.5, 0, 0,
    0.5, 2, 0,
    -0.5, 2, 0,
  ]).buffer);
  const indices = Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer);
  const joints = Buffer.from(new Uint16Array([
    0, 0, 0, 0,
    0, 0, 0, 0,
    2, 0, 0, 0,
    2, 0, 0, 0,
  ]).buffer);
  const weights = Buffer.from(new Float32Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]).buffer);
  const ibm = Buffer.from(new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -2, 0, 1,
  ]).buffer);
  const times = Buffer.from(new Float32Array([0, 0.5, 1]).buffer);
  const rots = Buffer.from(new Float32Array([
    0, 0, 0, 1,
    0, 0, 0.12, Math.sqrt(1 - 0.12 * 0.12),
    0, 0, 0, 1,
  ]).buffer);

  const parts = [positions, indices, joints, weights, ibm, times, rots];
  const bufferViews: object[] = [];
  const chunks: Buffer[] = [];
  let at = 0;
  for (const p of parts) {
    bufferViews.push({ buffer: 0, byteOffset: at, byteLength: p.length });
    const pad = (4 - (p.length % 4)) % 4;
    chunks.push(p, Buffer.alloc(pad));
    at += p.length + pad;
  }
  return glb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'Body', mesh: 0, skin: 0 },
      { name: 'Root', translation: [0, 0, 0], children: [2] },
      { name: 'Spine', translation: [0, 1, 0], children: [3] },
      { name: 'Head', translation: [0, 1, 0] },
    ],
    skins: [{ name: 'Armature', joints: [1, 2, 3], inverseBindMatrices: 4 }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 },
        indices: 1,
        material: 0,
      }],
    }],
    materials: [{
      pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0, roughnessFactor: 0.8 },
      doubleSided: true,
    }],
    animations: [{
      name: 'Sway',
      samplers: [{ input: 5, output: 6 }],
      channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }],
    }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.5, 0, 0], max: [0.5, 2, 0] },
      { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' },
      { bufferView: 2, componentType: 5123, count: 4, type: 'VEC4' },
      { bufferView: 3, componentType: 5126, count: 4, type: 'VEC4' },
      { bufferView: 4, componentType: 5126, count: 3, type: 'MAT4' },
      { bufferView: 5, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 6, componentType: 5126, count: 3, type: 'VEC4' },
    ],
    bufferViews,
    buffers: [{ byteLength: at }],
  }, Buffer.concat(chunks));
}

export function glb(json: object, bin: Buffer): Buffer {
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const body = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + text.length + 8 + body.length, 8);
  const chunk = (data: Buffer, type: number) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(data.length, 0);
    h.writeUInt32LE(type, 4);
    return Buffer.concat([h, data]);
  };
  return Buffer.concat([header, chunk(text, 0x4e4f534a), chunk(body, 0x004e4942)]);
}

/** A glTF that keeps its triangle in a separate .bin and its texture in a subfolder, as exporters often do. */
export function gltfWithSidecars(bin = 'scene.bin', texture = 'textures/wood.png') {
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const uvs = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer);
  const data = Buffer.concat([positions, uvs]);
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 }, doubleSided: true }],
    textures: [{ source: 0 }],
    images: [{ uri: texture }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
    bufferViews: [{ buffer: 0, byteLength: positions.length }, { buffer: 0, byteOffset: positions.length, byteLength: uvs.length }],
    buffers: [{ uri: bin, byteLength: data.length }],
  };
  return { gltf: JSON.stringify(json), bin: data };
}

export function asciiStl(): string {
  return [
    'solid test',
    'facet normal 0 0 1', 'outer loop', 'vertex 0 0 0', 'vertex 10 0 0', 'vertex 0 10 0', 'endloop', 'endfacet',
    'facet normal 0 0 1', 'outer loop', 'vertex 10 0 0', 'vertex 10 10 0', 'vertex 0 10 0', 'endloop', 'endfacet',
    'endsolid test', '',
  ].join('\n');
}

export function objWithMaterial(mtl = 'square.mtl') {
  return {
    obj: [`mtllib ${mtl}`, 'o Square', 'v 0 0 0', 'v 1 0 0', 'v 1 1 0', 'v 0 1 0', 'usemtl Red', 'f 1 2 3', 'f 1 3 4', ''].join('\n'),
    mtl: ['newmtl Red', 'Kd 0.9 0.1 0.1', ''].join('\n'),
  };
}

/** What a compiler's object file starts with: the .obj files a whole-computer search must leave out. */
export function coffObject(): Buffer {
  const b = Buffer.alloc(256);
  b.writeUInt16LE(0x8664, 0);
  b.writeUInt16LE(3, 2);
  return b;
}

/** A small PNG of one colour, with an alpha channel. */
export function png(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) Buffer.from(rgba).copy(row, 1 + x * 4);
  return pngFile(width, height, 6, Buffer.concat(Array.from({ length: height }, () => row)));
}

function pngFile(width: number, height: number, colourType: number, raw: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A zip file; entries are deflated unless `stored`. */
export function zip(entries: Record<string, Buffer | string>, stored = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const data = Buffer.from(value);
    const packed = stored ? data : zlib.deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A 3MF holding one triangle and, if given, a thumbnail at `thumbPath` named in the package relationships. */
export function threeMf(thumb: Buffer | null, thumbPath = 'Metadata/thumbnail.png'): Buffer {
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources><object id="1" type="model"><mesh>
  <vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices>
  <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
 </mesh></object></resources>
 <build><item objectid="1"/></build>
</model>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
 ${thumb ? `<Relationship Target="/${thumbPath}" Id="rel1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/>` : ''}
</Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
 <Default Extension="png" ContentType="image/png"/>
</Types>`;
  return zip({
    '[Content_Types].xml': types, '_rels/.rels': rels, '3D/3dmodel.model': model, ...(thumb ? { [thumbPath]: thumb } : {}),
  });
}

/**
 * A .blend file with only the blocks before the real data: render settings, the preview (bottom row first, as
 * Blender stores it) and the end marker. `header` picks the file header of Blender 5 or of earlier versions.
 */
export function blendFile(opts: {
  header: 'v5' | 'legacy64' | 'legacy32'; thumb?: { width: number; height: number; top: [number, number, number, number]; bottom: [number, number, number, number] };
}): Buffer {
  const blocks: Buffer[] = [];
  const block = (code: string, body: Buffer) => {
    let h: Buffer;
    if (opts.header === 'v5') {
      h = Buffer.alloc(32);
      h.write(code, 0, 'latin1');
      h.writeInt32LE(0, 4);
      h.writeBigUInt64LE(0x10n, 8);
      h.writeBigInt64LE(BigInt(body.length), 16);
      h.writeBigInt64LE(1n, 24);
    } else {
      const ptr = opts.header === 'legacy64' ? 8 : 4;
      h = Buffer.alloc(16 + ptr);
      h.write(code, 0, 'latin1');
      h.writeInt32LE(body.length, 4);
      h.writeInt32LE(0, 8 + ptr);
      h.writeInt32LE(1, 12 + ptr);
    }
    blocks.push(h, body);
  };
  block('REND', Buffer.alloc(64));
  if (opts.thumb) {
    const { width, height, top, bottom } = opts.thumb;
    const body = Buffer.alloc(8 + width * height * 4);
    body.writeInt32LE(width, 0);
    body.writeInt32LE(height, 4);
    for (let y = 0; y < height; y++) {
      // Stored bottom row first: the first half written is the bottom of the picture.
      const colour = y < height / 2 ? bottom : top;
      for (let x = 0; x < width; x++) Buffer.from(colour).copy(body, 8 + (y * width + x) * 4);
    }
    block('TEST', body);
  }
  block('GLOB', Buffer.alloc(32));
  block('ENDB', Buffer.alloc(0));
  const header = opts.header === 'v5' ? 'BLENDER17-01v0500' : opts.header === 'legacy64' ? 'BLENDER-v405' : 'BLENDER_v279';
  return Buffer.concat([Buffer.from(header, 'latin1'), ...blocks]);
}
