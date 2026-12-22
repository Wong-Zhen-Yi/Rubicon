// Reads what the photo library needs from a picture's own headers: its size, EXIF date, orientation and camera,
// and for camera RAW files the JPEG preview the camera embedded. Reading headers instead of running ffprobe keeps a
// scan of a whole computer light. Nothing here throws on bad data: unknown fields come back null.
import fs from 'node:fs';
import path from 'node:path';

/** Formats every browser shows as they are. */
export const BROWSER_PHOTO_FORMATS = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'gif', 'webp', 'avif', 'bmp']);
/** Formats ffmpeg converts to JPEG. */
export const CONVERTED_PHOTO_FORMATS = new Set(['tif', 'tiff', 'heic', 'heif', 'hif', 'jxl']);
/** Camera RAW: shown from the JPEG preview inside the file, or converted by ffmpeg when there is none. */
export const RAW_PHOTO_FORMATS = new Set([
  'dng', 'cr2', 'cr3', 'nef', 'nrw', 'arw', 'srf', 'sr2', 'orf', 'rw2', 'rwl', 'raf', 'pef', 'srw',
  '3fr', 'erf', 'kdc', 'dcr', 'mos', 'iiq', 'mrw', 'x3f',
]);
export const PHOTO_EXTENSIONS = new Set(
  [...BROWSER_PHOTO_FORMATS, ...CONVERTED_PHOTO_FORMATS, ...RAW_PHOTO_FORMATS].map((f) => `.${f}`),
);

export function photoFormat(file: string) {
  return path.extname(file).slice(1).toLowerCase();
}

export interface PhotoMeta {
  /** Stored size, before `orientation` is applied. */
  width: number | null;
  height: number | null;
  /** EXIF orientation, 1-8. 1 when the format's own rotation is left to the decoder. */
  orientation: number;
  /** Seconds since 1970, reading the camera's clock as local time. */
  takenAt: number | null;
  camera: string | null;
  /** RAW only: the embedded JPEG that stands in for the picture. */
  preview: { offset: number; length: number } | null;
}

/** Width and height as the picture is shown, after its orientation turns it. */
export function displaySize(meta: Pick<PhotoMeta, 'width' | 'height' | 'orientation'>) {
  return meta.orientation >= 5 && meta.orientation <= 8
    ? { width: meta.height, height: meta.width }
    : { width: meta.width, height: meta.height };
}

const EMPTY: PhotoMeta = { width: null, height: null, orientation: 1, takenAt: null, camera: null, preview: null };
/** At most this much of one file is read, so a damaged file can't make the scan read gigabytes. */
const READ_BUDGET = 4 * 1024 * 1024;
/** First chunk read in a single syscall; almost all photo headers fit inside 64 KB. */
const HEAD_BUF_BYTES = 64 * 1024;

type Read = (offset: number, length: number) => Promise<Buffer>;

export async function readPhotoMeta(file: string, knownSize?: number): Promise<PhotoMeta> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch {
    return { ...EMPTY };
  }
  try {
    const statSize = knownSize !== undefined ? knownSize : (await handle.stat()).size;
    if (statSize <= 0) return { ...EMPTY };
    const headLen = Math.min(statSize, HEAD_BUF_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const { bytesRead } = await handle.read(headBuf, headRead, headLen - headRead, headRead);
      if (bytesRead === 0) break;
      headRead += bytesRead;
    }
    const head = headBuf.subarray(0, headRead);
    const size = headRead < headLen ? headRead : statSize;
    let budget = Math.max(0, READ_BUDGET - head.length);
    const read: Read = async (offset, length) => {
      if (offset < 0 || offset >= size || length <= 0) return Buffer.alloc(0);
      const avail = Math.min(length, size - offset);
      if (offset + avail <= head.length) return head.subarray(offset, offset + avail);
      if (offset < head.length) {
        const fromHead = head.length - offset;
        const need = Math.min(avail - fromHead, budget);
        if (need <= 0) throw new Error('read budget spent');
        budget -= need;
        const out = Buffer.allocUnsafe(fromHead + need);
        head.copy(out, 0, offset, head.length);
        const { bytesRead } = await handle.read(out, fromHead, need, head.length);
        return out.subarray(0, fromHead + bytesRead);
      }
      const n = Math.min(avail, budget);
      if (n <= 0) throw new Error('read budget spent');
      budget -= n;
      const buf = Buffer.allocUnsafe(n);
      const { bytesRead } = await handle.read(buf, 0, n, offset);
      return buf.subarray(0, bytesRead);
    };
    return { ...EMPTY, ...(await sniff(read, size, photoFormat(file))) };
  } catch {
    return { ...EMPTY };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function sniff(read: Read, size: number, format: string): Promise<Partial<PhotoMeta>> {
  const head = await read(0, 64);
  if (head.length < 12) return {};
  if (head[0] === 0xff && head[1] === 0xd8) {
    const { sof: _sof, ...jpeg } = await jpegMeta(read, 0);
    return jpeg;
  }
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  }
  if (head.toString('latin1', 0, 4) === 'GIF8') return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return webpMeta(read, size);
  if (head.toString('latin1', 0, 2) === 'BM') return { width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)) };
  if (head.toString('latin1', 0, 16) === 'FUJIFILMCCD-RAW ') return rafMeta(read, head.length >= 92 ? head : await read(0, 92));
  if (head[0] === 0xff && head[1] === 0x0a) return jxlCodestream(await read(2, 64));
  if (head.toString('latin1', 4, 8) === 'ftyp') return bmffMeta(read, size);
  if (head.toString('latin1', 4, 8) === 'JXL ') return bmffMeta(read, size);
  const order = head.toString('latin1', 0, 2);
  if (order === 'II' || order === 'MM') return tiffFileMeta(read, format);
  return {};
}

// ---- JPEG --------------------------------------------------------------------------------------

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

interface JpegInfo extends Partial<PhotoMeta> {
  /** The SOF marker: 0xc0-0xc2 are the kinds browsers and ffmpeg decode. */
  sof: number | null;
}

async function jpegMeta(read: Read, base: number): Promise<JpegInfo> {
  const out: JpegInfo = { sof: null };
  let pos = base + 2;
  for (let segments = 0; segments < 200; segments++) {
    const hdr = await read(pos, 4);
    if (hdr.length < 4 || hdr[0] !== 0xff) break;
    const marker = hdr[1];
    if (marker === 0xff) {
      pos++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const len = hdr.readUInt16BE(2);
    if (len < 2) break;
    if (SOF.has(marker)) {
      const seg = await read(pos + 4, 5);
      if (seg.length === 5) {
        out.height = seg.readUInt16BE(1) || null;
        out.width = seg.readUInt16BE(3) || null;
        out.sof = marker;
      }
      break;
    }
    if (marker === 0xe1 && out.takenAt === undefined) {
      const seg = await read(pos + 4, len - 2);
      if (seg.toString('latin1', 0, 6) === 'Exif\0\0') {
        const tiff = seg.subarray(6);
        Object.assign(out, exifFields(await parseTiff(bufferReader(tiff))));
      }
    }
    pos += 2 + len;
  }
  return out;
}

// ---- TIFF and EXIF -----------------------------------------------------------------------------

interface TiffInfo {
  width: number | null;
  height: number | null;
  orientation: number | null;
  make: string | null;
  model: string | null;
  takenAt: number | null;
  /** Embedded JPEGs (EXIF thumbnails, RAW previews), as offsets from the start of the TIFF data. */
  jpegs: { offset: number; length: number }[];
}

function bufferReader(buf: Buffer): Read {
  return async (offset, length) => buf.subarray(Math.max(0, offset), Math.max(0, offset) + Math.max(0, length));
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

async function parseTiff(read: Read): Promise<TiffInfo> {
  const info: TiffInfo = { width: null, height: null, orientation: null, make: null, model: null, takenAt: null, jpegs: [] };
  const head = await read(0, 8);
  if (head.length < 8) return info;
  const order = head.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return info;
  const le = order === 'II';
  const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));

  const queue: { offset: number; depth: number; first: boolean }[] = [{ offset: u32(head, 4), depth: 0, first: true }];
  const visited = new Set<number>();
  let dateDigitized: number | null = null;
  for (let ifds = 0; queue.length && ifds < 32; ifds++) {
    const { offset, depth, first } = queue.shift()!;
    if (!offset || visited.has(offset)) continue;
    visited.add(offset);
    const countBuf = await read(offset, 2);
    if (countBuf.length < 2) continue;
    const count = Math.min(u16(countBuf, 0), 1000);
    const table = await read(offset + 2, count * 12 + 4);
    if (table.length < count * 12) continue;

    let compression: number | null = null;
    let strip: number | null = null;
    let stripLength: number | null = null;
    let jpegAt: number | null = null;
    let jpegLength: number | null = null;
    for (let i = 0; i < count; i++) {
      const e = i * 12;
      const tag = u16(table, e);
      const type = u16(table, e + 2);
      const n = u32(table, e + 4);
      const bytes = (TYPE_SIZE[type] ?? 1) * n;
      const inline = bytes <= 4;
      const valueAt = inline ? -1 : u32(table, e + 8);
      const num = () => (type === 3 ? u16(table, e + 8) : u32(table, e + 8));
      const text = async () => {
        const raw = inline ? table.subarray(e + 8, e + 8 + n) : await read(valueAt, Math.min(n, 256));
        return raw.toString('latin1').replace(/\0[\s\S]*$/, '').trim() || null;
      };
      const longs = async () => {
        if (inline) return [num()];
        const raw = await read(valueAt, Math.min(n, 64) * 4);
        const out: number[] = [];
        for (let k = 0; k + 4 <= raw.length; k += 4) out.push(u32(raw, k));
        return out;
      };
      switch (tag) {
        case 0x100: if (first) info.width = num(); break;
        case 0x101: if (first) info.height = num(); break;
        case 0x103: compression = num(); break;
        case 0x10f: if (first) info.make = await text(); break;
        case 0x110: if (first) info.model = await text(); break;
        case 0x111: if (n === 1) strip = num(); break;
        case 0x112: if (first) info.orientation = num(); break;
        case 0x117: if (n === 1) stripLength = num(); break;
        case 0x201: jpegAt = num(); break;
        case 0x202: jpegLength = num(); break;
        case 0x002e: if (type === 7 && !inline) info.jpegs.push({ offset: valueAt, length: n }); break; // Panasonic JpgFromRaw
        case 0x9003: info.takenAt = exifDate(await text()) ?? info.takenAt; break;
        case 0x9004: dateDigitized = exifDate(await text()); break;
        case 0x8769: // EXIF
        case 0x14a: // SubIFDs (DNG, NEF, ARW previews)
          if (depth < 3) for (const sub of await longs()) queue.push({ offset: sub, depth: depth + 1, first: false });
          break;
      }
    }
    if (jpegAt && jpegLength) info.jpegs.push({ offset: jpegAt, length: jpegLength });
    if ((compression === 6 || compression === 7) && strip && stripLength) info.jpegs.push({ offset: strip, length: stripLength });
    if (count * 12 + 4 <= table.length) {
      const next = u32(table, count * 12);
      if (next && depth < 3) queue.push({ offset: next, depth, first: false });
    }
  }
  info.takenAt ??= dateDigitized;
  return info;
}

function exifFields(t: TiffInfo): Partial<PhotoMeta> {
  const out: Partial<PhotoMeta> = {};
  if (t.orientation && t.orientation >= 1 && t.orientation <= 8) out.orientation = t.orientation;
  out.takenAt = t.takenAt;
  out.camera = cameraName(t.make, t.model);
  return out;
}

export function cameraName(make: string | null, model: string | null) {
  if (!model) return make;
  if (!make || model.toLowerCase().startsWith(make.split(/\s/)[0].toLowerCase())) return model;
  return `${make} ${model}`;
}

/** "2023:07:14 18:22:05" as the camera's local time. */
export function exifDate(text: string | null): number | null {
  const m = text?.match(/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  const t = new Date(y, mo - 1, d, h, mi, s).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** TIFF files and the RAW formats built on TIFF (DNG, CR2, NEF, ARW, ORF, RW2, PEF, SRW...). */
async function tiffFileMeta(read: Read, format: string): Promise<Partial<PhotoMeta>> {
  const t = await parseTiff(read);
  const out = exifFields(t);
  if (!RAW_PHOTO_FORMATS.has(format)) return { ...out, width: t.width, height: t.height };
  const preview = await bestPreview(read, t.jpegs);
  return preview ? { ...out, ...preview } : out;
}

/** The largest embedded JPEG a browser could decode (not the lossless kind some RAW files store). */
async function bestPreview(read: Read, jpegs: { offset: number; length: number }[]) {
  const seen = new Set<number>();
  const sorted = jpegs.filter((j) => j.length > 512 && !seen.has(j.offset) && seen.add(j.offset)).sort((a, b) => b.length - a.length);
  for (const j of sorted.slice(0, 4)) {
    const soi = await read(j.offset, 2);
    if (soi.length < 2 || soi[0] !== 0xff || soi[1] !== 0xd8) continue;
    const info = await jpegMeta(read, j.offset);
    if (info.sof === null || info.sof > 0xc2 || !info.width || !info.height) continue;
    return { width: info.width, height: info.height, preview: { offset: j.offset, length: j.length } };
  }
  return null;
}

// ---- Fujifilm RAF ------------------------------------------------------------------------------

async function rafMeta(read: Read, head: Buffer): Promise<Partial<PhotoMeta>> {
  const offset = head.readUInt32BE(84);
  const length = head.readUInt32BE(88);
  const soi = await read(offset, 2);
  if (soi[0] !== 0xff || soi[1] !== 0xd8) return {};
  const jpeg = await jpegMeta(read, offset);
  if (!jpeg.width || !jpeg.height || jpeg.sof === null || jpeg.sof > 0xc2) return {};
  const { sof: _sof, ...rest } = jpeg;
  return { ...rest, preview: { offset, length } };
}

// ---- WebP --------------------------------------------------------------------------------------

async function webpMeta(read: Read, size: number): Promise<Partial<PhotoMeta>> {
  const out: Partial<PhotoMeta> = {};
  let pos = 12;
  for (let chunks = 0; chunks < 64 && pos + 8 <= size; chunks++) {
    const hdr = await read(pos, 8);
    if (hdr.length < 8) break;
    const id = hdr.toString('latin1', 0, 4);
    const len = hdr.readUInt32LE(4);
    if (id === 'VP8X' || id === 'VP8 ' || id === 'VP8L') {
      const d = await read(pos + 8, 10);
      if (id === 'VP8X' && d.length >= 10) {
        out.width = 1 + d.readUIntLE(4, 3);
        out.height = 1 + d.readUIntLE(7, 3);
      } else if (id === 'VP8 ' && d.length >= 10 && d[3] === 0x9d && d[4] === 0x01 && d[5] === 0x2a) {
        out.width ??= d.readUInt16LE(6) & 0x3fff;
        out.height ??= d.readUInt16LE(8) & 0x3fff;
      } else if (id === 'VP8L' && d.length >= 5 && d[0] === 0x2f) {
        out.width ??= 1 + (((d[2] & 0x3f) << 8) | d[1]);
        out.height ??= 1 + (((d[4] & 0x0f) << 10) | (d[3] << 2) | ((d[2] & 0xc0) >> 6));
      }
    } else if (id === 'EXIF') {
      let tiff = await read(pos + 8, len);
      if (tiff.toString('latin1', 0, 6) === 'Exif\0\0') tiff = tiff.subarray(6);
      // Browsers don't agree on WebP's EXIF orientation, so it is left alone: only the date and camera count.
      const { orientation: _o, ...rest } = exifFields(await parseTiff(bufferReader(tiff)));
      Object.assign(out, rest);
    }
    pos += 8 + len + (len & 1);
  }
  return out;
}

// ---- ISO base media: HEIF, HEIC, AVIF, Canon CR3, JPEG XL containers ---------------------------

interface Box { type: string; start: number; body: number; end: number }

async function boxes(read: Read, from: number, to: number, limit = 256): Promise<Box[]> {
  const out: Box[] = [];
  let pos = from;
  while (pos + 8 <= to && out.length < limit) {
    const h = await read(pos, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let body = pos + 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = Number(h.readBigUInt64BE(8));
      body = pos + 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < body - pos || pos + size > to + 8) break;
    out.push({ type, start: pos, body, end: Math.min(pos + size, to) });
    pos += size;
  }
  return out;
}

const CANON_PREVIEW_UUID = 'eaf42b5e1c984b88b9fbb7dc406e4d16';
const CANON_META_UUID = '85c0b687820f11e08111f4ce462b6a48';

async function bmffMeta(read: Read, size: number): Promise<Partial<PhotoMeta>> {
  const top = await boxes(read, 0, size);
  const ftyp = top.find((b) => b.type === 'ftyp');
  const brand = ftyp ? (await read(ftyp.body, 4)).toString('latin1') : '';
  if (brand === 'crx ') return cr3Meta(read, top);
  if (top.some((b) => b.type === 'JXL ') || top.some((b) => b.type === 'jxlc' || b.type === 'jxlp')) return jxlContainer(read, top);
  const meta = top.find((b) => b.type === 'meta');
  return meta ? heifMeta(read, meta) : {};
}

async function cr3Meta(read: Read, top: Box[]): Promise<Partial<PhotoMeta>> {
  const out: Partial<PhotoMeta> = {};
  for (const b of top) {
    if (b.type !== 'uuid') continue;
    const id = (await read(b.body, 16)).toString('hex');
    if (id !== CANON_PREVIEW_UUID) continue;
    // A few header bytes, then a PRVW box: 4 unknown bytes, 1, width, height, 1, JPEG length, JPEG.
    const near = await read(b.body + 16, 64);
    const at = near.indexOf('PRVW', 0, 'latin1');
    if (at < 4) continue;
    const prvw = b.body + 16 + at - 4;
    const h = await read(prvw + 8, 16);
    if (h.length < 16) continue;
    const length = h.readUInt32BE(12);
    const offset = prvw + 24;
    const soi = await read(offset, 2);
    if (soi[0] !== 0xff || soi[1] !== 0xd8) continue;
    const jpeg = await jpegMeta(read, offset);
    if (jpeg.width && jpeg.height) Object.assign(out, { width: jpeg.width, height: jpeg.height, preview: { offset, length } });
  }
  const moov = top.find((b) => b.type === 'moov');
  if (moov) {
    for (const b of await boxes(read, moov.body, moov.end)) {
      if (b.type !== 'uuid' || (await read(b.body, 16)).toString('hex') !== CANON_META_UUID) continue;
      for (const c of await boxes(read, b.body + 16, b.end)) {
        if (c.type !== 'CMT1' && c.type !== 'CMT2') continue;
        const base = c.body;
        const t = await parseTiff((o, l) => read(base + o, l));
        if (c.type === 'CMT1') {
          if (t.orientation && t.orientation <= 8) out.orientation = t.orientation;
          out.camera = cameraName(t.make, t.model);
        } else {
          out.takenAt = t.takenAt;
        }
      }
    }
  }
  return out;
}

async function heifMeta(read: Read, meta: Box): Promise<Partial<PhotoMeta>> {
  const out: Partial<PhotoMeta> = {};
  // meta is a full box: 4 bytes of version and flags before its children.
  const children = await boxes(read, meta.body + 4, meta.end);
  const get = (t: string) => children.find((b) => b.type === t);
  let primary: number | null = null;
  const pitm = get('pitm');
  if (pitm) {
    const b = await read(pitm.body, 8);
    primary = b[0] === 0 ? b.readUInt16BE(4) : b.readUInt32BE(4);
  }

  // Item properties: ispe (size) and irot (rotation), and which item has which.
  const props: { type: string; data: Buffer }[] = [];
  const assoc = new Map<number, number[]>();
  const iprp = get('iprp');
  if (iprp) {
    for (const b of await boxes(read, iprp.body, iprp.end)) {
      if (b.type === 'ipco') {
        for (const p of await boxes(read, b.body, b.end, 1024)) props.push({ type: p.type, data: await read(p.body, Math.min(p.end - p.body, 16)) });
      } else if (b.type === 'ipma') {
        const d = await read(b.body, Math.min(b.end - b.body, 64 * 1024));
        const version = d[0];
        const flags = d.readUIntBE(1, 3);
        let p = 4;
        const entries = d.readUInt32BE(p);
        p += 4;
        for (let i = 0; i < entries && p < d.length; i++) {
          const item = version < 1 ? d.readUInt16BE(p) : d.readUInt32BE(p);
          p += version < 1 ? 2 : 4;
          const n = d[p++];
          const list: number[] = [];
          for (let k = 0; k < n && p < d.length; k++) {
            const v = flags & 1 ? d.readUInt16BE(p) & 0x7fff : d[p] & 0x7f;
            p += flags & 1 ? 2 : 1;
            list.push(v);
          }
          assoc.set(item, list);
        }
      }
    }
  }
  const mine = primary !== null ? (assoc.get(primary) ?? []).map((i) => props[i - 1]).filter(Boolean) : [];
  const sizes = (mine.length ? mine : props).filter((p) => p.type === 'ispe' && p.data.length >= 12)
    .map((p) => ({ w: p.data.readUInt32BE(4), h: p.data.readUInt32BE(8) }))
    .sort((a, b) => b.w * b.h - a.w * a.h);
  if (sizes[0]) {
    out.width = sizes[0].w;
    out.height = sizes[0].h;
  }
  // irot turns the picture anticlockwise in quarter turns. Expressed as an EXIF orientation so thumbnails can apply it.
  const irot = mine.find((p) => p.type === 'irot');
  if (irot) out.orientation = [1, 8, 3, 6][irot.data[0] & 3];

  // The Exif item: found by type in iinf, located by iloc.
  const iinf = get('iinf');
  const iloc = get('iloc');
  if (iinf && iloc) {
    const exifId = await exifItemId(read, iinf);
    const where = exifId === null ? null : await itemLocation(read, iloc, exifId);
    if (where) {
      const data = await read(where.offset, Math.min(where.length, 256 * 1024));
      if (data.length > 4) {
        const skip = data.readUInt32BE(0);
        const t = await parseTiff(bufferReader(data.subarray(4 + skip)));
        out.takenAt = t.takenAt;
        out.camera = cameraName(t.make, t.model);
        // HEIF rotation comes from irot; the EXIF orientation only describes it.
      }
    }
  }
  return out;
}

async function exifItemId(read: Read, iinf: Box): Promise<number | null> {
  const h = await read(iinf.body, 8);
  const version = h[0];
  const first = iinf.body + 4 + (version === 0 ? 2 : 4);
  for (const infe of await boxes(read, first, iinf.end, 4096)) {
    if (infe.type !== 'infe') continue;
    const d = await read(infe.body, 16);
    const v = d[0];
    if (v < 2) continue;
    const id = v === 2 ? d.readUInt16BE(4) : d.readUInt32BE(4);
    const typeAt = v === 2 ? 8 : 10;
    if (d.toString('latin1', typeAt, typeAt + 4) === 'Exif') return id;
  }
  return null;
}

async function itemLocation(read: Read, iloc: Box, itemId: number) {
  const d = await read(iloc.body, Math.min(iloc.end - iloc.body, 256 * 1024));
  const version = d[0];
  const offsetSize = d[4] >> 4;
  const lengthSize = d[4] & 15;
  const baseSize = d[5] >> 4;
  const indexSize = version === 1 || version === 2 ? d[5] & 15 : 0;
  let p = 6;
  const uint = (n: number) => {
    const v = n === 0 ? 0 : n === 4 ? d.readUInt32BE(p) : n === 8 ? Number(d.readBigUInt64BE(p)) : n === 2 ? d.readUInt16BE(p) : 0;
    p += n;
    return v;
  };
  const count = version < 2 ? uint(2) : uint(4);
  for (let i = 0; i < count && p < d.length; i++) {
    const id = version < 2 ? uint(2) : uint(4);
    let method = 0;
    if (version === 1 || version === 2) method = uint(2) & 15;
    uint(2); // data reference index
    const base = uint(baseSize);
    const extents = uint(2);
    let first: { offset: number; length: number } | null = null;
    for (let e = 0; e < extents; e++) {
      uint(indexSize);
      const offset = uint(offsetSize);
      const length = uint(lengthSize);
      first ??= { offset: base + offset, length };
    }
    if (id === itemId) return method === 0 ? first : null;
  }
  return null;
}

// ---- JPEG XL -----------------------------------------------------------------------------------

async function jxlContainer(read: Read, top: Box[]): Promise<Partial<PhotoMeta>> {
  let out: Partial<PhotoMeta> = {};
  const jxlc = top.find((b) => b.type === 'jxlc');
  const jxlp = top.find((b) => b.type === 'jxlp');
  if (jxlc) out = jxlCodestream((await read(jxlc.body, 66)).subarray(2));
  else if (jxlp) out = jxlCodestream((await read(jxlp.body + 4, 66)).subarray(2));
  const exif = top.find((b) => b.type === 'Exif');
  if (exif) {
    const data = await read(exif.body, Math.min(exif.end - exif.body, 256 * 1024));
    if (data.length > 4) {
      const t = await parseTiff(bufferReader(data.subarray(4 + data.readUInt32BE(0))));
      out.takenAt = t.takenAt;
      out.camera = cameraName(t.make, t.model);
    }
  }
  // The decoder applies the codestream's own orientation, so EXIF orientation is ignored here.
  return out;
}

/** The SizeHeader at the start of a JPEG XL codestream, just after its 0xFF0A signature. */
function jxlCodestream(b: Buffer): Partial<PhotoMeta> {
  let bit = 0;
  const u = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++, bit++) {
      const byte = b[bit >> 3];
      if (byte === undefined) throw new Error('short');
      v |= ((byte >> (bit & 7)) & 1) << i;
    }
    return v >>> 0;
  };
  const u32 = () => u([9, 13, 18, 30][u(2)]) + 1;
  try {
    const small = u(1);
    const height = small ? (u(5) + 1) * 8 : u32();
    const ratio = u(3);
    let width: number;
    if (ratio === 0) width = small ? (u(5) + 1) * 8 : u32();
    else {
      const [num, den] = [[1, 1], [12, 10], [4, 3], [3, 2], [16, 9], [5, 4], [2, 1]][ratio - 1];
      width = Math.floor((height * num) / den);
    }
    return { width, height };
  } catch {
    return {};
  }
}
