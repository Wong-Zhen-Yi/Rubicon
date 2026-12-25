// Writes a single-mesh binary glTF (.glb) from positions and triangle indices, with normals that stay sharp across
// creases. Used for meshes Rubicon computes itself (a fitted plate), where no modelling program is involved.
import fs from 'node:fs';
import path from 'node:path';

export interface GlbMeshOptions {
  name?: string;
  /** Base colour, linear RGB 0..1. */
  color?: [number, number, number];
  metallic?: number;
  roughness?: number;
  /** Edges sharper than this many degrees get a hard shading break (default 35). */
  creaseDegrees?: number;
}

/** Builds the GLB bytes. `positions` holds x, y, z per vertex; `indices` three vertex numbers per triangle. */
export function buildGlb(positions: Float32Array, indices: Uint32Array, opts: GlbMeshOptions = {}): Buffer {
  const triCount = Math.floor(indices.length / 3);
  const faceN = new Float32Array(triCount * 3);
  const faceUnit = new Float32Array(triCount * 3);
  const facesAt: number[][] = Array.from({ length: positions.length / 3 }, () => []);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    faceN.set([nx, ny, nz], t * 3);
    faceUnit.set([nx / len, ny / len, nz / len], t * 3);
    facesAt[indices[t * 3]].push(t);
    facesAt[indices[t * 3 + 1]].push(t);
    facesAt[indices[t * 3 + 2]].push(t);
  }
  const cosCrease = Math.cos(((opts.creaseDegrees ?? 35) * Math.PI) / 180);
  const outPos: number[] = [];
  const outNor: number[] = [];
  const outIdx = new Uint32Array(triCount * 3);
  const seen = new Map<string, number>();
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      let nx = 0, ny = 0, nz = 0;
      for (const f of facesAt[v]) {
        const dot = faceUnit[t * 3] * faceUnit[f * 3] + faceUnit[t * 3 + 1] * faceUnit[f * 3 + 1] + faceUnit[t * 3 + 2] * faceUnit[f * 3 + 2];
        if (dot < cosCrease) continue;
        nx += faceN[f * 3]; ny += faceN[f * 3 + 1]; nz += faceN[f * 3 + 2];
      }
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      const key = `${v}:${Math.round(nx * 1000)},${Math.round(ny * 1000)},${Math.round(nz * 1000)}`;
      let id = seen.get(key);
      if (id === undefined) {
        id = outPos.length / 3;
        seen.set(key, id);
        outPos.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
        outNor.push(nx, ny, nz);
      }
      outIdx[t * 3 + k] = id;
    }
  }
  const pos = new Float32Array(outPos);
  const nor = new Float32Array(outNor);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (pos[i + k] < min[k]) min[k] = pos[i + k];
      if (pos[i + k] > max[k]) max[k] = pos[i + k];
    }
  }
  const bin = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(nor.buffer), Buffer.from(outIdx.buffer)]);
  const name = opts.name ?? 'mesh';
  const json = {
    asset: { version: '2.0', generator: 'Rubicon' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{
      name,
      pbrMetallicRoughness: {
        baseColorFactor: [...(opts.color ?? [0.7, 0.7, 0.72]), 1],
        metallicFactor: opts.metallic ?? 0,
        roughnessFactor: opts.roughness ?? 0.6,
      },
    }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength, target: 34962 },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: nor.byteLength, target: 34962 },
      { buffer: 0, byteOffset: pos.byteLength + nor.byteLength, byteLength: outIdx.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: nor.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5125, count: outIdx.length, type: 'SCALAR' },
    ],
  };
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  if (jsonBuf.length % 4) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(4 - (jsonBuf.length % 4), 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + bin.length, 8);
  const jsonHead = Buffer.alloc(8);
  jsonHead.writeUInt32LE(jsonBuf.length, 0);
  jsonHead.writeUInt32LE(0x4e4f534a, 4);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(bin.length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHead, jsonBuf, binHead, bin]);
}

export async function writeGlb(file: string, positions: Float32Array, indices: Uint32Array, opts: GlbMeshOptions = {}): Promise<number> {
  const buf = buildGlb(positions, indices, opts);
  await fs.promises.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await fs.promises.writeFile(file, buf);
  return buf.length;
}
