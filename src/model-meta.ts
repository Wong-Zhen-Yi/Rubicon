// What the server knows about 3D model files without drawing them: which extensions are models, whether a file
// really is one, and the preview picture some formats carry inside. The browser does all the 3D drawing.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** Formats the browser's viewer reads directly. */
export const BROWSER_MODEL_FORMATS = new Set([
  'glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', 'dae', '3mf', 'amf', '3ds', 'usdz', 'usd', 'usda', 'usdc', 'wrl', 'vox', 'lwo',
]);
/** Formats the server converts to glTF first, with Blender, when Blender is installed. */
export const BLENDER_MODEL_FORMATS = new Set(['blend']);
export const MODEL_EXTENSIONS = new Set([...BROWSER_MODEL_FORMATS, ...BLENDER_MODEL_FORMATS].map((f) => `.${f}`));

/**
 * Files a model may load from its own folder: glTF buffers, OBJ materials and textures. Nothing else beside a
 * model can be read through it.
 */
export const MODEL_RESOURCE_EXTENSIONS = new Set([
  '.bin', '.mtl', '.png', '.jpg', '.jpeg', '.jpe', '.webp', '.gif', '.bmp', '.tga', '.tif', '.tiff', '.ktx2', '.dds', '.hdr', '.exr', '.avif',
]);

export function modelFormat(file: string) {
  return path.extname(file).slice(1).toLowerCase();
}

export interface BlenderGlbOptions {
  /** Scene frame to evaluate before exporting (freezes the evaluated pose/transforms at that frame). */
  frame?: number;
  /** Blender view layer name to activate and export visible objects from. */
  viewLayer?: string;
}

/**
 * Blender Python script that converts the opened (or first CLI arg) .blend file to GLB while preserving
 * Pose Mode armature poses, constraints/IK at the current frame, multi-armature scenes, and shape keys.
 * Optionally switches to a named view layer (exporting only objects visible in that layer) and/or evaluates
 * a specific timeline frame. Filters kwargs against the installed Blender version's glTF exporter RNA
 * properties (Blender 3.x-5.x).
 */
export function blenderToGlbScript(options: BlenderGlbOptions = {}): string {
  const hasFrame = typeof options.frame === 'number' && Number.isFinite(options.frame);
  const viewLayer = typeof options.viewLayer === 'string' && options.viewLayer.trim() ? options.viewLayer.trim() : null;
  const lines = [
    'import bpy, math, sys',
    'args = sys.argv[sys.argv.index("--") + 1:]',
    'if len(args) >= 2:',
    '  bpy.ops.wm.open_mainfile(filepath=args[0])',
    '  out = args[1]',
    'else:',
    '  out = args[0]',
    'try:',
    '  if bpy.context.mode != "OBJECT":',
    '    bpy.ops.object.mode_set(mode="OBJECT")',
    'except Exception:',
    '  pass',
  ];
  if (viewLayer !== null) {
    lines.push(
      `vl_name = ${JSON.stringify(viewLayer)}`,
      'vl = bpy.context.scene.view_layers.get(vl_name)',
      'if vl is None:',
      '  for cand in bpy.context.scene.view_layers:',
      '    if cand.name.lower() == vl_name.lower():',
      '      vl = cand',
      '      break',
      'if vl is None:',
      '  avail = ", ".join(v.name for v in bpy.context.scene.view_layers)',
      '  raise RuntimeError(f"View layer {vl_name!r} not found. Available: {avail}")',
      'bpy.context.window.view_layer = vl',
    );
  }
  if (hasFrame) {
    lines.push(
      `f = float(${JSON.stringify(options.frame)})`,
      'fi = math.floor(f)',
      'bpy.context.scene.frame_set(fi, subframe=f - fi)',
    );
  }
  lines.push(
    'bpy.context.view_layer.update()',
    'vl_objs = bpy.context.view_layer.objects if bpy.context.view_layer else bpy.data.objects',
    'has_shape_keys = any(o.type == "MESH" and o.data and o.data.shape_keys and len(o.data.shape_keys.key_blocks) > 1 for o in vl_objs)',
    'props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())',
    'opts = {',
    '  "filepath": out,',
    '  "export_format": "GLB",',
    '  "use_selection": False,',
    ...(viewLayer !== null ? ['  "use_visible": True,'] : []),
    '  "export_apply": not has_shape_keys,',
    `  "export_animations": ${hasFrame ? 'False' : 'True'},`,
    '  "export_rest_position_armature": False,',
    '  "export_current_frame": True,',
    '  "export_anim_single_armature": False,',
    '  "export_morph": True,',
    '}',
    'bpy.ops.export_scene.gltf(**{k: v for k, v in opts.items() if k in props})',
  );
  return lines.join('\n');
}

async function readHead(file: string, length: number) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

const ZSTD = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const GZIP = Buffer.from([0x1f, 0x8b]);

/**
 * Whether the first bytes look like a model of the format its extension names. Keeps out files that share an
 * extension, such as the compilers' .obj object files, which a whole-computer search finds by the thousand.
 */
export async function looksLikeModel(file: string): Promise<boolean | null> {
  let head: Buffer;
  try {
    head = await readHead(file, 1024);
  } catch {
    return null;
  }
  if (head.length < 4) return false;
  const text = () => !head.includes(0);
  const starts = (s: string) => head.subarray(0, s.length).toString('latin1') === s;
  const trimmed = () => head.toString('latin1').replace(/^\uFEFF|^\xEF\xBB\xBF/, '').trimStart();
  switch (modelFormat(file)) {
    case 'glb': return starts('glTF');
    case 'gltf': return text() && trimmed().startsWith('{');
    case 'obj': return text();
    case 'stl': return true; // Binary STL starts with an 80-byte header anyone can write anything in.
    case 'ply': return starts('ply');
    case 'fbx': return starts('Kaydara FBX Binary') || text();
    case 'dae': return text() && trimmed().startsWith('<');
    case 'amf': return starts('PK') || (text() && trimmed().startsWith('<'));
    case '3mf': case 'usdz': return starts('PK');
    case '3ds': return head.readUInt16LE(0) === 0x4d4d;
    case 'usd': return starts('PXR-USDC') || starts('#usda');
    case 'usdc': return starts('PXR-USDC');
    case 'usda': return starts('#usda');
    case 'wrl': return starts('#VRML');
    case 'vox': return starts('VOX ');
    case 'lwo': return starts('FORM');
    case 'blend': return starts('BLENDER') || head.subarray(0, 4).equals(ZSTD) || head.subarray(0, 2).equals(GZIP);
    default: return false;
  }
}

/** The start of a file, decompressed if Blender saved it compressed. At most `limit` bytes. */
async function readStart(file: string, limit: number): Promise<Buffer> {
  const head = await readHead(file, 4);
  const inflate = head.equals(ZSTD) ? zlib.createZstdDecompress() : head.subarray(0, 2).equals(GZIP) ? zlib.createGunzip() : null;
  if (!inflate) return readHead(file, limit);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const source = fs.createReadStream(file, { highWaterMark: 64 * 1024 });
    const done = () => {
      source.destroy();
      inflate.destroy();
      const out = Buffer.concat(chunks);
      resolve(out.subarray(0, Math.min(limit, out.length)));
    };
    inflate.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= limit) done();
    });
    inflate.on('end', done);
    // A damaged file still gives whatever came out before the damage.
    inflate.on('error', done);
    source.on('error', done);
    source.pipe(inflate);
  });
}

export interface RgbaImage {
  width: number;
  height: number;
  /** Rows top to bottom, four bytes a pixel. */
  pixels: Buffer;
}

/**
 * The preview Blender saves at the start of a .blend file (its "TEST" block), or null when it has none, as with
 * files saved from a script. Reads both the file header Blender used up to 4.x and the one 5.0 brought in.
 */
export async function readBlendThumbnail(file: string): Promise<RgbaImage | null> {
  let data: Buffer;
  try {
    data = await readStart(file, 2 * 1024 * 1024);
  } catch {
    return null;
  }
  return blendThumbnail(data);
}

export function blendThumbnail(data: Buffer): RgbaImage | null {
  if (data.length < 12 || data.toString('latin1', 0, 7) !== 'BLENDER') return null;
  let off: number;
  let little: boolean;
  let block: (at: number) => { code: string; len: number; size: number };
  if (/^\d\d$/.test(data.toString('latin1', 7, 9))) {
    // 5.0 and later: "BLENDER17-01v0500", header length then file format version; 32-byte block headers.
    off = Number(data.toString('latin1', 7, 9));
    little = data[12] === 0x76; // 'v'
    if (off < 13 || off > data.length) return null;
    block = (at) => ({
      code: data.toString('latin1', at, at + 4),
      len: Number(little ? data.readBigInt64LE(at + 16) : data.readBigInt64BE(at + 16)),
      size: 32,
    });
  } else {
    // "BLENDER-v405": '-' for 8-byte pointers or '_' for 4-byte ones, then 'v' little or 'V' big endian.
    const pointer = data[7] === 0x2d ? 8 : 4;
    little = data[8] === 0x76;
    off = 12;
    block = (at) => ({
      code: data.toString('latin1', at, at + 4),
      len: little ? data.readInt32LE(at + 4) : data.readInt32BE(at + 4),
      size: 16 + pointer,
    });
  }
  // The preview comes straight after the render settings, before the file's real data, so a few blocks are enough.
  for (let i = 0; i < 16; i++) {
    if (off + 32 > data.length) return null;
    const b = block(off);
    if (b.len < 0 || !Number.isSafeInteger(b.len)) return null;
    const body = off + b.size;
    if (b.code === 'TEST') {
      if (body + 8 > data.length) return null;
      const width = little ? data.readInt32LE(body) : data.readInt32BE(body);
      const height = little ? data.readInt32LE(body + 4) : data.readInt32BE(body + 4);
      const bytes = width * height * 4;
      if (width < 1 || height < 1 || width > 2048 || height > 2048 || b.len < 8 + bytes || body + 8 + bytes > data.length) return null;
      // Stored bottom row first.
      const src = data.subarray(body + 8, body + 8 + bytes);
      const pixels = Buffer.alloc(bytes);
      const row = width * 4;
      for (let y = 0; y < height; y++) src.copy(pixels, (height - 1 - y) * row, y * row, (y + 1) * row);
      return { width, height, pixels };
    }
    if (b.code === 'ENDB' || b.code === 'GLOB' || b.code === 'DATA') return null;
    off = body + b.len;
  }
  return null;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** The entries of a zip file (3MF and USDZ are zips), from its central directory. */
async function zipEntries(fh: fs.promises.FileHandle, fileSize: number): Promise<ZipEntry[]> {
  const tailSize = Math.min(fileSize, 65557);
  const tail = Buffer.alloc(tailSize);
  await fh.read(tail, 0, tailSize, fileSize - tailSize);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdSize > 8 * 1024 * 1024 || cdOffset + cdSize > fileSize) return [];
  const cd = Buffer.alloc(cdSize);
  await fh.read(cd, 0, cdSize, cdOffset);
  const out: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count && at + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(at) !== 0x02014b50) break;
    const nameLen = cd.readUInt16LE(at + 28);
    out.push({
      method: cd.readUInt16LE(at + 10),
      compressedSize: cd.readUInt32LE(at + 20),
      size: cd.readUInt32LE(at + 24),
      name: cd.toString('utf8', at + 46, at + 46 + nameLen),
      offset: cd.readUInt32LE(at + 42),
    });
    at += 46 + nameLen + cd.readUInt16LE(at + 30) + cd.readUInt16LE(at + 32);
  }
  return out;
}

async function zipRead(fh: fs.promises.FileHandle, e: ZipEntry, max: number): Promise<Buffer | null> {
  if (e.size > max || e.compressedSize > max) return null;
  const local = Buffer.alloc(30);
  await fh.read(local, 0, 30, e.offset);
  if (local.readUInt32LE(0) !== 0x04034b50) return null;
  const start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const raw = Buffer.alloc(e.compressedSize);
  await fh.read(raw, 0, e.compressedSize, start);
  if (e.method === 0) return raw;
  if (e.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: max });
  return null;
}

/**
 * The picture a 3MF file carries (slicers and CAD programs save one), as PNG or JPEG bytes. Found through the
 * package's relationships, or at the usual Metadata/thumbnail.png.
 */
export async function read3mfThumbnail(file: string): Promise<Buffer | null> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    const entries = await zipEntries(fh, size);
    const byName = new Map(entries.map((e) => [e.name.toLowerCase(), e]));
    let target: string | undefined;
    const rels = byName.get('_rels/.rels');
    if (rels) {
      const xml = (await zipRead(fh, rels, 1024 * 1024))?.toString('utf8') ?? '';
      for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
        if (!/Type="[^"]*\/thumbnail"/.test(m[0])) continue;
        target = /Target="([^"]+)"/.exec(m[0])?.[1];
        if (target) break;
      }
    }
    const entry = (target && byName.get(target.replace(/^\//, '').toLowerCase()))
      ?? entries.find((e) => /(^|\/)thumbnail\.(png|jpe?g)$/i.test(e.name));
    if (!entry) return null;
    const bytes = await zipRead(fh, entry, 16 * 1024 * 1024);
    if (!bytes) return null;
    const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    return png || jpeg ? bytes : null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/**
 * Where a file a model asks for (a texture, buffer or material) is, inside the model's own folder: `rel` as
 * written, or else just its name, which finds textures a model names by a path on another computer. The last
 * part may differ in case, as files made on Windows often do. Null when there's no such file there.
 */
export async function findModelResource(modelPath: string, rel: string): Promise<string | null> {
  const folder = path.dirname(modelPath);
  let realFolder: string;
  try {
    realFolder = await fs.promises.realpath(folder);
  } catch {
    return null;
  }
  const clean = rel.replace(/\\/g, '/');
  if (clean.includes('\0') || !clean) return null;
  const inside = (p: string) => {
    const r = path.relative(realFolder, p);
    return !!r && !r.startsWith('..') && !path.isAbsolute(r);
  };
  const tries = [...new Set([clean, path.posix.basename(clean)])];
  for (const t of tries) {
    const wanted = path.resolve(folder, t);
    const r = path.relative(folder, wanted);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) continue;
    // The model itself is in the library, even when it is a link to a file elsewhere.
    if (wanted === path.resolve(modelPath)) return wanted;
    if (!MODEL_RESOURCE_EXTENSIONS.has(path.extname(wanted).toLowerCase())) continue;
    for (const candidate of [wanted, await caseInsensitive(wanted)]) {
      if (!candidate) continue;
      try {
        const real = await fs.promises.realpath(candidate);
        // A link may point anywhere: only a file that really is inside the folder counts.
        if (!inside(real)) continue;
        if ((await fs.promises.stat(real)).isFile()) return real;
      } catch {
        // Not there; try the next spelling.
      }
    }
  }
  return null;
}

async function caseInsensitive(file: string): Promise<string | null> {
  const dir = path.dirname(file);
  const name = path.basename(file).toLowerCase();
  try {
    const hit = (await fs.promises.readdir(dir)).find((n) => n.toLowerCase() === name);
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}
