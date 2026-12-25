// Made-up figures for the drawing comparison: built from boxes, so every width at every height is known.
import zlib from 'node:zlib';

export type Rgba = [number, number, number, number?];
/** A box seen from the front, in metres: left, bottom, right, top. */
export type Box = [number, number, number, number];

/** 2 m tall: legs 0.4 wide up to 1 m, torso 0.6 wide up to 1.6 m, head 0.2 wide. */
export const FIGURE: Record<string, Box> = {
  Legs: [-0.2, 0, 0.2, 1],
  Torso: [-0.3, 1, 0.3, 1.6],
  Head: [-0.1, 1.6, 0.1, 2],
};

/** The boxes as an OBJ model, 0.3 m deep. */
export function boxesObj(boxes: Record<string, Box>): string {
  const out: string[] = [];
  let n = 1;
  for (const [name, [x0, y0, x1, y1]] of Object.entries(boxes)) {
    out.push(`o ${name}`);
    for (const z of [-0.15, 0.15]) for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) out.push(`v ${x} ${y} ${z}`);
    for (const f of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]]) out.push(`f ${f.map((i) => i + n).join(' ')}`);
    n += 8;
  }
  return out.join('\n') + '\n';
}

/** A picture filled with `background` (one colour, or a colour per pixel). */
export function sheet(width: number, height: number, background: Rgba | ((x: number, y: number) => Rgba)) {
  const data = new Uint8Array(width * height * 4);
  const put = (x: number, y: number, c: Rgba) => data.set([c[0], c[1], c[2], c[3] ?? 255], (y * width + x) * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, typeof background === 'function' ? background(x, y) : background);
  const rect = (x0: number, y0: number, x1: number, y1: number, c: Rgba) => {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(height, Math.round(y1)); y++) for (let x = Math.max(0, Math.round(x0)); x < Math.min(width, Math.round(x1)); x++) put(x, y, c);
  };
  return {
    width, height, data, rect,
    /** Draws boxes given in metres, `scale` pixels per metre, with x = 0 at `cx` and the ground at `ground`. */
    boxes(boxes: Box[], { cx, ground, scale, color }: { cx: number; ground: number; scale: number; color: Rgba }) {
      for (const [x0, y0, x1, y1] of boxes) rect(cx + x0 * scale, ground - y1 * scale, cx + x1 * scale, ground - y0 * scale, color);
    },
    png(): Buffer {
      const raw = Buffer.alloc(height * (width * 4 + 1));
      for (let y = 0; y < height; y++) Buffer.from(data.buffer, y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
      const chunk = (type: string, body: Buffer) => {
        const out = Buffer.alloc(body.length + 12);
        out.writeUInt32BE(body.length, 0);
        out.write(type, 4, 'latin1');
        body.copy(out, 8);
        out.writeUInt32BE(zlib.crc32(out.subarray(4, body.length + 8)), body.length + 8);
        return out;
      };
      const head = Buffer.alloc(13);
      head.writeUInt32BE(width, 0);
      head.writeUInt32BE(height, 4);
      head.set([8, 6, 0, 0, 0], 8);
      return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    },
  };
}
