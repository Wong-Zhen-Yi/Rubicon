// Drawing 3D models with three.js, which is kept in web/vendor/three.js (see scripts/three/README.md) so nothing is
// loaded from the internet. This module is imported only when a model is opened or a thumbnail is drawn.
import * as T from './vendor/three.js';

/** The background behind models, the colour of the app's tiles; thumbnails are drawn on it too. */
const BACKDROP = 0x1d2027;
/** Formats whose files are usually Z-up, as 3D printing and CAD programs save them. three.js is Y-up. */
const Z_UP = new Set(['stl', '3mf', 'amf']);

let draco = null;

function dracoLoader() {
  draco ??= new T.DRACOLoader().setDecoderPath('/vendor/draco/');
  return draco;
}

async function fetchText(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`The model could not be loaded (${res.status}).`);
  return res.text();
}

/** A neutral material for formats that carry none (STL, PLY), or carry colours on their points. */
function plainMaterial(geometry) {
  return new T.MeshStandardMaterial({
    color: geometry.hasAttribute('color') ? 0xffffff : 0xb8bcc6, vertexColors: geometry.hasAttribute('color'),
    metalness: 0.05, roughness: 0.65, side: T.DoubleSide,
  });
}

/** GLBs bigger than this are first shown from the server's copy with smaller textures. */
const LIGHT_OVER_BYTES = 8 * 1024 * 1024;

function viewUrl(model, { full, quick, compact }) {
  const light = !full && (model.format === 'blend' || (model.format === 'glb' && model.size > LIGHT_OVER_BYTES));
  if (!light) return model.view;
  const version = model.view.split('?')[1];
  return `/api/models/${model.id}/view.glb?${version}&light=1${quick ? '&quick=1' : ''}${compact ? '&compact=1' : ''}`;
}

/**
 * Loads a model (a summary from the API) as a three.js object. `onProgress(fraction)` follows the download when
 * the server says how big it is. Big GLBs come with smaller textures unless `full` is asked for; `light` in the result
 * says when they did. `quick` is for thumbnails: the server then refuses long conversions. `compact` asks the server
 * to refuse light copies that are still too big for a phone or tablet. Textures and buffers a model names are fetched from beside it by the loaders.
 */
export async function loadModel(model, { onProgress, full = false, quick = false, compact = false } = {}) {
  const url = viewUrl(model, { full, quick, compact });
  const format = model.format === 'blend' ? 'glb' : model.format;
  const progress = (e) => onProgress?.(e.lengthComputable && e.total ? e.loaded / e.total : null);
  const manager = new T.LoadingManager();
  let object;
  let animations = [];
  let light = false;
  switch (format) {
    case 'glb':
    case 'gltf': {
      const loader = new T.GLTFLoader(manager).setDRACOLoader(dracoLoader()).setMeshoptDecoder(T.MeshoptDecoder);
      const gltf = await loader.loadAsync(url, progress);
      object = gltf.scene ?? gltf.scenes?.[0];
      animations = gltf.animations ?? [];
      light = !!gltf.asset?.extras?.rubiconLight;
      break;
    }
    case 'obj': {
      const text = await fetchText(url);
      const base = url.slice(0, url.lastIndexOf('/') + 1);
      const loader = new T.OBJLoader(manager);
      const mtl = /^\s*mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
      if (mtl) {
        try {
          const materials = await new T.MTLLoader(manager).setPath(base).loadAsync(mtl);
          materials.preload();
          loader.setMaterials(materials);
        } catch {
          // Shown in plain grey without its material file.
        }
      }
      object = loader.parse(text);
      break;
    }
    case 'stl': {
      const geometry = await new T.STLLoader(manager).loadAsync(url, progress);
      geometry.computeVertexNormals();
      object = new T.Mesh(geometry, plainMaterial(geometry));
      break;
    }
    case 'ply': {
      const geometry = await new T.PLYLoader(manager).loadAsync(url, progress);
      if (geometry.index) {
        if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
        object = new T.Mesh(geometry, plainMaterial(geometry));
      } else {
        // A point cloud, as 3D scanners save them.
        object = new T.Points(geometry, new T.PointsMaterial({ size: 0, sizeAttenuation: false, vertexColors: geometry.hasAttribute('color'), color: geometry.hasAttribute('color') ? 0xffffff : 0xb8bcc6 }));
      }
      break;
    }
    case 'fbx':
      object = await new T.FBXLoader(manager).loadAsync(url, progress);
      animations = object.animations ?? [];
      break;
    case 'dae': {
      const collada = await new T.ColladaLoader(manager).loadAsync(url, progress);
      object = collada.scene;
      animations = collada.animations ?? collada.scene?.animations ?? [];
      break;
    }
    case '3mf':
      object = await new T.ThreeMFLoader(manager).loadAsync(url, progress);
      break;
    case 'amf':
      object = await new T.AMFLoader(manager).loadAsync(url, progress);
      break;
    case '3ds':
      object = await new T.TDSLoader(manager).loadAsync(url, progress);
      break;
    case 'usdz':
    case 'usd':
    case 'usda':
    case 'usdc':
      object = await new T.USDLoader(manager).loadAsync(url, progress);
      break;
    case 'wrl':
      object = await new T.VRMLLoader(manager).loadAsync(url, progress);
      break;
    case 'vox': {
      const vox = await new T.VOXLoader(manager).loadAsync(url, progress);
      object = vox?.scene ?? new T.Group().add(...(vox?.chunks ?? []).map((c) => T.buildVoxMesh(c)));
      break;
    }
    case 'lwo': {
      const lwo = await new T.LWOLoader(manager).loadAsync(url, progress);
      object = new T.Group().add(...lwo.meshes);
      animations = lwo.animations ?? [];
      break;
    }
    default:
      throw new Error('This kind of 3D file can’t be shown here.');
  }
  if (!object) throw new Error('This file holds no model that can be shown.');
  const root = new T.Group();
  if (Z_UP.has(format)) object.rotation.x = -Math.PI / 2;
  root.add(object);
  return { object: root, animations, light };
}

/** Collects all armature bones and skinned meshes in a loaded model. */
function collectRig(object) {
  const boneSet = new Set();
  let skinnedMeshes = 0;
  object.traverse((o) => {
    if (o.isBone) boneSet.add(o);
    if (o.isSkinnedMesh) {
      skinnedMeshes++;
      for (const b of o.skeleton?.bones ?? []) if (b) boneSet.add(b);
    }
  });
  const bones = [...boneSet];
  const links = [];
  const parents = new Set();
  for (const bone of bones) {
    if (bone.parent && boneSet.has(bone.parent)) {
      links.push([bone.parent, bone]);
      parents.add(bone.parent);
    }
  }
  return { bones, links, parents, boneSet, skinnedMeshes };
}

/** Updates world matrices, skeleton bone matrices, and posed SkinnedMesh bounds so poses never clip or cull. */
function updatePoseMatrices(object) {
  if (!object) return;
  object.updateMatrixWorld(true);
  object.traverse((o) => {
    if (o.isSkinnedMesh) {
      o.frustumCulled = false;
      if (o.skeleton) {
        o.skeleton.update();
        o.computeBoundingBox?.();
        o.computeBoundingSphere?.();
      }
    } else if (o.isMesh && o.morphTargetInfluences?.length) {
      o.frustumCulled = false;
      o.computeBoundingBox?.();
      o.computeBoundingSphere?.();
    }
  });
}

function isRenderable(o) {
  return !!(o && (o.isMesh || o.isPoints || o.isLine));
}

function isEffectivelyVisible(obj, stopAt = null) {
  let cur = obj;
  while (cur && cur !== stopAt) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

function normalizeNamePatterns(spec) {
  if (spec === null || spec === undefined) return [];
  const arr = Array.isArray(spec) ? spec : [spec];
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/** Collects non-empty names of `obj` and its ancestors up to (not including) `root`. */
function ancestorNames(obj, root) {
  const names = [];
  let cur = obj;
  while (cur && cur !== root) {
    if (typeof cur.name === 'string' && cur.name.trim()) names.push(cur.name.trim());
    cur = cur.parent;
  }
  return names;
}

function matchesPatterns(names, patterns) {
  if (!patterns.length) return false;
  for (const raw of names) {
    const lower = raw.toLowerCase();
    for (const pat of patterns) {
      if (lower.includes(pat)) return true;
    }
  }
  return false;
}

/** Collects unique mesh names and named parent group/object names in scene order for inspection and filter errors. */
function collectSceneNames(model) {
  const meshNameSet = new Set();
  const groupNameSet = new Set();
  const topScene = model?.children?.length === 1 ? model.children[0] : null;
  model?.traverse((o) => {
    if (!isRenderable(o)) return;
    const names = ancestorNames(o, model);
    if (names.length) meshNameSet.add(names[0]);
    let cur = o.parent;
    while (cur && cur !== model) {
      const n = typeof cur.name === 'string' ? cur.name.trim() : '';
      if (n && !(cur === topScene && (n === 'Scene' || n === 'AuxScene' || n === 'RootNode'))) {
        groupNameSet.add(n);
      }
      cur = cur.parent;
    }
  });
  for (const m of meshNameSet) groupNameSet.delete(m);
  return { meshNames: [...meshNameSet], groupNames: [...groupNameSet] };
}

function formatAvailableNames(model) {
  const { meshNames, groupNames } = collectSceneNames(model);
  const all = [...meshNames, ...groupNames];
  if (!all.length) return '(no named meshes)';
  const shown = all.slice(0, 30).join(', ');
  return all.length > 30 ? `${shown}, ... (+${all.length - 30} more)` : shown;
}

/**
 * Computes a geometry's tight bounding box over only vertices actually referenced by `geometry.index`
 * (preventing stray unreferenced vertices in cropped/exported GLBs from inflating auto-framing bounds).
 */
function referencedGeometryBounds(geometry) {
  const pos = geometry?.attributes?.position;
  if (!pos) return null;
  const idx = geometry.index;
  if (!idx || !idx.count) {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    return geometry.boundingBox;
  }
  const key = `${pos.count}:${idx.count}`;
  if (geometry.userData?._refBoundsKey === key && geometry.userData._refBounds) {
    return geometry.userData._refBounds;
  }
  const box = new T.Box3();
  const v = new T.Vector3();
  const arr = idx.array;
  for (let i = 0; i < idx.count; i++) {
    const vi = arr[i];
    if (vi < pos.count) {
      v.fromBufferAttribute(pos, vi);
      box.expandByPoint(v);
    }
  }
  geometry.userData ??= {};
  geometry.userData._refBoundsKey = key;
  geometry.userData._refBounds = box;
  return box;
}

/** Bounding box of visible renderables (optionally filtered) in their current pose. */
function visibleRenderableBounds(model, filterFn = null) {
  updatePoseMatrices(model);
  const box = new T.Box3();
  const itemBox = new T.Box3();
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    itemBox.makeEmpty();
    if ((o.isSkinnedMesh || (o.isMesh && o.morphTargetInfluences?.length)) && o.boundingBox) {
      itemBox.copy(o.boundingBox).applyMatrix4(o.matrixWorld);
    } else if (o.geometry) {
      const gb = referencedGeometryBounds(o.geometry);
      if (gb && !gb.isEmpty()) itemBox.copy(gb).applyMatrix4(o.matrixWorld);
    }
    if (!itemBox.isEmpty()) box.union(itemBox);
  });
  return box;
}

/** Bounding box of a model's visible meshes in their current pose, falling back to bone world positions for armature-only files. */
function objectBounds(object, bones = null) {
  const box = visibleRenderableBounds(object);
  if (!box.isEmpty()) return box;
  const list = bones ?? collectRig(object).bones;
  if (!list.length) return box;
  const p = new T.Vector3();
  for (const b of list) box.expandByPoint(b.getWorldPosition(p));
  if (!box.isEmpty() && box.min.equals(box.max)) box.expandByScalar(0.5);
  return box;
}

/** Computes a tight bounding box of vertices from visible renderables inside [yMin, yMax] (world Y). */
function verticalSliceBounds(model, yMin, yMax, filterFn = null) {
  updatePoseMatrices(model);
  let totalVerts = 0;
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (pos) totalVerts += pos.count;
  });
  const stride = totalVerts > 500_000 ? Math.max(1, Math.floor(totalVerts / 250_000)) : 1;
  const sliceBox = new T.Box3();
  const v = new T.Vector3();
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    const deform = (o.isSkinnedMesh && o.skeleton) || (o.isMesh && o.morphTargetInfluences?.length > 0);
    for (let i = 0; i < pos.count; i += stride) {
      if (deform && o.getVertexPosition) o.getVertexPosition(i, v);
      else v.fromBufferAttribute(pos, i);
      v.applyMatrix4(o.matrixWorld);
      if (v.y >= yMin && v.y <= yMax) sliceBox.expandByPoint(v);
    }
  });
  return sliceBox;
}

/**
 * Temporarily dims all visible renderables NOT matching `highlight` patterns so target meshes stand out clearly
 * during visual inspection. Restores original materials and disposes cloned materials on cleanup.
 */
function applyHighlightFilter(model, highlight, dimFactor = 0.28) {
  const patterns = normalizeNamePatterns(highlight);
  if (!patterns.length) return () => {};
  const scale = Math.max(0.05, Math.min(1.0, Number(dimFactor) || 0.28));
  const saved = new Map();
  const clones = [];
  let matched = 0;
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    const names = ancestorNames(o, model);
    if (matchesPatterns(names, patterns)) {
      matched++;
      return;
    }
    if (!o.material) return;
    saved.set(o, o.material);
    const dimOne = (mat) => {
      if (!mat || typeof mat.clone !== 'function') return mat;
      const c = mat.clone();
      clones.push(c);
      if (c.color) c.color.multiplyScalar(scale);
      if (c.emissive) c.emissive.multiplyScalar(scale * 0.5);
      if ('metalness' in c && typeof c.metalness === 'number') c.metalness = Math.min(c.metalness, 0.2);
      if ('roughness' in c && typeof c.roughness === 'number') c.roughness = Math.max(c.roughness, 0.75);
      c.needsUpdate = true;
      return c;
    };
    o.material = Array.isArray(o.material) ? o.material.map(dimOne) : dimOne(o.material);
  });
  const restore = () => {
    for (const [o, mat] of saved) o.material = mat;
    for (const c of clones) c.dispose?.();
  };
  if (matched === 0) {
    restore();
    throw new Error(`No visible meshes matched "highlight" filter ${JSON.stringify(highlight)}. Available: ${formatAvailableNames(model)}`);
  }
  return restore;
}

/** Applies `only` and `hide` visibility filters to renderables in `model`, returning a restore callback. */
function applyMeshVisibilityFilter(model, only, hide) {
  const onlyPatterns = normalizeNamePatterns(only);
  const hidePatterns = normalizeNamePatterns(hide);
  if (!onlyPatterns.length && !hidePatterns.length) return () => {};
  const saved = new Map();
  let matchedOnly = 0;
  let visibleCount = 0;
  model.traverse((o) => {
    if (!isRenderable(o)) return;
    saved.set(o, o.visible);
    if (!o.visible) return;
    const names = ancestorNames(o, model);
    let vis = true;
    if (onlyPatterns.length) {
      vis = matchesPatterns(names, onlyPatterns);
      if (vis) matchedOnly++;
    }
    if (vis && hidePatterns.length && matchesPatterns(names, hidePatterns)) {
      vis = false;
    }
    o.visible = vis;
    if (vis) visibleCount++;
  });
  const restore = () => {
    for (const [o, vis] of saved) o.visible = vis;
  };
  if (onlyPatterns.length && matchedOnly === 0) {
    restore();
    throw new Error(`No meshes matched "only" filter ${JSON.stringify(only)}. Available: ${formatAvailableNames(model)}`);
  }
  if (visibleCount === 0) {
    restore();
    throw new Error(`No visible meshes remain after applying filters (only=${JSON.stringify(only)}, hide=${JSON.stringify(hide)}).`);
  }
  return restore;
}

/** A unit octahedral bone prism from (0, 0, 0) to (0, 1, 0), widest at y = 0.16 with diameter 1. */
function createOctaBoneGeometry() {
  const w = 0.5;
  const y = 0.16;
  const verts = new Float32Array([
    0, 0, 0,
    w, y, 0,
    0, y, w,
    -w, y, 0,
    0, y, -w,
    0, 1, 0,
  ]);
  const indices = [
    0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 1,
    5, 2, 1, 5, 3, 2, 5, 4, 3, 5, 1, 4,
  ];
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.Float32BufferAttribute(verts, 3));
  geo.setIndex(indices);
  return geo;
}

/**
 * X-ray armature and rigging overlay: octahedral bone prisms (translucent fill + crisp edges) between parent and
 * child bones, plus colour-coded joint markers at every bone (root, interior, leaf) so rigs remain readable through
 * solid meshes and stay lightweight on mobile.
 */
function createRigOverlay(object, rig, span) {
  const { bones, links, parents, boneSet } = rig;
  const group = new T.Group();
  group.visible = false;

  const sphereGeo = new T.SphereGeometry(1, 10, 8);
  const jointMat = new T.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const joints = new T.InstancedMesh(sphereGeo, jointMat, bones.length);
  joints.frustumCulled = false;
  joints.renderOrder = 1000;

  const rootColor = new T.Color(0xff9f43);
  const jointColor = new T.Color(0xf2b544);
  const leafColor = new T.Color(0x7ce8ff);
  const jointScales = new Float32Array(bones.length);
  for (let i = 0; i < bones.length; i++) {
    const b = bones[i];
    const isRoot = !b.parent || !boneSet.has(b.parent);
    const isParent = parents.has(b);
    if (isRoot) {
      joints.setColorAt(i, rootColor);
      jointScales[i] = 1.35;
    } else if (isParent) {
      joints.setColorAt(i, jointColor);
      jointScales[i] = 1.0;
    } else {
      joints.setColorAt(i, leafColor);
      jointScales[i] = 0.85;
    }
  }
  if (joints.instanceColor) joints.instanceColor.needsUpdate = true;
  group.add(joints);

  let octaGeo = null;
  let fillMat = null;
  let wireMat = null;
  let boneFill = null;
  let boneWire = null;
  if (links.length) {
    octaGeo = createOctaBoneGeometry();
    fillMat = new T.MeshBasicMaterial({
      color: 0x38d9ff, transparent: true, opacity: 0.28, depthTest: false, depthWrite: false, side: T.DoubleSide, toneMapped: false,
    });
    wireMat = new T.MeshBasicMaterial({
      color: 0x7ce8ff, wireframe: true, transparent: true, opacity: 0.92, depthTest: false, depthWrite: false, toneMapped: false,
    });
    boneFill = new T.InstancedMesh(octaGeo, fillMat, links.length);
    boneWire = new T.InstancedMesh(octaGeo, wireMat, links.length);
    boneFill.frustumCulled = boneWire.frustumCulled = false;
    boneFill.renderOrder = 998;
    boneWire.renderOrder = 999;
    group.add(boneFill, boneWire);
  }

  const refSpan = Math.max(span || 1, 1e-4);
  const posA = new T.Vector3();
  const posB = new T.Vector3();
  const dir = new T.Vector3();
  const up = new T.Vector3(0, 1, 0);
  const quat = new T.Quaternion();
  const scale = new T.Vector3();
  const mat = new T.Matrix4();
  const zeroMat = new T.Matrix4().makeScale(0, 0, 0);
  let jointRadius = null;

  const computeJointRadius = () => {
    if (!links.length) return refSpan * 0.024;
    const lengths = [];
    for (const [parent, child] of links) {
      const len = parent.getWorldPosition(posA).distanceTo(child.getWorldPosition(posB));
      if (len > 1e-6) lengths.push(len);
    }
    if (!lengths.length) return refSpan * 0.024;
    lengths.sort((a, b) => a - b);
    const median = lengths[Math.floor(lengths.length / 2)];
    return Math.min(refSpan * 0.018, Math.max(refSpan * 0.008, median * 0.14));
  };

  const update = () => {
    object.updateMatrixWorld(true);
    if (jointRadius === null) jointRadius = computeJointRadius();
    for (let i = 0; i < bones.length; i++) {
      bones[i].getWorldPosition(posA);
      const r = jointRadius * jointScales[i];
      mat.makeScale(r, r, r);
      mat.setPosition(posA);
      joints.setMatrixAt(i, mat);
    }
    joints.instanceMatrix.needsUpdate = true;
    if (boneFill && boneWire) {
      const maxWidth = refSpan * 0.048;
      for (let i = 0; i < links.length; i++) {
        links[i][0].getWorldPosition(posA);
        links[i][1].getWorldPosition(posB);
        dir.subVectors(posB, posA);
        const len = dir.length();
        if (len < 1e-6) {
          boneFill.setMatrixAt(i, zeroMat);
          boneWire.setMatrixAt(i, zeroMat);
          continue;
        }
        dir.divideScalar(len);
        quat.setFromUnitVectors(up, dir);
        const width = Math.min(len * 0.18, maxWidth);
        scale.set(width, len, width);
        mat.compose(posA, quat, scale);
        boneFill.setMatrixAt(i, mat);
        boneWire.setMatrixAt(i, mat);
      }
      boneFill.instanceMatrix.needsUpdate = true;
      boneWire.instanceMatrix.needsUpdate = true;
    }
  };

  return {
    group,
    boneCount: bones.length,
    update,
    dispose() {
      sphereGeo.dispose();
      jointMat.dispose();
      joints.dispose();
      octaGeo?.dispose();
      fillMat?.dispose();
      wireMat?.dispose();
      boneFill?.dispose();
      boneWire?.dispose();
    },
  };
}

/** Triangles, points, meshes, materials and bones in an object, for the details panel. */
export function modelStats(object) {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  const materials = new Set();
  object.traverse((o) => {
    const g = o.geometry;
    if (!g?.attributes?.position) return;
    const count = g.attributes.position.count;
    vertices += count;
    if (o.isMesh) {
      meshes++;
      triangles += (g.index ? g.index.count : count) / 3;
    }
    for (const m of [o.material].flat()) if (m) materials.add(m);
  });
  const rig = collectRig(object);
  const box = objectBounds(object, rig.bones);
  const size = box.isEmpty() ? null : box.getSize(new T.Vector3());
  return {
    triangles: Math.round(triangles), vertices, meshes, materials: materials.size,
    bones: rig.bones.length, skinnedMeshes: rig.skinnedMeshes,
    size: size && [size.x, size.y, size.z],
  };
}

function dispose(object) {
  object?.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [o.material].flat()) {
      if (!m) continue;
      for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
      m.dispose();
    }
  });
}

function canvasJpegBlob(canvas, quality = 0.85) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not encode thumbnail.'));
    }, 'image/jpeg', quality);
  });
}

/**
 * A canvas with lights, a floor grid and orbit controls. The model stands on the grid, centred, with the camera
 * fitted to it. It draws only when something changes, so a still model costs nothing.
 */
export function createStage(canvas, { interactive = true, keepPixels = false } = {}) {
  const renderer = new T.WebGLRenderer({
    canvas, antialias: true, alpha: true, preserveDrawingBuffer: keepPixels,
    powerPreference: interactive ? 'high-performance' : 'default',
  });
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.NeutralToneMapping;
  const scene = new T.Scene();
  scene.background = new T.Color(BACKDROP);
  const pmrem = new T.PMREMGenerator(renderer);
  const room = new T.RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.04).texture;
  room.dispose?.();
  scene.add(new T.HemisphereLight(0xffffff, 0x404050, 0.6));
  const sun = new T.DirectionalLight(0xffffff, 1.4);
  sun.position.set(1, 2, 1.5);
  scene.add(sun);
  // Soft fill from the opposite side so the back of a model stays readable as a turntable orbits behind it.
  const fill = new T.DirectionalLight(0xdce6ff, 0.55);
  fill.position.set(-1.2, 0.8, -1.5);
  scene.add(fill);
  const camera = new T.PerspectiveCamera(40, 1, 0.01, 1000);
  const controls = interactive ? new T.OrbitControls(camera, canvas) : null;
  if (controls) {
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = true;
  }
  const clock = new T.Clock();
  let model = null;
  let grid = null;
  let rigOverlay = null;
  let hasMeshes = false;
  let mixer = null;
  let clips = [];
  let clip = 0;
  let clipDuration = 0;
  let playing = false;
  let wire = false;
  let showRig = false;
  let capturing = false;
  let frame = 0;
  let home = null;

  const draw = () => {
    frame = 0;
    const moving = controls ? controls.update() : false;
    const dt = clock.getDelta();
    if (mixer && playing) {
      mixer.update(dt);
      if (showRig && rigOverlay) rigOverlay.update();
    }
    renderer.render(scene, camera);
    if (moving || (mixer && playing)) request();
  };
  const request = () => {
    if (!frame) frame = requestAnimationFrame(draw);
  };
  controls?.addEventListener('change', request);

  const computeOrbit = (aspect, { tight = false, box: precomputedBox = null, filterFn = null, yClip = null } = {}) => {
    if (!model) return null;
    const box = precomputedBox ?? (filterFn ? visibleRenderableBounds(model, filterFn) : objectBounds(model));
    if (box.isEmpty()) return null;
    const center = box.getCenter(new T.Vector3());
    let r = 0;
    if (tight && (!precomputedBox || filterFn || yClip)) {
      updatePoseMatrices(model);
      const v = new T.Vector3();
      let exact = true;
      let total = 0;
      let hit = 0;
      model.traverse((o) => {
        if (!exact || !isRenderable(o) || !isEffectivelyVisible(o, model)) return;
        if (filterFn && !filterFn(o)) return;
        const pos = o.geometry?.attributes?.position;
        if (!pos) return;
        if (total + pos.count > 200_000) {
          exact = false;
          return;
        }
        total += pos.count;
        const deform = (o.isSkinnedMesh && o.skeleton) || (o.isMesh && o.morphTargetInfluences?.length > 0);
        for (let i = 0; i < pos.count; i++) {
          if (deform && o.getVertexPosition) o.getVertexPosition(i, v);
          else v.fromBufferAttribute(pos, i);
          v.applyMatrix4(o.matrixWorld);
          if (yClip && (v.y < yClip[0] || v.y > yClip[1])) continue;
          hit++;
          const d = v.distanceToSquared(center);
          if (d > r) r = d;
        }
      });
      r = exact && hit > 0 ? Math.sqrt(r) : 0;
    }
    if (!r) r = box.getBoundingSphere(new T.Sphere()).radius;
    r = Math.max(r, 1e-6);
    const fov = (camera.fov * Math.PI) / 180;
    const fitHeight = r / Math.sin(fov / 2);
    const fitWidth = fitHeight / Math.min(1, aspect || 1);
    const distance = Math.max(fitHeight, fitWidth) * (tight ? 1.04 : 1.08);
    const dir = new T.Vector3(0.9, 0.55, 1.2).normalize();
    return { center, radius: r, distance, dir };
  };

  /** Resolves an animation clip specifier (numeric index or name) to a valid clip index, or -1 if not found. */
  const resolveClipIndex = (spec) => {
    if (!clips.length || spec === null || spec === undefined || spec === '') return -1;
    if (typeof spec === 'number' && Number.isInteger(spec)) {
      return spec >= 0 && spec < clips.length ? spec : -1;
    }
    const raw = String(spec).trim();
    if (/^\d+$/.test(raw)) {
      const idx = Number(raw);
      if (idx >= 0 && idx < clips.length) return idx;
    }
    const lower = raw.toLowerCase();
    const exact = clips.findIndex((c, i) => (c.name || `Animation ${i + 1}`).toLowerCase() === lower);
    if (exact >= 0) return exact;
    return clips.findIndex((c, i) => (c.name || `Animation ${i + 1}`).toLowerCase().includes(lower));
  };

  const activateClip = (index, time = 0) => {
    if (!mixer || !clips[index]) return;
    mixer.stopAllAction();
    clip = index;
    clipDuration = clips[index].duration || 0;
    mixer.clipAction(clips[index]).reset().play();
    if (time > 0 && clipDuration > 0) mixer.setTime(time);
    else mixer.update(0);
    updatePoseMatrices(model);
  };

  /** Puts the camera where it sees the whole model, from the front and a little above. */
  const fit = () => {
    const orbit = computeOrbit(camera.aspect);
    if (!orbit) return null;
    camera.position.copy(orbit.center).addScaledVector(orbit.dir, orbit.distance);
    camera.near = orbit.distance / 200;
    camera.far = orbit.distance * 50;
    camera.updateProjectionMatrix();
    camera.lookAt(orbit.center);
    if (controls) {
      controls.target.copy(orbit.center);
      controls.minDistance = orbit.radius / 50;
      controls.maxDistance = orbit.distance * 10;
      controls.update();
    }
    home = { position: camera.position.clone(), target: orbit.center.clone() };
    request();
    return orbit;
  };

  const applyWireframe = (on) => {
    model?.traverse((o) => {
      if (!o.isMesh) return;
      for (const m of [o.material].flat()) if (m && 'wireframe' in m) m.wireframe = on;
    });
  };

  return {
    renderer, scene, camera, controls,
    /** Shows `object`, replacing the model shown before, standing on a grid sized to its active pose. */
    show(object, animations = []) {
      this.clear();
      model = object;
      hasMeshes = false;
      object.traverse((o) => {
        if (o.isMesh || o.isPoints || o.isLine) hasMeshes = true;
        if (o.isSkinnedMesh) o.frustumCulled = false;
      });
      scene.add(object);
      if (animations.length) {
        mixer = new T.AnimationMixer(object);
        clips = animations;
        clip = 0;
        mixer.clipAction(clips[0]).reset().play();
        clipDuration = clips[0].duration || 0;
        // Apply frame 0 of the initial pose/clip BEFORE measuring bounds, grounding, and fitting the camera.
        mixer.update(0);
        playing = clipDuration > 0;
        clock.getDelta();
      }
      const rig = collectRig(object);
      const box = objectBounds(object, rig.bones);
      let rigSpan = 1;
      if (!box.isEmpty()) {
        const center = box.getCenter(new T.Vector3());
        // Centred, standing on the floor in its active pose.
        object.position.sub(new T.Vector3(center.x, box.min.y, center.z));
        updatePoseMatrices(object);
        const size = box.getSize(new T.Vector3());
        rigSpan = Math.max(size.x, size.y, size.z, 1e-4);
        const span = Math.max(size.x, size.z, size.y * 0.5) * 2;
        const step = 10 ** Math.floor(Math.log10(span / 2 || 1));
        const cells = Math.max(2, Math.min(40, Math.round(span / step)));
        grid = new T.GridHelper(cells * step, cells, 0x5a606e, 0x353943);
        grid.material.transparent = true;
        grid.material.opacity = 0.7;
        scene.add(grid);
      }
      if (rig.bones.length) {
        rigOverlay = createRigOverlay(object, rig, rigSpan);
        scene.add(rigOverlay.group);
      }
      if (wire) this.setWireframe(true);
      if (showRig && rigOverlay) {
        rigOverlay.update();
        rigOverlay.group.visible = true;
      }
      fit();
    },
    clear() {
      if (model) {
        scene.remove(model);
        dispose(model);
      }
      if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        grid.material.dispose();
      }
      if (rigOverlay) {
        scene.remove(rigOverlay.group);
        rigOverlay.dispose();
      }
      model = grid = rigOverlay = mixer = null;
      hasMeshes = false;
      clips = [];
      clip = 0;
      clipDuration = 0;
      playing = false;
    },
    resize(width, height) {
      if (!width || !height) return;
      renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      request();
    },
    resetView() {
      if (!home) return fit();
      camera.position.copy(home.position);
      controls?.target.copy(home.target);
      controls?.update();
      request();
    },
    setWireframe(on) {
      wire = on;
      applyWireframe(on);
      request();
    },
    get hasRig() {
      return !!rigOverlay;
    },
    get boneCount() {
      return rigOverlay?.boneCount ?? 0;
    },
    get rig() {
      return showRig && !!rigOverlay;
    },
    setRig(on) {
      showRig = !!on;
      if (rigOverlay && !capturing) {
        if (showRig) rigOverlay.update();
        rigOverlay.group.visible = showRig;
      }
      request();
    },
    setGrid(on) {
      if (grid) grid.visible = on;
      request();
    },
    get hasAnimation() {
      return !!mixer && clipDuration > 0;
    },
    /** The names of the model's animations/poses, in file order. */
    get clipNames() {
      return clips.map((c, i) => c.name || `Animation ${i + 1}`);
    },
    get clip() {
      return clip;
    },
    /** Plays another of the model's animations/poses, from its start. */
    setClip(index) {
      if (!mixer || !clips[index]) return;
      activateClip(index, 0);
      if (showRig && rigOverlay) rigOverlay.update();
      this.setPlaying(clipDuration > 0);
    },
    /** Where the camera is, to come back to with `lookFrom` after the same model is loaded again. */
    viewpoint() {
      return { position: camera.position.clone(), target: controls?.target.clone() };
    },
    lookFrom({ position, target }) {
      camera.position.copy(position);
      if (target) controls?.target.copy(target);
      controls?.update();
      request();
    },
    get playing() {
      return playing;
    },
    setPlaying(on) {
      playing = on && !!mixer && clipDuration > 0;
      clock.getDelta();
      request();
    },
    render() {
      draw();
    },
    /**
     * A square JPEG of the model as first shown, for its thumbnail. Drawn at `side` pixels from the starting view,
     * then the stage goes back to how it was.
     */
    async snapshot(side = 512) {
      const size = renderer.getSize(new T.Vector2());
      const ratio = renderer.getPixelRatio();
      const saved = {
        position: camera.position.clone(), target: controls?.target.clone(),
        aspect: camera.aspect, near: camera.near, far: camera.far, grid: grid?.visible, wire,
      };
      let blob;
      capturing = true;
      try {
        renderer.setPixelRatio(1);
        renderer.setSize(side, side, false);
        camera.aspect = 1;
        if (grid) grid.visible = false;
        if (rigOverlay) {
          if (hasMeshes) rigOverlay.group.visible = false;
          else { rigOverlay.update(); rigOverlay.group.visible = true; }
        }
        if (saved.wire) applyWireframe(false);
        const orbit = computeOrbit(1, { tight: true });
        if (!orbit) return null;
        camera.position.copy(orbit.center).addScaledVector(orbit.dir, orbit.distance);
        camera.near = orbit.distance / 200;
        camera.far = orbit.distance * 50;
        camera.lookAt(orbit.center);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        // Snapshot straight after drawing, before restoring the stage.
        blob = await canvasJpegBlob(renderer.domElement, 0.85);
      } finally {
        capturing = false;
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || side, size.y || side, false);
        camera.aspect = saved.aspect;
        camera.near = saved.near;
        camera.far = saved.far;
        camera.position.copy(saved.position);
        if (controls && saved.target) controls.target.copy(saved.target);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (rigOverlay) {
          rigOverlay.group.visible = showRig;
          if (showRig) rigOverlay.update();
        }
        applyWireframe(wire);
        camera.updateProjectionMatrix();
        controls?.update();
        if (interactive) renderer.render(scene, camera);
        else request();
      }
      return blob;
    },
    /**
     * A 360-degree turntable of the model as concatenated JPEG frames (`video/x-motion-jpeg`), so the server can
     * encode a looping GIF poster. Frame 0 matches the starting view; the floor grid, wireframe and rig overlay are
     * hidden for a clean, shimmer-free poster, and the stage is restored afterwards.
     */
    async turntable({ side = 320, frames = 30, yieldMs = 0, shouldStop = null, animation = null, only = null, hide = null } = {}) {
      const size = renderer.getSize(new T.Vector2());
      const ratio = renderer.getPixelRatio();
      const saved = {
        position: camera.position.clone(), target: controls?.target.clone(),
        aspect: camera.aspect, near: camera.near, far: camera.far, grid: grid?.visible, wire,
        clip, mixerTime: mixer?.time ?? 0,
      };
      const parts = [];
      let aborted = false;
      capturing = true;
      const restoreVis = applyMeshVisibilityFilter(model, only, hide);
      try {
        renderer.setPixelRatio(1);
        renderer.setSize(side, side, false);
        camera.aspect = 1;
        if (grid) grid.visible = false;
        if (mixer && animation !== null && animation !== undefined) {
          const targetIdx = resolveClipIndex(animation);
          if (targetIdx >= 0) activateClip(targetIdx, 0);
        } else if (mixer) {
          mixer.update(0);
          updatePoseMatrices(model);
        }
        if (rigOverlay) {
          if (hasMeshes) rigOverlay.group.visible = false;
          else { rigOverlay.update(); rigOverlay.group.visible = true; }
        }
        if (saved.wire) applyWireframe(false);
        // For animated clips, union bounds across a few key timestamps so moving poses never swing out of frame.
        let orbitBox = null;
        if (mixer && clipDuration > 0) {
          orbitBox = new T.Box3();
          for (const frac of [0, 0.25, 0.5, 0.75]) {
            mixer.setTime(frac * clipDuration);
            orbitBox.union(objectBounds(model));
          }
          mixer.setTime(0);
          updatePoseMatrices(model);
        }
        const orbit = computeOrbit(1, { tight: !orbitBox, box: orbitBox });
        if (!orbit) return null;
        camera.near = orbit.distance / 200;
        camera.far = orbit.distance * 50;
        camera.updateProjectionMatrix();
        const count = frames;
        const orbitDir = new T.Vector3();
        let slice = performance.now();
        for (let i = 0; i < count; i++) {
          if (shouldStop?.()) {
            aborted = true;
            break;
          }
          if (orbit) {
            const angle = (i / count) * Math.PI * 2;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            orbitDir.set(orbit.dir.x * cos + orbit.dir.z * sin, orbit.dir.y, -orbit.dir.x * sin + orbit.dir.z * cos);
            camera.position.copy(orbit.center).addScaledVector(orbitDir, orbit.distance);
            camera.lookAt(orbit.center);
          }
          if (mixer && clipDuration > 0) {
            mixer.setTime((i / count) * clipDuration);
            if (!hasMeshes && rigOverlay) rigOverlay.update();
          }
          renderer.render(scene, camera);
          const frameBlob = await canvasJpegBlob(renderer.domElement, 0.85);
          parts.push(new Uint8Array(await frameBlob.arrayBuffer()));
          if (yieldMs > 0 && i + 1 < count && performance.now() - slice >= yieldMs) {
            await new Promise((r) => setTimeout(r, 0));
            slice = performance.now();
          }
        }
      } finally {
        restoreVis();
        capturing = false;
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || side, size.y || side, false);
        camera.aspect = saved.aspect;
        camera.near = saved.near;
        camera.far = saved.far;
        camera.position.copy(saved.position);
        if (controls && saved.target) controls.target.copy(saved.target);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (rigOverlay) {
          rigOverlay.group.visible = showRig;
          if (showRig) rigOverlay.update();
        }
        applyWireframe(wire);
        if (mixer) {
          if (saved.clip !== clip) activateClip(saved.clip, saved.mixerTime);
          else {
            mixer.setTime(saved.mixerTime);
            updatePoseMatrices(model);
          }
          if (rigOverlay && showRig) rigOverlay.update();
        }
        camera.updateProjectionMatrix();
        controls?.update();
        if (interactive) renderer.render(scene, camera);
        else request();
      }
      if (aborted) return null;
      return new Blob(parts, { type: 'video/x-motion-jpeg' });
    },
    /**
     * Captures a single studio-lit shot of the loaded model from a named preset or custom (azimuth, elevation)
     * angle in degrees, at arbitrary width x height, as a PNG or JPEG data URL.
     * Supports mesh filtering (`only`, `hide`) and close-up framing (`focus`, `yRange`, `target`, `zoom`).
     */
    async captureShot({
      width = 1024,
      height = width,
      azimuth = 38,
      elevation = 24,
      format = 'png',
      quality = 0.92,
      wireframe = false,
      rig = false,
      grid: showGrid = false,
      background = null,
      animation = null,
      animationTime = null,
      only = null,
      hide = null,
      focus = null,
      yRange = null,
      target = null,
      zoom = null,
      exposure = null,
      highlight = null,
      highlightDim = 0.28,
    } = {}) {
      const size = renderer.getSize(new T.Vector2());
      const ratio = renderer.getPixelRatio();
      const saved = {
        position: camera.position.clone(),
        target: controls?.target.clone(),
        aspect: camera.aspect,
        near: camera.near,
        far: camera.far,
        grid: grid?.visible,
        wire,
        rig: rigOverlay?.group.visible,
        bg: scene.background,
        exposure: renderer.toneMappingExposure,
        clip,
        mixerTime: mixer?.time ?? 0,
      };
      const restoreVis = applyMeshVisibilityFilter(model, only, hide);
      let restoreHighlight = () => {};
      try {
        restoreHighlight = applyHighlightFilter(model, highlight, highlightDim);
        if (exposure !== null && exposure !== undefined) {
          const ex = Number(exposure);
          if (!Number.isFinite(ex) || ex <= 0) throw new Error(`Invalid exposure "${exposure}". Expected a positive number.`);
          renderer.toneMappingExposure = Math.max(0.1, Math.min(4.0, ex));
        }
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        const aspect = width / height;
        camera.aspect = aspect;
        if (grid) grid.visible = !!showGrid;
        applyWireframe(!!wireframe);
        if (background === 'transparent' && format === 'png') {
          scene.background = null;
          renderer.setClearColor(0x000000, 0);
        } else if (typeof background === 'string' && background.trim()) {
          scene.background = new T.Color(background.trim());
        } else {
          scene.background = new T.Color(BACKDROP);
        }
        if (mixer) {
          if (animation !== null && animation !== undefined) {
            const targetIdx = resolveClipIndex(animation);
            if (targetIdx >= 0) activateClip(targetIdx, animationTime ?? 0);
          } else if (animationTime != null && Number.isFinite(animationTime)) {
            mixer.setTime(animationTime);
            updatePoseMatrices(model);
          } else {
            mixer.update(0);
            updatePoseMatrices(model);
          }
        }
        if (rigOverlay) {
          const wantRig = !!rig || !hasMeshes;
          if (wantRig) rigOverlay.update();
          rigOverlay.group.visible = wantRig;
        }

        const fullBox = objectBounds(model);
        if (fullBox.isEmpty()) return null;
        const fullSize = fullBox.getSize(new T.Vector3());
        const fullSpan = Math.max(fullSize.x, fullSize.y, fullSize.z, 1e-4);

        const focusPatterns = normalizeNamePatterns(focus);
        let focusFilter = null;
        let framingBox = fullBox;
        if (focusPatterns.length) {
          focusFilter = (o) => matchesPatterns(ancestorNames(o, model), focusPatterns);
          const fBox = visibleRenderableBounds(model, focusFilter);
          if (fBox.isEmpty()) {
            // Fall back to matching non-mesh nodes (such as bones or empty locators).
            const nodeBox = new T.Box3();
            const wp = new T.Vector3();
            model.traverse((o) => {
              if (isRenderable(o)) return;
              const name = typeof o.name === 'string' ? o.name.trim() : '';
              if (name && matchesPatterns([name], focusPatterns)) {
                nodeBox.expandByPoint(o.getWorldPosition(wp));
              }
            });
            if (nodeBox.isEmpty()) {
              throw new Error(`No visible mesh or node matched "focus" ${JSON.stringify(focus)}. Available: ${formatAvailableNames(model)}`);
            }
            if (nodeBox.min.equals(nodeBox.max)) nodeBox.expandByScalar(fullSpan * 0.12);
            focusFilter = null;
            framingBox = nodeBox;
          } else {
            framingBox = fBox;
          }
        }

        let yClip = null;
        if (yRange !== null && yRange !== undefined) {
          if (!Array.isArray(yRange) || yRange.length !== 2) {
            throw new Error('yRange must be a 2-element array [minFrac, maxFrac] between 0 and 1.');
          }
          const minF = Number(yRange[0]);
          const maxF = Number(yRange[1]);
          if (!Number.isFinite(minF) || !Number.isFinite(maxF) || minF < 0 || maxF > 1 || minF >= maxF) {
            throw new Error(`Invalid yRange [${yRange[0]}, ${yRange[1]}]. Expected 0 <= min < max <= 1.`);
          }
          const refH = framingBox.max.y - framingBox.min.y;
          const y0 = framingBox.min.y + minF * refH;
          const y1 = framingBox.min.y + maxF * refH;
          yClip = [y0, y1];
          const sBox = verticalSliceBounds(model, y0, y1, focusFilter);
          if (sBox.isEmpty()) {
            framingBox = framingBox.clone();
            framingBox.min.y = y0;
            framingBox.max.y = y1;
          } else {
            if (sBox.max.y - sBox.min.y < (y1 - y0) * 0.25) {
              sBox.min.y = Math.min(sBox.min.y, y0);
              sBox.max.y = Math.max(sBox.max.y, y1);
            }
            framingBox = sBox;
          }
        }

        const orbit = computeOrbit(aspect, {
          tight: true,
          box: framingBox,
          filterFn: focusFilter,
          yClip,
        });
        if (!orbit) return null;

        let orbitCenter = orbit.center;
        if (target !== null && target !== undefined) {
          if (!Array.isArray(target) || target.length !== 3 || !target.every((n) => typeof n === 'number' && Number.isFinite(n))) {
            throw new Error('target must be a 3-element numeric array [x, y, z].');
          }
          orbitCenter = new T.Vector3(target[0], target[1], target[2]);
        }

        let distance = orbit.distance;
        if (zoom !== null && zoom !== undefined) {
          const z = Number(zoom);
          if (!Number.isFinite(z) || z <= 0) throw new Error(`Invalid zoom "${zoom}". Expected a positive number.`);
          distance = orbit.distance / Math.max(0.05, Math.min(50, z));
        }

        const az = (azimuth * Math.PI) / 180;
        const el = (Math.max(-89, Math.min(89, elevation)) * Math.PI) / 180;
        const cosEl = Math.cos(el);
        const dir = new T.Vector3(Math.sin(az) * cosEl, Math.sin(el), Math.cos(az) * cosEl).normalize();
        camera.position.copy(orbitCenter).addScaledVector(dir, distance);
        camera.near = Math.max(Math.min(distance / 200, fullSpan / 500), 1e-4);
        camera.far = Math.max(distance * 50, fullSpan * 20);
        camera.lookAt(orbitCenter);
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        return format === 'jpeg'
          ? renderer.domElement.toDataURL(mime, quality)
          : renderer.domElement.toDataURL(mime);
      } finally {
        restoreHighlight();
        restoreVis();
        renderer.toneMappingExposure = saved.exposure;
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || width, size.y || height, false);
        scene.background = saved.bg;
        camera.aspect = saved.aspect;
        camera.near = saved.near;
        camera.far = saved.far;
        camera.position.copy(saved.position);
        if (controls && saved.target) controls.target.copy(saved.target);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (rigOverlay && saved.rig !== undefined) rigOverlay.group.visible = saved.rig;
        applyWireframe(saved.wire);
        if (mixer) {
          if (saved.clip !== clip) activateClip(saved.clip, saved.mixerTime);
          else {
            mixer.setTime(saved.mixerTime);
            updatePoseMatrices(model);
          }
          if (rigOverlay && saved.rig) rigOverlay.update();
        }
        camera.updateProjectionMatrix();
        controls?.update();
        if (interactive) renderer.render(scene, camera);
        else request();
      }
    },
    /** Geometry, bounding box, mesh/group names, rig, and animation summary of the loaded model. */
    metadata() {
      if (!model) return null;
      const box = objectBounds(model);
      const size = new T.Vector3();
      const center = new T.Vector3();
      if (!box.isEmpty()) {
        box.getSize(size);
        box.getCenter(center);
      }
      let meshes = 0;
      let triangles = 0;
      let vertices = 0;
      model.traverse((o) => {
        if (!o.isMesh || !o.geometry) return;
        meshes++;
        const pos = o.geometry.attributes?.position;
        if (pos) vertices += pos.count;
        if (o.geometry.index) triangles += Math.floor(o.geometry.index.count / 3);
        else if (pos) triangles += Math.floor(pos.count / 3);
      });
      const { meshNames, groupNames } = collectSceneNames(model);
      const round = (n) => Math.round(n * 10000) / 10000;
      return {
        bounds: {
          width: round(size.x),
          height: round(size.y),
          depth: round(size.z),
          center: [round(center.x), round(center.y), round(center.z)],
        },
        meshes,
        triangles,
        vertices,
        meshNames,
        ...(groupNames.length ? { groupNames } : {}),
        hasRig: !!rigOverlay,
        boneCount: rigOverlay?.boneCount ?? 0,
        animations: clips.map((c, i) => ({
          name: c.name || `Animation ${i + 1}`,
          duration: round(c.duration || 0),
        })),
      };
    },
    dispose() {
      cancelAnimationFrame(frame);
      this.clear();
      controls?.dispose();
      scene.environment?.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

const THUMB_IDLE_MS = 30_000;
let thumbStage = null;
let thumbStageIdleTimer = 0;
let thumbStageBusy = 0;

function acquireThumbStage(side) {
  clearTimeout(thumbStageIdleTimer);
  thumbStageIdleTimer = 0;
  thumbStageBusy++;
  if (!thumbStage) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = side;
    thumbStage = createStage(canvas, { interactive: false, keepPixels: true });
  }
  return thumbStage;
}

function releaseThumbStage() {
  thumbStage?.clear();
  thumbStageBusy = Math.max(0, thumbStageBusy - 1);
  if (thumbStageBusy === 0 && thumbStage) {
    clearTimeout(thumbStageIdleTimer);
    thumbStageIdleTimer = setTimeout(() => {
      thumbStageIdleTimer = 0;
      if (thumbStageBusy === 0 && thumbStage) {
        thumbStage.dispose();
        thumbStage = null;
      }
    }, THUMB_IDLE_MS);
  }
}

/**
 * Draws a model's 360-degree turntable off screen and returns concatenated JPEG frames (`video/x-motion-jpeg`) for
 * the server to turn into a looping GIF poster. Yields periodically so scrolling stays smooth, and returns null if
 * `shouldStop` becomes true before it finishes.
 */
export async function drawTurntable(model, { side = 320, frames = 30, yieldMs = 12, shouldStop = null, compact = false, animation = null, only = null, hide = null } = {}) {
  const { object, animations } = await loadModel(model, { quick: true, compact });
  if (shouldStop?.()) {
    dispose(object);
    return null;
  }
  const stage = acquireThumbStage(side);
  try {
    stage.resize(side, side);
    stage.show(object, animations);
    return await stage.turntable({ side, frames, yieldMs, shouldStop, animation, only, hide });
  } finally {
    releaseThumbStage();
  }
}

/** Named camera angles (azimuth, elevation in degrees) for agent snapshots. */
const VIEW_PRESETS = {
  iso: { azimuth: 38, elevation: 24 },
  front: { azimuth: 0, elevation: 8 },
  back: { azimuth: 180, elevation: 8 },
  left: { azimuth: -90, elevation: 8 },
  right: { azimuth: 90, elevation: 8 },
  top: { azimuth: 0, elevation: 85 },
  bottom: { azimuth: 0, elevation: -85 },
  'iso-back': { azimuth: -142, elevation: 24 },
};

function resolveViewSpec(v) {
  if (typeof v === 'string') {
    const key = v.trim().toLowerCase();
    const preset = VIEW_PRESETS[key];
    if (!preset) throw new Error(`Unknown view "${v}". Valid views: ${Object.keys(VIEW_PRESETS).join(', ')}.`);
    return { name: key, ...preset };
  }
  if (v && typeof v === 'object') {
    const azimuth = Number(v.azimuth ?? 38);
    const elevation = Number(v.elevation ?? 24);
    const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim() : `az${Math.round(azimuth)}_el${Math.round(elevation)}`;
    return { name, azimuth, elevation };
  }
  return { name: 'iso', ...VIEW_PRESETS.iso };
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode rendered shot.'));
    img.src = dataUrl;
  });
}

async function buildContactSheet(shots, { format = 'png', quality = 0.92, background = null, layout = 'grid', columns = null, labels = true } = {}) {
  const count = shots.length;
  if (!count) return null;
  const parsedCols = Number.isInteger(columns) && columns >= 1 ? columns : null;
  const cols = parsedCols
    ? Math.min(count, parsedCols)
    : layout === 'row'
      ? count
      : (count <= 2 ? count : count <= 4 ? 2 : 3);
  const rows = Math.ceil(count / cols);
  const tileW = shots[0].width;
  const tileH = shots[0].height;
  const pad = Math.max(8, Math.round(Math.min(tileW, tileH) * 0.015));
  const canvas = document.createElement('canvas');
  canvas.width = cols * tileW + (cols + 1) * pad;
  canvas.height = rows * tileH + (rows + 1) * pad;
  const ctx = canvas.getContext('2d');
  if (background !== 'transparent' || format !== 'png') {
    ctx.fillStyle = background && background !== 'transparent' ? background : '#14171d';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  const fontSize = Math.max(14, Math.round(Math.min(tileW, tileH) * 0.032));
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'top';
  for (let i = 0; i < count; i++) {
    const shot = shots[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = pad + col * (tileW + pad);
    const y = pad + row * (tileH + pad);
    const img = await loadImage(shot.dataUrl);
    ctx.drawImage(img, x, y, tileW, tileH);
    if (labels !== false) {
      const label = shot.view.toUpperCase();
      const labelPadX = Math.round(fontSize * 0.55);
      const labelPadY = Math.round(fontSize * 0.3);
      const textW = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(15, 18, 24, 0.72)';
      ctx.fillRect(x + pad, y + pad, textW + labelPadX * 2, fontSize + labelPadY * 2);
      ctx.fillStyle = '#f2f4f8';
      ctx.fillText(label, x + pad + labelPadX, y + pad + labelPadY);
    }
  }
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const dataUrl = format === 'jpeg' ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
  return { dataUrl, width: canvas.width, height: canvas.height };
}

/**
 * Scales and/or transcodes a rendered image data URL into a compact preview (e.g. for inline MCP responses)
 * while preserving aspect ratio and never upscaling.
 */
export async function makeImagePreview(dataUrl, { maxSize = 1024, format = 'jpeg', quality = 0.85, background = null } = {}) {
  const img = await loadImage(dataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const limit = Math.max(64, Math.min(4096, Math.round(Number(maxSize) || 1024)));
  const longest = Math.max(srcW, srcH, 1);
  const scale = longest > limit ? limit / longest : 1;
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const outFmt = format === 'png' ? 'png' : 'jpeg';
  if (outFmt === 'jpeg') {
    ctx.fillStyle = background && background !== 'transparent' ? background : '#1d2027';
    ctx.fillRect(0, 0, outW, outH);
  }
  ctx.drawImage(img, 0, 0, outW, outH);
  const mimeType = outFmt === 'jpeg' ? 'image/jpeg' : 'image/png';
  const outUrl = outFmt === 'jpeg'
    ? canvas.toDataURL(mimeType, Math.max(0.1, Math.min(1, Number(quality) || 0.85)))
    : canvas.toDataURL(mimeType);
  return { dataUrl: outUrl, width: outW, height: outH, mimeType };
}

/**
 * Renders one or more studio-lit shots of a 3D model off screen, returning data URLs, optional labeled
 * contact sheet, and geometry/rig/animation metadata.
 */
export async function renderModelShots(model, opts = {}) {
  const width = Math.max(128, Math.min(4096, Math.round(Number(opts.width ?? opts.size ?? 1024))));
  const height = Math.max(128, Math.min(4096, Math.round(Number(opts.height ?? opts.size ?? width))));
  const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = Math.max(0.1, Math.min(1, Number(opts.quality ?? 0.92)));
  const rawViews = Array.isArray(opts.views) && opts.views.length ? opts.views : ['iso'];
  const views = rawViews.map(resolveViewSpec);
  const { object, animations } = await loadModel(model, { full: opts.full !== false });
  const stage = acquireThumbStage(Math.max(width, height));
  try {
    stage.resize(width, height);
    stage.show(object, animations);
    const meta = stage.metadata();
    const shots = [];
    for (const view of views) {
      const dataUrl = await stage.captureShot({
        width,
        height,
        azimuth: view.azimuth,
        elevation: view.elevation,
        format,
        quality,
        wireframe: !!opts.wireframe,
        rig: !!opts.rig,
        grid: !!opts.grid,
        background: opts.background ?? null,
        animation: opts.animation ?? null,
        animationTime: opts.animationTime ?? null,
        only: opts.only ?? null,
        hide: opts.hide ?? null,
        focus: opts.focus ?? null,
        yRange: opts.yRange ?? null,
        target: opts.target ?? null,
        zoom: opts.zoom ?? null,
        exposure: opts.exposure ?? null,
        highlight: opts.highlight ?? null,
        highlightDim: opts.highlightDim ?? 0.28,
      });
      if (!dataUrl) throw new Error('Model has no visible geometry to render.');
      shots.push({ view: view.name, dataUrl, width, height });
    }
    const sheet = opts.contactSheet && shots.length > 1
      ? await buildContactSheet(shots, {
        format,
        quality,
        background: opts.background ?? null,
        layout: opts.layout === 'row' ? 'row' : 'grid',
        columns: opts.columns ?? null,
        labels: opts.labels !== false,
      })
      : null;
    return { shots, sheet, meta };
  } finally {
    releaseThumbStage();
  }
}

/** Loads a 3D model off screen and returns its bounding box, mesh/triangle count, rig, and animations. */
export async function inspectModel(model) {
  const { object, animations } = await loadModel(model, { full: false, quick: true });
  const stage = acquireThumbStage(128);
  try {
    stage.show(object, animations);
    return stage.metadata();
  } finally {
    releaseThumbStage();
  }
}

/**
 * Verifies that the active WebGL backend can render a lit Three.js mesh and read back pixels via toDataURL.
 * Catches headless GPU backends (e.g. broken EGL drivers) that create a WebGL context but produce blank frames.
 */
export async function probeWebgl() {
  let stage = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    stage = createStage(canvas, { interactive: false, keepPixels: true });
    const gl = stage.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
    const mesh = new T.Mesh(
      new T.SphereGeometry(0.5, 10, 8),
      new T.MeshStandardMaterial({ color: 0xff3322, roughness: 0.5, metalness: 0 }),
    );
    stage.show(mesh);
    const url = await stage.captureShot({ width: 32, height: 32, format: 'png' });
    if (!url) return { ok: false, renderer, reason: 'captureShot returned empty' };
    const img = await loadImage(url);
    const c2 = document.createElement('canvas');
    c2.width = c2.height = 32;
    const ctx = c2.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const center = ctx.getImageData(16, 16, 1, 1).data;
    const corner = ctx.getImageData(1, 1, 1, 1).data;
    const diff = Math.abs(center[0] - corner[0]) + Math.abs(center[1] - corner[1]) + Math.abs(center[2] - corner[2]);
    const ok = diff > 60 && center[0] > 100;
    return { ok, renderer, reason: ok ? '' : `rendered mesh not visible (center=${[...center]}, corner=${[...corner]})` };
  } catch (err) {
    return { ok: false, renderer: '', reason: String(err?.message ?? err ?? 'probe failed') };
  } finally {
    stage?.dispose();
  }
}

/**
 * Draws a model's thumbnail off screen and returns it as a JPEG blob. One drawing surface is kept for all of them,
 * since a browser allows only a few at a time, and is disposed after 30 seconds of idle.
 */
export async function drawThumbnail(model, opts = 512) {
  const { side = 512, compact = false } = typeof opts === 'number' ? { side: opts } : opts;
  const { object, animations } = await loadModel(model, { quick: true, compact });
  const stage = acquireThumbStage(side);
  try {
    stage.resize(side, side);
    stage.show(object, animations);
    return await stage.snapshot(side);
  } finally {
    releaseThumbStage();
  }
}
