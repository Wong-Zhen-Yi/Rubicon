import fs from 'node:fs';
import { runPiped } from '../ffmpeg.ts';

/** Textures in a light copy are kept within this many pixels on their long side. */
export const LIGHT_TEXTURE_SIDE = 2048;
/** With less picture data than this, and no texture over the limit, a light copy wouldn't be worth its disk space. */
const WORTHWHILE_BYTES = 8 * 1024 * 1024;
/** Pictures smaller than this are kept as they are, unless they are over the limit: a plain one is small only on disk. */
const SMALL_IMAGE_BYTES = 64 * 1024;
/** Non-oversized JPEGs already at or below this byte density don't benefit from re-encoding. */
const COMPACT_JPEG_BPP = 0.35;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const ZERO_PAD = Buffer.alloc(8);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Extensions that only read colour from their textures. With any other, transparency is kept to be safe. */
const COLOUR_ONLY = new Set([
  'KHR_materials_emissive_strength', 'KHR_materials_transmission', 'KHR_materials_clearcoat', 'KHR_materials_ior',
  'KHR_materials_volume', 'KHR_materials_unlit', 'KHR_texture_transform', 'KHR_draco_mesh_compression', 'KHR_lights_punctual',
]);

interface BufferView { buffer: number; byteOffset?: number; byteLength: number; extensions?: object }
interface Gltf {
  asset?: { extras?: object };
  buffers?: { byteLength: number; uri?: string }[];
  bufferViews?: BufferView[];
  images?: { bufferView?: number; mimeType?: string }[];
  materials?: { alphaMode?: string }[];
  extensionsUsed?: string[];
}

interface Glb { json: Gltf; binStart: number; binLength: number }

async function readExact(fh: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(out, done, length - done, position + done);
    if (!bytesRead) throw new Error('The GLB ends early');
    done += bytesRead;
  }
  return out;
}

/** Read JPEG width/height from its SOF marker inside the first 64 KB of the image buffer view. */
async function readJpegDims(fh: fs.promises.FileHandle, start: number, byteLength: number): Promise<{ w: number; h: number } | null> {
  const probeLen = Math.min(byteLength, 64 * 1024);
  if (probeLen < 12) return null;
  const buf = await readExact(fh, start, probeLen);
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  for (let i = 0; i < 200 && pos + 4 <= buf.length; i++) {
    if (buf[pos] !== 0xff) break;
    const marker = buf[pos + 1];
    if (marker === 0xff) { pos++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
    if (marker === 0xda || marker === 0xd9) break;
    const segLen = buf.readUInt16BE(pos + 2);
    if (segLen < 2) break;
    if (JPEG_SOF.has(marker)) {
      if (pos + 9 <= buf.length) {
        const h = buf.readUInt16BE(pos + 5);
        const w = buf.readUInt16BE(pos + 7);
        if (w > 0 && h > 0) return { w, h };
      }
      break;
    }
    pos += 2 + segLen;
  }
  return null;
}

/** The JSON and where the binary data is, or null when the file isn't laid out the usual way. */
async function readGlb(fh: fs.promises.FileHandle): Promise<Glb | null> {
  const { size } = await fh.stat();
  if (size < 28) return null;
  const head = await readExact(fh, 0, 20);
  const jsonLength = head.readUInt32LE(12);
  if (head.toString('latin1', 0, 4) !== 'glTF' || head.readUInt32LE(4) !== 2 || head.readUInt32LE(16) !== JSON_CHUNK) return null;
  if (jsonLength > MAX_JSON_BYTES || 28 + jsonLength > size) return null;
  const json = JSON.parse((await readExact(fh, 20, jsonLength)).toString('utf8')) as Gltf;
  const bin = await readExact(fh, 20 + jsonLength, 8);
  const binStart = 28 + jsonLength;
  const binLength = bin.readUInt32LE(0);
  if (bin.readUInt32LE(4) !== BIN_CHUNK || binStart + binLength > size) return null;
  return { json, binStart, binLength };
}

const pad = (n: number, to: number) => (to - (n % to)) % to;

/**
 * Writes a copy of the GLB `source` to `out` with its textures shrunk to `LIGHT_TEXTURE_SIDE` and saved as JPEG.
 * Meshes, materials and animations are copied untouched. The copy's `asset.extras.rubiconLight` tells the viewer what
 * it got. Returns false, writing nothing, when the file is light already or is laid out in a way this doesn't handle.
 */
export async function writeLightGlb(ffmpeg: string, source: string, out: string): Promise<boolean> {
  const fh = await fs.promises.open(source, 'r');
  try {
    const glb = await readGlb(fh);
    if (!glb) return false;
    const { json, binStart, binLength } = glb;
    const views = json.bufferViews ?? [];
    if (json.buffers?.length !== 1 || json.buffers[0].uri) return false;
    // Meshopt keeps second offsets into the buffer in its extension.
    if (views.some((v) => v.extensions || v.buffer !== 0 || (v.byteOffset ?? 0) + v.byteLength > binLength)) return false;

    const images = (json.images ?? []).filter((i) => (i.mimeType === 'image/png' || i.mimeType === 'image/jpeg') && views[i.bufferView ?? -1]);
    let total = 0;
    const oversized = new Set<number>();
    const jpegDims = new Map<number, { w: number; h: number }>();
    const inspected = new Set<number>();
    for (const image of images) {
      const idx = image.bufferView!;
      const v = views[idx];
      if (inspected.has(idx)) continue;
      inspected.add(idx);
      total += v.byteLength;
      if (image.mimeType === 'image/png' && v.byteLength >= 24) {
        const ihdr = await readExact(fh, binStart + (v.byteOffset ?? 0), 24);
        if (Math.max(ihdr.readUInt32BE(16), ihdr.readUInt32BE(20)) > LIGHT_TEXTURE_SIDE) oversized.add(idx);
      } else if (image.mimeType === 'image/jpeg') {
        const dims = await readJpegDims(fh, binStart + (v.byteOffset ?? 0), v.byteLength);
        if (dims) {
          jpegDims.set(idx, dims);
          if (Math.max(dims.w, dims.h) > LIGHT_TEXTURE_SIDE) oversized.add(idx);
        }
      }
    }
    if (!oversized.size && total < WORTHWHILE_BYTES) return false;

    // JPEG has no transparency, so PNG stays wherever a material might use it.
    const keepAlpha = (json.materials ?? []).some((m) => m.alphaMode && m.alphaMode !== 'OPAQUE')
      || (json.extensionsUsed ?? []).some((x) => !COLOUR_ONLY.has(x));
    const replaced = new Map<number, Buffer>();
    const queue = [...new Map(images.map((i) => [i.bufferView!, i])).values()]
      .filter((i) => {
        const idx = i.bufferView!;
        if (oversized.has(idx)) return true;
        const v = views[idx];
        if (v.byteLength < SMALL_IMAGE_BYTES) return false;
        if (i.mimeType === 'image/jpeg') {
          const dims = jpegDims.get(idx);
          if (dims && v.byteLength / (dims.w * dims.h) <= COMPACT_JPEG_BPP) return false;
        }
        return true;
      });
    const shrink = async () => {
      for (let image = queue.shift(); image; image = queue.shift()) {
        const index = image.bufferView!;
        const v = views[index];
        const png = keepAlpha && image.mimeType === 'image/png';
        const raw = await readExact(fh, binStart + (v.byteOffset ?? 0), v.byteLength);
        const side = LIGHT_TEXTURE_SIDE;
        const scale = `scale=w='min(iw,${side})':h='min(ih,${side})':force_original_aspect_ratio=decrease:flags=lanczos`;
        const r = await runPiped(ffmpeg, [
          '-hide_banner', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1',
          '-f', image.mimeType === 'image/png' ? 'png_pipe' : 'jpeg_pipe', '-i', 'pipe:0', '-frames:v', '1',
          // Full colour resolution: normal maps keep directions in their colours.
          '-vf', png ? scale : `${scale},format=yuvj444p`, ...(png ? ['-c:v', 'png'] : ['-c:v', 'mjpeg', '-q:v', '2']),
          '-f', 'image2pipe', 'pipe:1',
        ], raw, { timeoutMs: 60000, lowPriority: true });
        if (r.code !== 0) throw new Error('A texture could not be shrunk');
        const small = r.stdout;
        if (!small.length || (small.length >= v.byteLength && !oversized.has(index))) continue;
        replaced.set(index, small);
        for (const same of images) if (same.bufferView === index) same.mimeType = png ? 'image/png' : 'image/jpeg';
      }
    };
    const workers = await Promise.allSettled([shrink(), shrink(), shrink()]);
    for (const w of workers) if (w.status === 'rejected') throw w.reason;
    if (!replaced.size) return false;

    // The binary data again, each view at its new place. Eight bytes suits every kind of accessor.
    const from = views.map((v) => ({ offset: v.byteOffset ?? 0, length: v.byteLength }));
    let length = 0;
    views.forEach((v, i) => {
      v.byteOffset = length;
      v.byteLength = replaced.get(i)?.length ?? v.byteLength;
      length += v.byteLength + pad(v.byteLength, 8);
    });
    json.buffers[0].byteLength = length;
    json.asset = { ...json.asset, extras: { ...json.asset?.extras, rubiconLight: true } };
    let text = Buffer.from(JSON.stringify(json));
    text = Buffer.concat([text, Buffer.alloc(pad(text.length, 4), 0x20)]);
    const head = Buffer.alloc(20);
    head.write('glTF', 0, 'latin1');
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(28 + text.length + length, 8);
    head.writeUInt32LE(text.length, 12);
    head.writeUInt32LE(JSON_CHUNK, 16);
    const binHead = Buffer.alloc(8);
    binHead.writeUInt32LE(length, 0);
    binHead.writeUInt32LE(BIN_CHUNK, 4);
    const target = await fs.promises.open(out, 'w');
    try {
      await target.writev([head, text, binHead]);
      for (let i = 0; i < views.length; i++) {
        const data = replaced.get(i) ?? await readExact(fh, binStart + from[i].offset, from[i].length);
        const padding = pad(data.length, 8);
        if (padding) await target.writev([data, ZERO_PAD.subarray(0, padding)]);
        else await target.writeFile(data);
      }
    } finally {
      await target.close();
    }
    return true;
  } finally {
    await fh.close();
  }
}
