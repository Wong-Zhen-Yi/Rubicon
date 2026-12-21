// Made-up pictures for photo tests: real images from ffmpeg's colour generator, and hand-built headers for the
// formats this machine can't encode (HEIC, camera RAW). No real photos are used.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const hasFfmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0;

/** A solid picture made by ffmpeg, in the format the file name's extension says. */
export function makeImage(file: string, width: number, height: number, color = 'red', extra: string[] = []) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}`,
    '-frames:v', '1', ...extra, file,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not make ${path.basename(file)}: ${r.stderr}`);
  return file;
}

export function jpegBytes(dir: string, width: number, height: number, color = 'red') {
  const file = makeImage(path.join(dir, `tmp-${width}x${height}-${color}.jpg`), width, height, color);
  const buf = fs.readFileSync(file);
  fs.rmSync(file);
  return buf;
}

type Entry = { tag: number; type: 2 | 3 | 4 | 7; value: number | number[] | string | Buffer };

/**
 * A TIFF structure: IFD0 plus optional EXIF and sub-IFDs. `tail` is appended after the IFDs and its offset passed
 * to `entries` so entries can point at it.
 */
export function tiff(
  le: boolean,
  build: (tailAt: number) => { ifd0: Entry[]; exif?: Entry[]; sub?: Entry[] },
  tail: Buffer = Buffer.alloc(0),
): Buffer {
  // Lay out: header(8) | ifd0 | exif | sub | data | tail. Sizes are known before offsets, so build twice.
  const layout = (tailAt: number) => {
    const { ifd0, exif = [], sub = [] } = build(tailAt);
    const ifdSize = (n: number) => (n ? 2 + n * 12 + 4 : 0);
    const ifd0At = 8;
    // IFD0 is always written, even with no fields.
    const exifAt = ifd0At + 2 + (ifd0.length + (exif.length ? 1 : 0) + (sub.length ? 1 : 0)) * 12 + 4;
    const subAt = exifAt + ifdSize(exif.length);
    const dataAt = subAt + ifdSize(sub.length);
    return { ifd0, exif, sub, ifd0At, exifAt, subAt, dataAt };
  };
  const first = layout(0);
  const dataSize = (entries: Entry[]) => entries.reduce((n, e) => n + Math.max(0, valueBytes(e).length - 4 > 0 ? valueBytes(e).length : 0), 0);
  const tailAt = first.dataAt + dataSize(first.ifd0) + dataSize(first.exif) + dataSize(first.sub);
  const L = layout(tailAt);
  const out = Buffer.alloc(tailAt + tail.length);
  out.write(le ? 'II' : 'MM', 0, 'latin1');
  w16(out, 2, 42, le);
  w32(out, 4, L.ifd0At, le);
  let data = L.dataAt;
  const writeIfd = (at: number, entries: Entry[]) => {
    entries.sort((a, b) => a.tag - b.tag);
    w16(out, at, entries.length, le);
    entries.forEach((e, i) => {
      const p = at + 2 + i * 12;
      const bytes = valueBytes(e, le);
      w16(out, p, e.tag, le);
      w16(out, p + 2, e.type, le);
      const count = e.type === 3 ? bytes.length / 2 : e.type === 4 ? bytes.length / 4 : bytes.length;
      w32(out, p + 4, count, le);
      if (bytes.length <= 4) bytes.copy(out, p + 8);
      else {
        w32(out, p + 8, data, le);
        bytes.copy(out, data);
        data += bytes.length;
      }
    });
    w32(out, at + 2 + entries.length * 12, 0, le);
  };
  const ifd0 = [...L.ifd0];
  if (L.exif.length) ifd0.push({ tag: 0x8769, type: 4, value: L.exifAt });
  if (L.sub.length) ifd0.push({ tag: 0x14a, type: 4, value: L.subAt });
  writeIfd(L.ifd0At, ifd0);
  if (L.exif.length) writeIfd(L.exifAt, [...L.exif]);
  if (L.sub.length) writeIfd(L.subAt, [...L.sub]);
  tail.copy(out, tailAt);
  return out;
}

function valueBytes(e: Entry, le = true): Buffer {
  if (Buffer.isBuffer(e.value)) return e.value;
  if (typeof e.value === 'string') return Buffer.from(e.value + '\0', 'latin1');
  const list = Array.isArray(e.value) ? e.value : [e.value];
  const size = e.type === 3 ? 2 : 4;
  const b = Buffer.alloc(list.length * size);
  list.forEach((v, i) => (size === 2 ? w16(b, i * 2, v, le) : w32(b, i * 4, v, le)));
  return b;
}

function w16(b: Buffer, o: number, v: number, le: boolean) {
  if (le) b.writeUInt16LE(v, o);
  else b.writeUInt16BE(v, o);
}

function w32(b: Buffer, o: number, v: number, le: boolean) {
  if (le) b.writeUInt32LE(v, o);
  else b.writeUInt32BE(v, o);
}

export interface ExifFields { orientation?: number; date?: string; make?: string; model?: string }

export function exifTiff(f: ExifFields, le = true) {
  return tiff(le, () => ({
    ifd0: [
      ...(f.make ? [{ tag: 0x10f, type: 2 as const, value: f.make }] : []),
      ...(f.model ? [{ tag: 0x110, type: 2 as const, value: f.model }] : []),
      ...(f.orientation ? [{ tag: 0x112, type: 3 as const, value: f.orientation }] : []),
    ],
    exif: f.date ? [{ tag: 0x9003, type: 2, value: f.date }] : [],
  }));
}

/** A JPEG with an EXIF segment put in after its start marker. */
export function withExif(jpeg: Buffer, f: ExifFields, le = true) {
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(f, le)]);
  const seg = Buffer.alloc(4);
  seg[0] = 0xff;
  seg[1] = 0xe1;
  seg.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), seg, payload, jpeg.subarray(2)]);
}

/** A DNG-style RAW: IFD0 with the camera and orientation, a small thumbnail, and a large preview in a sub-IFD. */
export function fakeRaw(preview: Buffer, thumb: Buffer, f: ExifFields) {
  const tail = Buffer.concat([thumb, preview]);
  return tiff(true, (at) => ({
    ifd0: [
      { tag: 0x100, type: 4, value: 160 },
      { tag: 0x101, type: 4, value: 120 },
      ...(f.make ? [{ tag: 0x10f, type: 2 as const, value: f.make }] : []),
      ...(f.model ? [{ tag: 0x110, type: 2 as const, value: f.model }] : []),
      { tag: 0x112, type: 3, value: f.orientation ?? 1 },
      { tag: 0x201, type: 4, value: at },
      { tag: 0x202, type: 4, value: thumb.length },
    ],
    exif: f.date ? [{ tag: 0x9003, type: 2, value: f.date }] : [],
    sub: [
      { tag: 0x103, type: 3, value: 7 },
      { tag: 0x111, type: 4, value: at + thumb.length },
      { tag: 0x117, type: 4, value: preview.length },
    ],
  }), tail);
}

/** A Fujifilm RAF: its header points at an embedded JPEG. */
export function fakeRaf(jpeg: Buffer) {
  const head = Buffer.alloc(160);
  head.write('FUJIFILMCCD-RAW 0201FF383501', 0, 'latin1');
  head.writeUInt32BE(head.length, 84);
  head.writeUInt32BE(jpeg.length, 88);
  return Buffer.concat([head, jpeg]);
}

function box(type: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(body.length + 8, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]) {
  const vf = Buffer.alloc(4);
  vf.writeUInt32BE((version << 24) | flags, 0);
  return box(type, vf, ...parts);
}

const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };

/** HEIC headers only: an image item with ispe and irot, and an Exif item. The picture data is not real. */
export function fakeHeic(width: number, height: number, quarterTurns: number, f: ExifFields) {
  const exif = Buffer.concat([u32(0), exifTiff(f, false)]);
  const build = (exifAt: number) => {
    const ftyp = box('ftyp', Buffer.from('heic', 'latin1'), u32(0), Buffer.from('mif1heic', 'latin1'));
    const hdlr = fullBox('hdlr', 0, 0, u32(0), Buffer.from('pict', 'latin1'), Buffer.alloc(12), Buffer.from('\0'));
    const pitm = fullBox('pitm', 0, 0, u16(1));
    const infe = (id: number, type: string) => fullBox('infe', 2, 0, u16(id), u16(0), Buffer.from(type, 'latin1'), Buffer.from('\0'));
    const iinf = fullBox('iinf', 0, 0, u16(2), infe(1, 'hvc1'), infe(2, 'Exif'));
    // version 0, offset/length 4 bytes, no base offset: item 2 (Exif) at exifAt.
    const iloc = fullBox('iloc', 0, 0, Buffer.from([0x44, 0x00]), u16(2),
      u16(1), u16(0), u16(1), u32(0), u32(0),
      u16(2), u16(0), u16(1), u32(exifAt), u32(exif.length));
    const ispe = fullBox('ispe', 0, 0, u32(width), u32(height));
    const irot = box('irot', Buffer.from([quarterTurns & 3]));
    const ipco = box('ipco', box('hvcC', Buffer.alloc(4)), ispe, irot);
    const ipma = fullBox('ipma', 0, 0, u32(1), u16(1), Buffer.from([3, 0x81, 0x02, 0x83]));
    const iprp = box('iprp', ipco, ipma);
    const meta = fullBox('meta', 0, 0, hdlr, pitm, iinf, iloc, iprp);
    return Buffer.concat([ftyp, meta]);
  };
  const headLength = build(0).length + 8; // + mdat header
  return Buffer.concat([build(headLength), box('mdat', exif)]);
}

/** Canon CR3 headers: CMT1/CMT2 metadata in moov, and a PRVW preview JPEG. */
export function fakeCr3(preview: Buffer, f: ExifFields) {
  const ftyp = box('ftyp', Buffer.from('crx ', 'latin1'), u32(1), Buffer.from('crx isom', 'latin1'));
  const cmt1 = box('CMT1', exifTiff({ orientation: f.orientation, make: f.make, model: f.model }));
  const cmt2 = box('CMT2', tiff(true, () => ({ ifd0: f.date ? [{ tag: 0x9003, type: 2, value: f.date }] : [] })));
  const canon = box('uuid', Buffer.from('85c0b687820f11e08111f4ce462b6a48', 'hex'), cmt1, cmt2);
  const moov = box('moov', canon);
  const prvw = box('PRVW', u32(0), u16(1), u16(1620), u16(1080), u16(1), u32(preview.length), preview);
  const previewBox = box('uuid', Buffer.from('eaf42b5e1c984b88b9fbb7dc406e4d16', 'hex'), Buffer.alloc(8), prvw);
  return Buffer.concat([ftyp, moov, previewBox, box('mdat', Buffer.alloc(16))]);
}
