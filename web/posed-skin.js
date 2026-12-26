// Where a skeleton puts the vertices of a mesh, worked out once per pose. three.js works out a vertex anew each time it
// is asked for, and multiplies the bone's matrices again for each of its four weights; framing and measuring a character
// ask for every vertex many times in the same pose.
import * as T from './vendor/three.js';

/** Mesh -> its last pose: what it was worked out from, the posed vertices, and their box and sphere. */
let poses = new WeakMap();
let holding = false;

const boneMatrix = new T.Matrix4();
const v = new T.Vector3();

/** Counts edits to an attribute (`needsUpdate`); interleaved ones count them on the buffer they share. */
const versionOf = (a) => (a.isInterleavedBufferAttribute ? a.data.version : a.version);

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The vertices of a skinned mesh in its current pose, in the mesh's own space, 3 numbers each: to the last bit what
 * `getVertexPosition` gives. They are kept until anything they come from changes, which is checked on every call, so
 * the array is only good until the next one. World matrices must be up to date. Null when the mesh has a weight on a
 * bone that isn't there, or no weights at all; three.js then says what is wrong.
 */
function posedVertices(mesh) {
  const { geometry, skeleton, bindMatrix, bindMatrixInverse } = mesh;
  const { position, skinIndex, skinWeight } = geometry.attributes;
  if (!position || !skinIndex || !skinWeight) return null;
  const bones = skeleton.bones.length;
  const influences = mesh.morphTargetInfluences ?? [];
  const morphs = geometry.morphAttributes.position ?? [];
  const attributes = [position, skinIndex, skinWeight, ...morphs];
  // One matrix per bone comes first, so that a joint's number finds its matrix.
  const key = new Float64Array(bones * 16 + 33 + influences.length + attributes.length);
  skeleton.bones.forEach((bone, i) => {
    if (bone) key.set(boneMatrix.multiplyMatrices(bone.matrixWorld, skeleton.boneInverses[i]).elements, i * 16);
  });
  key.set(bindMatrix.elements, bones * 16);
  key.set(bindMatrixInverse.elements, bones * 16 + 16);
  key[bones * 16 + 32] = geometry.morphTargetsRelative ? 1 : 0;
  key.set(influences, bones * 16 + 33);
  key.set(attributes.map(versionOf), bones * 16 + 33 + influences.length);

  const old = poses.get(mesh);
  if (old && same(old.attributes, attributes) && same(old.key, key)) return old;
  poses.delete(mesh);

  const n = position.count;
  const vertices = old?.vertices.length === n * 3 ? old.vertices : new Float64Array(n * 3);
  const box = new T.Box3();
  const sphere = new T.Sphere().makeEmpty();
  const e = bindMatrix.elements;
  const f = bindMatrixInverse.elements;
  for (let i = 0; i < n; i++) {
    if (morphs.length) T.Mesh.prototype.getVertexPosition.call(mesh, i, v);
    else v.fromBufferAttribute(position, i);
    // The same steps in the same order as SkinnedMesh.applyBoneTransform, so that nothing rounds differently.
    const bx = e[0] * v.x + e[4] * v.y + e[8] * v.z + e[12];
    const by = e[1] * v.x + e[5] * v.y + e[9] * v.z + e[13];
    const bz = e[2] * v.x + e[6] * v.y + e[10] * v.z + e[14];
    const bw = e[3] * v.x + e[7] * v.y + e[11] * v.z + e[15];
    let x = 0;
    let y = 0;
    let z = 0;
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k);
      if (w === 0) continue;
      const joint = skinIndex.getComponent(i, k);
      if (!skeleton.bones[joint]) return null;
      const m = joint * 16;
      x += (key[m] * bx + key[m + 4] * by + key[m + 8] * bz + key[m + 12] * bw) * w;
      y += (key[m + 1] * bx + key[m + 5] * by + key[m + 9] * bz + key[m + 13] * bw) * w;
      z += (key[m + 2] * bx + key[m + 6] * by + key[m + 10] * bz + key[m + 14] * bw) * w;
    }
    const d = 1 / (f[3] * x + f[7] * y + f[11] * z + f[15]);
    v.set((f[0] * x + f[4] * y + f[8] * z + f[12]) * d, (f[1] * x + f[5] * y + f[9] * z + f[13]) * d, (f[2] * x + f[6] * y + f[10] * z + f[14]) * d);
    vertices[i * 3] = v.x;
    vertices[i * 3 + 1] = v.y;
    vertices[i * 3 + 2] = v.z;
    box.expandByPoint(v);
    sphere.expandByPoint(v);
  }
  const pose = { attributes, key, vertices, box, sphere };
  poses.set(mesh, pose);
  holding = true;
  return pose;
}

/** Sets a skinned mesh's bounding box and sphere to those of its current pose. */
export function updateSkinBounds(mesh) {
  const pose = posedVertices(mesh);
  if (!pose) {
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
    return;
  }
  (mesh.boundingBox ??= new T.Box3()).copy(pose.box);
  (mesh.boundingSphere ??= new T.Sphere()).copy(pose.sphere);
}

/** A function `(i, target)` that puts vertex `i` of an object, as posed now, into `target`, in the object's own space. */
export function vertexReader(o) {
  if (o.isSkinnedMesh && o.skeleton) {
    const vertices = posedVertices(o)?.vertices;
    if (vertices) return (i, target) => target.set(vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2]);
    return (i, target) => o.getVertexPosition(i, target);
  }
  if (o.isMesh && o.morphTargetInfluences?.length) return (i, target) => o.getVertexPosition(i, target);
  const { position } = o.geometry.attributes;
  return (i, target) => target.fromBufferAttribute(position, i);
}

/** Frees the posed vertices of every mesh, 24 bytes each. Asking for them again only works them out again. */
export function forgetPoses() {
  if (!holding) return;
  poses = new WeakMap();
  holding = false;
}
