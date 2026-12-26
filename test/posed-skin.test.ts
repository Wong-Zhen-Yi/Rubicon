import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * The bundled three.js, with the classes it uses but doesn't export: they are taken from a tiny rigged file whose
 * positions are stored with a gap between them, which is what makes the loader read them as interleaved.
 */
async function load() {
  const three = await import('../web/vendor/three.js' as string);
  const bin = Buffer.alloc(3 * 16 + 3 * 4 + 3 * 16);
  const json = JSON.stringify({
    asset: { version: '2.0' }, scenes: [{ nodes: [0, 1] }], nodes: [{ mesh: 0, skin: 0 }, {}], skins: [{ joints: [1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }], buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: 48, byteStride: 16 }, { buffer: 0, byteOffset: 48, byteLength: 12 }, { buffer: 0, byteOffset: 60, byteLength: 48 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] },
      { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' }, { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
    ],
  }).padEnd(1200);
  const u32 = (...n: number[]) => Buffer.from(Uint32Array.from(n).buffer);
  const glb = Buffer.concat([
    u32(0x46546c67, 2, 28 + json.length + bin.length, json.length, 0x4e4f534a), Buffer.from(json), u32(bin.length, 0x004e4942), bin,
  ]);
  const { scene } = await new three.GLTFLoader().parseAsync(Uint8Array.from(glb).buffer, '');
  let mesh: any;
  scene.traverse((o: any) => { if (o.isSkinnedMesh) mesh = o; });
  const { position } = mesh.geometry.attributes;
  assert.ok(position.isInterleavedBufferAttribute);
  const T = {
    ...three, SkinnedMesh: mesh.constructor, Skeleton: mesh.skeleton.constructor, Bone: mesh.skeleton.bones[0].constructor,
    BufferAttribute: mesh.geometry.attributes.skinIndex.constructor, InterleavedBufferAttribute: position.constructor, InterleavedBuffer: position.data.constructor,
  };
  return { T, P: await import('../web/posed-skin.js' as string) };
}

/** Numbers that look random but are the same on every run. */
function dice(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

const VERTS = 60;
const BONES = 5;

/** A chain of bones and `meshes` random skins on it, below a parent that is turned, stretched and mirrored. */
function rig(T: any, { meshes = 1, morph = null as null | 'relative' | 'absolute', interleaved = false, normalized = false, attached = true, seed = 1 } = {}) {
  const rnd = dice(seed);
  const root = new T.Group();
  root.position.set(3, -2, 1);
  root.rotation.set(0.3, 1.1, -0.4);
  root.scale.set(1.5, -0.7, 2.25);
  const bones: any[] = [];
  for (let i = 0; i < BONES; i++) {
    const bone = new T.Bone();
    bone.position.set(0.1 * i, 0.5, -0.05 * i);
    (bones[i - 1] ?? root).add(bone);
    bones.push(bone);
  }
  root.updateMatrixWorld(true);
  const skeleton = new T.Skeleton(bones);
  const skins = Array.from({ length: meshes }, () => {
    const geometry = new T.BufferGeometry();
    const xyz = Float32Array.from({ length: VERTS * 3 }, () => rnd() * 4 - 2);
    if (interleaved) {
      geometry.setAttribute('position', new T.InterleavedBufferAttribute(new T.InterleavedBuffer(xyz, 3), 3, 0));
    } else if (normalized) {
      geometry.setAttribute('position', new T.BufferAttribute(Int16Array.from(xyz, (x) => x * 16000), 3, true));
    } else geometry.setAttribute('position', new T.BufferAttribute(xyz, 3));
    geometry.setAttribute('skinIndex', new T.BufferAttribute(Uint8Array.from({ length: VERTS * 4 }, () => Math.floor(rnd() * BONES)), 4));
    // Some weights are zero, and they don't all add up to one.
    geometry.setAttribute('skinWeight', new T.BufferAttribute(Float32Array.from({ length: VERTS * 4 }, () => Math.max(0, rnd() - 0.3)), 4));
    if (morph) {
      geometry.morphAttributes.position = [0, 1].map(() => new T.BufferAttribute(Float32Array.from({ length: VERTS * 3 }, () => rnd() - 0.5), 3));
      geometry.morphTargetsRelative = morph === 'relative';
    }
    const mesh = new T.SkinnedMesh(geometry, new T.MeshBasicMaterial());
    if (morph) mesh.morphTargetInfluences = [0.35, 0];
    mesh.position.set(rnd(), rnd(), rnd());
    mesh.scale.set(1, 1.3, -0.8);
    if (!attached) mesh.bindMode = 'detached';
    root.add(mesh);
    mesh.updateMatrixWorld(true);
    mesh.bind(skeleton, mesh.matrixWorld);
    return mesh;
  });
  return { root, bones, skeleton, skins };
}

/** Compares positions, box and sphere with what three.js itself works out, to the last bit. */
function assertAsThree({ T, P }: any, root: any, mesh: any, note: string) {
  root.updateMatrixWorld(true);
  P.updateSkinBounds(mesh);
  const box = mesh.boundingBox.clone();
  const sphere = mesh.boundingSphere.clone();
  const read = P.vertexReader(mesh);
  const got = new T.Vector3();
  const want = new T.Vector3();
  for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    read(i, got);
    mesh.getVertexPosition(i, want);
    assert.ok(got.x === want.x && got.y === want.y && got.z === want.z, `${note}: vertex ${i} is ${got.toArray()}, three.js says ${want.toArray()}`);
  }
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();
  assert.ok(box.equals(mesh.boundingBox) && sphere.equals(mesh.boundingSphere), `${note}: bounds`);
}

test('posed vertices and bounds are exactly those of three.js', async () => {
  const lib = await load();
  for (const opts of [
    {}, { normalized: true }, { interleaved: true }, { attached: false }, { morph: 'relative' as const }, { morph: 'absolute' as const },
    { meshes: 3 }, { meshes: 2, morph: 'relative' as const, interleaved: true },
  ]) {
    const { root, bones, skins } = rig(lib.T, opts);
    for (let pose = 0; pose < 4; pose++) {
      bones.forEach((b: any, i: number) => b.rotation.set(pose * 0.2 * i, -pose * 0.3, pose * 0.1));
      bones[2].scale.set(1 + pose, 1, pose % 2 ? -1 : 1);
      for (const mesh of skins) assertAsThree(lib, root, mesh, `${JSON.stringify(opts)} pose ${pose}`);
    }
  }
});

test('skins with a skeleton of their own, and an unskinned mesh between them, do not mix', async () => {
  const lib = await load();
  const a = rig(lib.T, { seed: 2 });
  const b = rig(lib.T, { seed: 3 });
  const plain = new lib.T.Mesh(a.skins[0].geometry, a.skins[0].material);
  a.root.add(b.root, plain);
  a.bones[1].rotation.z = 0.7;
  assertAsThree(lib, a.root, a.skins[0], 'first');
  assertAsThree(lib, a.root, b.skins[0], 'second');
  const p = lib.P.vertexReader(plain)(4, new lib.T.Vector3());
  assert.deepEqual(p.toArray(), new lib.T.Vector3().fromBufferAttribute(plain.geometry.attributes.position, 4).toArray());
  assertAsThree(lib, a.root, a.skins[0], 'first again');
});

test('a morphed mesh without a skeleton is read as three.js reads it', async () => {
  const { T, P } = await load();
  const { geometry } = rig(T, { morph: 'relative' }).skins[0];
  const mesh = new T.Mesh(geometry, new T.MeshBasicMaterial());
  for (const influence of [0.4, 0.9]) {
    mesh.morphTargetInfluences = [influence, 0.1];
    assert.deepEqual(P.vertexReader(mesh)(7, new T.Vector3()).toArray(), mesh.getVertexPosition(7, new T.Vector3()).toArray());
  }
});

test('one pose is worked out once, however often it is asked for', async () => {
  const { T, P } = await load();
  const { root, bones, skins: [mesh] } = rig(T);
  const { position } = mesh.geometry.attributes;
  let reads = 0;
  const getX = position.getX;
  position.getX = function (i: number) {
    reads++;
    return getX.call(this, i);
  };
  const v = new T.Vector3();
  const useAll = () => {
    root.updateMatrixWorld(true);
    P.updateSkinBounds(mesh);
    const read = P.vertexReader(mesh);
    for (let i = 0; i < VERTS; i++) read(i, v);
  };
  for (let i = 0; i < 24; i++) useAll();
  assert.equal(reads, VERTS);
  bones[3].rotation.x += 1e-9;
  useAll();
  useAll();
  assert.equal(reads, VERTS * 2, 'a new pose is worked out again, once');
  P.forgetPoses();
  useAll();
  assert.equal(reads, VERTS * 3, 'forgetPoses let go of it');
});

test('nothing that moves a vertex is missed', async () => {
  const lib = await load();
  const { T } = lib;
  for (const interleaved of [false, true]) {
    const { root, bones, skeleton, skins: [mesh] } = rig(T, { morph: 'relative', interleaved });
    const g = mesh.geometry;
    const edits: Record<string, () => void> = {
      'a bone turned': () => { bones[1].rotation.y = 0.8; },
      'a bone stretched and mirrored': () => { bones[2].scale.set(-1, 2, 0.5); },
      'the whole model moved': () => { root.position.x += 5; },
      'the mesh moved': () => { mesh.position.y += 1; },
      'a morph blended in': () => { mesh.morphTargetInfluences[1] = 0.6; },
      'morphs made absolute': () => { g.morphTargetsRelative = false; },
      'morph edited in place': () => { g.morphAttributes.position[1].setX(3, 9); g.morphAttributes.position[1].needsUpdate = true; },
      'positions edited in place': () => { g.attributes.position.setXYZ(0, 7, 8, 9); g.attributes.position.needsUpdate = true; },
      'weights edited in place': () => { g.attributes.skinWeight.setX(1, 0.9); g.attributes.skinWeight.needsUpdate = true; },
      'joints edited in place': () => { g.attributes.skinIndex.setX(1, (g.attributes.skinIndex.getX(1) + 1) % BONES); g.attributes.skinIndex.needsUpdate = true; },
      'positions replaced': () => { g.setAttribute('position', new T.BufferAttribute(Float32Array.from({ length: VERTS * 3 }, (_, i) => i / 9), 3)); },
      'the bind pose changed': () => { skeleton.boneInverses[2].makeTranslation(1, 2, 3); },
      'bound elsewhere': () => { mesh.bindMatrix.makeRotationX(0.5); },
      'another skeleton': () => { mesh.skeleton = new T.Skeleton([...bones].reverse()); },
      'another geometry': () => { mesh.geometry = rig(T, { seed: 9 }).skins[0].geometry; },
      'fewer vertices': () => {
        const small = new T.BufferGeometry();
        for (const [name, a] of Object.entries<any>(mesh.geometry.attributes)) small.setAttribute(name, new T.BufferAttribute(a.array.slice(0, 10 * a.itemSize), a.itemSize));
        mesh.geometry = small;
      },
    };
    const where = () => {
      root.updateMatrixWorld(true);
      const read = lib.P.vertexReader(mesh);
      return Array.from({ length: mesh.geometry.attributes.position.count }, (_, i) => read(i, new T.Vector3()).toArray());
    };
    assertAsThree(lib, root, mesh, 'before');
    for (const [what, edit] of Object.entries(edits)) {
      const before = where();
      edit();
      assert.notDeepEqual(where(), before, `${what} should move a vertex, or this proves nothing`);
      assertAsThree(lib, root, mesh, what);
    }
  }
});

test('a weight on a bone that is not there fails as it does in three.js', async () => {
  const { T, P } = await load();
  const { root, skins: [mesh] } = rig(T);
  P.updateSkinBounds(mesh);
  mesh.geometry.attributes.skinWeight.setX(5, 1);
  mesh.geometry.attributes.skinIndex.setX(5, 200);
  mesh.geometry.attributes.skinIndex.needsUpdate = true;
  root.updateMatrixWorld(true);
  assert.throws(() => mesh.getVertexPosition(5, new T.Vector3()), TypeError);
  assert.throws(() => P.updateSkinBounds(mesh), TypeError);
  assert.throws(() => P.vertexReader(mesh)(5, new T.Vector3()), TypeError);
});
