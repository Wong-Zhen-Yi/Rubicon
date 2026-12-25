// Drawing 3D models with three.js, which is kept in web/vendor/three.js (see scripts/three/README.md) so nothing is
// loaded from the internet. This module is imported only when a model is opened or a thumbnail is drawn.
import * as T from './vendor/three.js';
import { buildTriBvh, crossSection, meshClearance, pickLoop } from './measure-geom.js';
import { checkFit, cropSoup, fitPlate, liftMesh } from './fit-geom.js';
import { aroundLine, fitShell, shellRings, shellSamples } from './wrap-geom.js';
import { applyBobPatterns } from './bob-patterns.js';
import { nearestNames } from './nearest-names.js';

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
      if (object) {
        restoreNames(object, animations);
        applyBobPatterns(object);
      }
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

/**
 * Gives parts and bones the names written in the file. three.js drops the characters `. [ ] : /` and turns spaces into
 * underscores, so Blender's "Spine.001" or "Arm.L" would be shown, and have to be asked for, as "Spine001" and "ArmL".
 * Animations find their targets by that shortened name, so they are pointed at the object itself first.
 */
function restoreNames(root, animations) {
  const byShort = new Map();
  const count = new Map();
  root.traverse((o) => {
    if (o.name && !byShort.has(o.name)) byShort.set(o.name, o);
    const own = o.userData?.name;
    if (typeof own === 'string') count.set(own, (count.get(own) ?? 0) + 1);
  });
  for (const o of byShort.values()) if (typeof o.userData?.name !== 'string') count.set(o.name, (count.get(o.name) ?? 0) + 1);
  const renamed = new Map();
  for (const [short, o] of byShort) {
    const own = o.userData?.name;
    // Names used twice keep the number three.js adds, which tells them apart.
    if (typeof own === 'string' && own.trim() && own !== short && count.get(own) === 1) renamed.set(short, o);
  }
  if (!renamed.size) return;
  for (const clip of animations) {
    for (const track of clip.tracks) {
      const dot = track.name.lastIndexOf('.');
      const target = renamed.get(track.name.slice(0, dot));
      if (target) track.name = target.uuid + track.name.slice(dot);
    }
  }
  for (const o of renamed.values()) o.name = o.userData.name;
}

/** A name as three.js shortens it; both spellings are accepted when a part or bone is asked for. */
const shortName = (name) => name.replace(/\s/g, '_').replace(/[[\].:/]/g, '');

/** Moves a playing clip to `time`. Its very end shows the last pose; three.js would wrap it round to the first. */
export function seekClip(mixer, time, duration) {
  mixer.setTime(duration > 0 && Math.abs(time - duration) < 1e-4 ? duration * (1 - 1e-6) : time);
}

/**
 * Puts every skeleton in the pose its meshes were bound in. When the joints already stand there they are left alone:
 * three.js works the pose out from each mesh's bind matrices, which is only right for meshes placed at the origin.
 */
export function bindPose(object) {
  object.updateMatrixWorld(true);
  const placed = new T.Matrix4();
  const first = new T.Matrix4();
  object.traverse((o) => {
    if (!o.isSkinnedMesh || !o.skeleton) return;
    const { bones, boneInverses } = o.skeleton;
    const still = bones.every((b, i) => {
      if (!b || !boneInverses[i]) return true;
      placed.multiplyMatrices(b.matrixWorld, boneInverses[i]);
      if (i === 0) first.copy(placed);
      const size = Math.max(...first.elements.map(Math.abs));
      return placed.elements.every((v, k) => Math.abs(v - first.elements[k]) <= 1e-3 * size);
    });
    if (!still) o.skeleton.pose();
  });
  updatePoseMatrices(object);
}

/** Collects all armature bones and skinned meshes in a loaded model. */
export function collectRig(object) {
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
export function updatePoseMatrices(object) {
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

export function isEffectivelyVisible(obj, stopAt = null) {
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
      if (lower.includes(pat) || shortName(lower).includes(pat)) return true;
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

function formatAvailableNames(model, wanted = null) {
  const { meshNames, groupNames } = collectSceneNames(model);
  return nearestNames([...meshNames, ...groupNames], wanted) || '(no named meshes)';
}

export function formatBoneNames(model, wanted = null) {
  return nearestNames(collectRig(model).bones.map((b) => b.name), wanted) || '(none)';
}

/**
 * Returns a cached per-vertex boolean mask (`Uint8Array`) of vertices referenced by `geometry.index`,
 * or `null` when the geometry is non-indexed. Prevents stray unreferenced vertices from inflating bounds.
 */
export function referencedVertexMask(geometry) {
  const pos = geometry?.attributes?.position;
  const idx = geometry?.index;
  if (!pos || !idx || !idx.count) return null;
  const key = `${pos.count}:${idx.count}`;
  if (geometry.userData?._refMaskKey === key && geometry.userData._refMask) {
    return geometry.userData._refMask;
  }
  const mask = new Uint8Array(pos.count);
  const arr = idx.array;
  for (let i = 0; i < idx.count; i++) {
    const vi = arr[i];
    if (vi < pos.count) mask[vi] = 1;
  }
  geometry.userData ??= {};
  geometry.userData._refMaskKey = key;
  geometry.userData._refMask = mask;
  return mask;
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

/**
 * Samples world-space posed vertex positions from visible renderables (falling back to bones if armature-only).
 * Respects indexed vertex references so stray unreferenced vertices are ignored.
 */
function sampleModelWorldPoints(model, { filterFn = null, yClip = null, maxPoints = 120_000 } = {}) {
  updatePoseMatrices(model);
  let totalVerts = 0;
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (pos) totalVerts += pos.count;
  });
  const stride = totalVerts > maxPoints ? Math.ceil(totalVerts / maxPoints) : 1;
  const approxCap = Math.min(totalVerts, maxPoints + 4096);
  let coords = new Float32Array(Math.max(approxCap * 3, 24));
  let count = 0;
  const box = new T.Box3();
  const v = new T.Vector3();

  const pushPt = (x, y, z) => {
    if (count * 3 + 3 > coords.length) {
      const next = new Float32Array(coords.length * 2);
      next.set(coords);
      coords = next;
    }
    const off = count * 3;
    coords[off] = x;
    coords[off + 1] = y;
    coords[off + 2] = z;
    count++;
    v.set(x, y, z);
    box.expandByPoint(v);
  };

  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    const mask = referencedVertexMask(o.geometry);
    const deform = (o.isSkinnedMesh && o.skeleton) || (o.isMesh && o.morphTargetInfluences?.length > 0);
    for (let i = 0; i < pos.count; i += stride) {
      if (mask && !mask[i]) continue;
      if (deform && o.getVertexPosition) o.getVertexPosition(i, v);
      else v.fromBufferAttribute(pos, i);
      v.applyMatrix4(o.matrixWorld);
      if (yClip && (v.y < yClip[0] || v.y > yClip[1])) continue;
      pushPt(v.x, v.y, v.z);
    }
  });

  if (count === 0 && !filterFn && !yClip) {
    const bones = collectRig(model).bones;
    for (const b of bones) {
      b.getWorldPosition(v);
      pushPt(v.x, v.y, v.z);
    }
  }
  return { coords, count, box };
}

/** Right-handed camera orthonormal basis for a given (azimuth, elevation) in degrees. */
function viewBasis(azimuthDeg, elevationDeg) {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (Math.max(-89.9, Math.min(89.9, elevationDeg)) * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const dir = new T.Vector3(Math.sin(az) * cosEl, Math.sin(el), Math.cos(az) * cosEl).normalize();
  const worldUp = Math.abs(dir.y) > 0.995
    ? new T.Vector3(0, 0, dir.y > 0 ? -1 : 1)
    : new T.Vector3(0, 1, 0);
  const right = new T.Vector3().crossVectors(worldUp, dir).normalize();
  const up = new T.Vector3().crossVectors(dir, right).normalize();
  return { dir, right, up, worldUp };
}

/** Projects flat world-space coordinates onto a view basis (u = right, v = up, w = toward camera). */
function projectPointsToView(coords, count, basis) {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  let minW = Infinity;
  let maxW = -Infinity;
  const rx = basis.right.x; const ry = basis.right.y; const rz = basis.right.z;
  const ux = basis.up.x; const uy = basis.up.y; const uz = basis.up.z;
  const dx = basis.dir.x; const dy = basis.dir.y; const dz = basis.dir.z;
  for (let i = 0; i < count; i++) {
    const off = i * 3;
    const x = coords[off];
    const y = coords[off + 1];
    const z = coords[off + 2];
    const u = x * rx + y * ry + z * rz;
    const v = x * ux + y * uy + z * uz;
    const w = x * dx + y * dy + z * dz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (w < minW) minW = w;
    if (w > maxW) maxW = w;
  }
  return { minU, maxU, minV, maxV, minW, maxW };
}

/** Projects the 8 corners of a Box3 onto a view basis as a fallback when no vertices are available. */
function boxToCoords(box) {
  const { min, max } = box;
  return new Float32Array([
    min.x, min.y, min.z, max.x, min.y, min.z, min.x, max.y, min.z, max.x, max.y, min.z,
    min.x, min.y, max.z, max.x, min.y, max.z, min.x, max.y, max.z, max.x, max.y, max.z,
  ]);
}

/**
 * Fits either an orthographic or perspective camera tightly to a set of world points in a specific view,
 * leaving `margin` (fraction of viewport on each side, default 0.05 -> ~90% frame fill on the limiting axis).
 */
function computeViewCameraFit({
  coords,
  count,
  fallbackBox = null,
  azimuth = 38,
  elevation = 24,
  aspect = 1,
  fovDeg = 40,
  ortho = false,
  margin = 0.05,
  targetOverride = null,
  zoom = null,
}) {
  let pts = coords;
  let n = count;
  if ((!pts || n <= 0) && fallbackBox && !fallbackBox.isEmpty()) {
    pts = boxToCoords(fallbackBox);
    n = 8;
  }
  if (!pts || n <= 0) return null;
  const basis = viewBasis(azimuth, elevation);
  const proj = projectPointsToView(pts, n, basis);
  const rx = basis.right.x; const ry = basis.right.y; const rz = basis.right.z;
  const ux = basis.up.x; const uy = basis.up.y; const uz = basis.up.z;
  const dx = basis.dir.x; const dy = basis.dir.y; const dz = basis.dir.z;

  const marginFrac = Math.max(0, Math.min(0.42, Number.isFinite(margin) ? margin : 0.05));
  const padScale = 1 / (1 - 2 * marginFrac);
  const safeAspect = Math.max(aspect || 1, 1e-4);
  const zoomFactor = zoom != null && Number.isFinite(zoom) && zoom > 0 ? Math.max(0.05, Math.min(50, zoom)) : 1;

  let cU = (proj.minU + proj.maxU) * 0.5;
  let cV = (proj.minV + proj.maxV) * 0.5;
  let cW = (proj.minW + proj.maxW) * 0.5;
  let halfU = Math.max((proj.maxU - proj.minU) * 0.5, 1e-5);
  let halfV = Math.max((proj.maxV - proj.minV) * 0.5, 1e-5);
  const halfW = Math.max((proj.maxW - proj.minW) * 0.5, 1e-5);

  if (targetOverride) {
    cU = targetOverride.x * rx + targetOverride.y * ry + targetOverride.z * rz;
    cV = targetOverride.x * ux + targetOverride.y * uy + targetOverride.z * uz;
    cW = targetOverride.x * dx + targetOverride.y * dy + targetOverride.z * dz;
    halfU = Math.max(Math.abs(proj.minU - cU), Math.abs(proj.maxU - cU), 1e-5);
    halfV = Math.max(Math.abs(proj.minV - cV), Math.abs(proj.maxV - cV), 1e-5);
  }

  if (ortho) {
    const orthoHalfH = (Math.max(halfV, halfU / safeAspect) * padScale) / zoomFactor;
    const orthoHalfW = orthoHalfH * safeAspect;
    const center = new T.Vector3()
      .addScaledVector(basis.right, cU)
      .addScaledVector(basis.up, cV)
      .addScaledVector(basis.dir, cW);
    const camDist = Math.max(halfW * 2 + 10, orthoHalfH * 4);
    return {
      ortho: true,
      basis,
      proj,
      center,
      orthoHalfH,
      orthoHalfW,
      distance: camDist,
      near: 0.01,
      far: camDist + halfW * 4 + 20,
    };
  }

  const tanHalfY = Math.tan((fovDeg * Math.PI) / 360);
  const tanHalfX = tanHalfY * safeAspect;
  const minDistFor = (cu, cv, cw) => {
    let best = halfW + 1e-4;
    for (let i = 0; i < n; i++) {
      const off = i * 3;
      const x = pts[off]; const y = pts[off + 1]; const z = pts[off + 2];
      const u = x * rx + y * ry + z * rz;
      const v = x * ux + y * uy + z * uz;
      const w = x * dx + y * dy + z * dz;
      const du = Math.abs(u - cu);
      const dv = Math.abs(v - cv);
      const dw = w - cw;
      const need = dw + Math.max((dv * padScale) / tanHalfY, (du * padScale) / tanHalfX);
      if (need > best) best = need;
    }
    return best;
  };

  let dist = minDistFor(cU, cV, cW);
  if (!targetOverride) {
    // Two quick passes recenter perspective parallax so top/bottom and left/right margins are symmetric.
    for (let pass = 0; pass < 2; pass++) {
      let minNx = Infinity; let maxNx = -Infinity;
      let minNy = Infinity; let maxNy = -Infinity;
      for (let i = 0; i < n; i++) {
        const off = i * 3;
        const x = pts[off]; const y = pts[off + 1]; const z = pts[off + 2];
        const u = x * rx + y * ry + z * rz;
        const v = x * ux + y * uy + z * uz;
        const w = x * dx + y * dy + z * dz;
        const depth = Math.max(dist - (w - cW), 1e-5);
        const nx = (u - cU) / (depth * tanHalfX);
        const ny = (v - cV) / (depth * tanHalfY);
        if (nx < minNx) minNx = nx;
        if (nx > maxNx) maxNx = nx;
        if (ny < minNy) minNy = ny;
        if (ny > maxNy) maxNy = ny;
      }
      cU += ((minNx + maxNx) * 0.5) * dist * tanHalfX * 0.5;
      cV += ((minNy + maxNy) * 0.5) * dist * tanHalfY * 0.5;
      dist = minDistFor(cU, cV, cW);
    }
  }

  dist /= zoomFactor;
  const center = new T.Vector3()
    .addScaledVector(basis.right, cU)
    .addScaledVector(basis.up, cV)
    .addScaledVector(basis.dir, cW);
  const frontDepth = dist - (proj.maxW - cW);
  const near = Math.max(Math.min(frontDepth > 0 ? frontDepth * 0.25 : dist / 200, dist / 200), 1e-4);
  const far = Math.max(dist + (cW - proj.minW) * 4 + 10, dist * 50);
  return {
    ortho: false,
    basis,
    proj,
    center,
    distance: dist,
    near,
    far,
  };
}

/** True when `m` only moves, sizes, mirrors or turns by quarter turns, so a box stays a tight box. */
function keepsBoxesTight(m) {
  const e = m.elements;
  for (let c = 0; c < 3; c++) {
    const col = [Math.abs(e[c * 4]), Math.abs(e[c * 4 + 1]), Math.abs(e[c * 4 + 2])].sort((a, b) => b - a);
    if (col[1] > col[0] * 1e-6) return false;
  }
  return true;
}

/** Exact bounding box of visible renderables (optionally filtered) in their current pose. */
function visibleRenderableBounds(model, filterFn = null) {
  updatePoseMatrices(model);
  const box = new T.Box3();
  const turned = [];
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const deforms = (o.isSkinnedMesh || (o.isMesh && o.morphTargetInfluences?.length)) && o.boundingBox;
    const own = deforms ? o.boundingBox : o.geometry ? referencedGeometryBounds(o.geometry) : null;
    if (!own || own.isEmpty()) return;
    const itemBox = own.clone().applyMatrix4(o.matrixWorld);
    if (keepsBoxesTight(o.matrixWorld)) box.union(itemBox);
    else turned.push({ o, itemBox, deforms });
  });
  // The box of a turned box is too big, so those are measured point by point, unless they can't reach further out.
  const v = new T.Vector3();
  for (const { o, itemBox, deforms } of turned) {
    if (!box.isEmpty() && box.containsBox(itemBox)) continue;
    const pos = o.geometry.attributes.position;
    const mask = referencedVertexMask(o.geometry);
    for (let i = 0; i < pos.count; i++) {
      if (mask && !mask[i]) continue;
      if (deforms && o.getVertexPosition) o.getVertexPosition(i, v);
      else v.fromBufferAttribute(pos, i);
      box.expandByPoint(v.applyMatrix4(o.matrixWorld));
    }
  }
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
 * Temporarily turns all visible renderables NOT matching `highlight` patterns into a dark, plain matte clay material
 * so target meshes stand out unmistakably during visual inspection. Restores original materials on cleanup.
 */
function applyHighlightFilter(model, highlight, dimFactor = 0.28, highlightColor = null) {
  const patterns = normalizeNamePatterns(highlight);
  if (!patterns.length) return () => {};
  const scale = Math.max(0.05, Math.min(1.0, Number(dimFactor) || 0.28));
  const lum = 0.012 + 0.10 * scale;
  const accentColor = typeof highlightColor === 'string' && highlightColor.trim() ? new T.Color(highlightColor.trim()) : null;
  const saved = new Map();
  const created = [];
  let matched = 0;
  model.traverse((o) => {
    if (!isRenderable(o) || !isEffectivelyVisible(o, model)) return;
    const names = ancestorNames(o, model);
    if (matchesPatterns(names, patterns)) {
      matched++;
      if (accentColor && o.material) {
        saved.set(o, o.material);
        const accentOne = (mat) => {
          if (!mat || typeof mat.clone !== 'function') return mat;
          const c = mat.clone();
          created.push(c);
          if ('emissive' in c && c.emissive) {
            c.emissive = accentColor.clone();
            c.emissiveIntensity = Math.max(c.emissiveIntensity || 0, 0.42);
          } else if (c.color) {
            c.color.lerp(accentColor, 0.45);
          }
          c.needsUpdate = true;
          return c;
        };
        o.material = Array.isArray(o.material) ? o.material.map(accentOne) : accentOne(o.material);
      }
      return;
    }
    if (!o.material) return;
    saved.set(o, o.material);
    const dimOne = (mat) => {
      if (!mat) return mat;
      // Preserve alpha-cutout cards (e.g. hair/eyelashes) by cloning and stripping specular/brightness.
      if (mat.alphaTest > 0 && mat.map && !mat.alphaMap && typeof mat.clone === 'function') {
        const c = mat.clone();
        created.push(c);
        if (c.color) c.color.setRGB(lum, lum, lum);
        if (c.emissive) c.emissive.setRGB(0, 0, 0);
        if ('metalness' in c) c.metalness = 0;
        if ('roughness' in c) c.roughness = 0.96;
        if ('envMapIntensity' in c) c.envMapIntensity = 0.1;
        c.needsUpdate = true;
        return c;
      }
      const plain = new T.MeshStandardMaterial({
        color: new T.Color(lum * 0.92, lum * 0.95, lum * 1.04),
        roughness: 0.96,
        metalness: 0.0,
        envMapIntensity: 0.1,
        side: mat.side ?? T.FrontSide,
        transparent: Boolean(mat.transparent),
        opacity: mat.transparent ? Math.min(mat.opacity ?? 1, 0.45) : 1.0,
        alphaTest: mat.alphaTest ?? 0,
        ...(mat.alphaMap ? { alphaMap: mat.alphaMap } : {}),
      });
      created.push(plain);
      return plain;
    };
    o.material = Array.isArray(o.material) ? o.material.map(dimOne) : dimOne(o.material);
  });
  const restore = () => {
    for (const [o, mat] of saved) o.material = mat;
    for (const c of created) c.dispose?.();
  };
  if (matched === 0) {
    restore();
    throw new Error(`No visible meshes matched "highlight" filter ${JSON.stringify(highlight)}. Available: ${formatAvailableNames(model, highlight)}`);
  }
  return restore;
}

/** Texture maps `render_3d_model` can show on their own, without light. */
const MAP_VIEWS = {
  base_color: { slot: 'map', what: 'base colour (texture x colour factor x vertex colours)' },
  ao: { slot: 'aoMap', channel: 'r', what: 'baked occlusion/shadow, white = none' },
  roughness: { slot: 'roughnessMap', channel: 'g', factor: 'roughness', what: 'roughness, white = rough' },
  metallic: { slot: 'metalnessMap', channel: 'b', factor: 'metalness', what: 'metalness, white = metal' },
  normal: { slot: 'normalMap', what: 'normal map as stored, flat = light blue' },
  emissive: { slot: 'emissiveMap', what: 'emissive colour' },
  vertex_color: { slot: null, what: 'vertex colours alone' },
};
/** Meshes that lack the chosen map are drawn in this dark blue, which no such map contains by itself. */
const NO_MAP_COLOR = 0x14244a;

/**
 * Swaps every mesh material for an unlit one that shows a single texture map with the values stored in the file
 * (no lights, tone mapping or shadows). Returns { restore, info }.
 */
function applyMapView(model, view) {
  const cfg = MAP_VIEWS[view];
  if (!cfg) throw new Error(`Unknown map_view "${view}". Use one of: ${Object.keys(MAP_VIEWS).join(', ')}.`);
  const saved = new Map();
  const created = [];
  const withMap = new Set();
  const withoutMap = new Set();
  model.traverse((o) => {
    if (!o.isMesh || !o.material || !isEffectivelyVisible(o, model)) return;
    const label = ancestorNames(o, model)[0] || '(unnamed)';
    const hasVertexColors = Boolean(o.geometry?.attributes?.color);
    const one = (mat) => {
      if (!mat) return mat;
      const tex = cfg.slot ? mat[cfg.slot] ?? null : null;
      const m = new T.MeshBasicMaterial({ side: mat.side ?? 0 });
      m.toneMapped = false;
      m.alphaTest = mat.alphaTest ?? 0;
      let found = Boolean(tex);
      let raw = false;
      if (view === 'base_color') {
        m.map = tex;
        if (mat.color) m.color.copy(mat.color);
        m.vertexColors = Boolean(mat.vertexColors && hasVertexColors);
        m.transparent = Boolean(mat.transparent);
        m.opacity = mat.opacity ?? 1;
        found = found || m.vertexColors;
      } else if (view === 'vertex_color') {
        found = hasVertexColors;
        m.vertexColors = found;
      } else if (view === 'emissive') {
        const lit = mat.emissive && (mat.emissive.r || mat.emissive.g || mat.emissive.b);
        found = Boolean(tex && lit);
        if (found) m.map = tex;
        if (lit) m.color.copy(mat.emissive);
        found = found || Boolean(lit);
      } else if (tex) {
        m.map = tex;
        raw = true;
      } else if (cfg.factor && Number.isFinite(mat[cfg.factor])) {
        m.color.setRGB(mat[cfg.factor], mat[cfg.factor], mat[cfg.factor]);
        raw = true;
      }
      if (!found && !(view === 'base_color') && !(cfg.factor && raw)) {
        m.color.setHex(NO_MAP_COLOR);
      } else if (raw) {
        // Data maps hold plain numbers, so show them unconverted: a stored 128 comes out as a grey of 128.
        const factor = cfg.factor && Number.isFinite(mat[cfg.factor]) ? mat[cfg.factor] : 1;
        const pick = tex
          ? cfg.channel
            ? `diffuseColor.rgb = vec3(texture2D(map, vMapUv).${cfg.channel} * ${factor.toFixed(4)});`
            : 'diffuseColor.rgb = texture2D(map, vMapUv).rgb;'
          : '';
        m.onBeforeCompile = (shader) => {
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <map_fragment>', pick)
            .replace('#include <colorspace_fragment>', '');
        };
        m.customProgramCacheKey = () => `mapview:${pick}`;
      }
      (found ? withMap : withoutMap).add(label);
      created.push(m);
      return m;
    };
    saved.set(o, o.material);
    o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
  });
  return {
    restore: () => {
      for (const [o, mat] of saved) o.material = mat;
      for (const m of created) m.dispose();
    },
    info: { map: view, shows: cfg.what, meshesWithMap: [...withMap], meshesWithoutMap: [...withoutMap] },
  };
}

/** Paints every triangle seen from behind in one flat loud colour, on top of whatever else is drawn. */
function applyBackfaceColor(model, color) {
  const c = new T.Color(color);
  const hex = c.getHex(T.SRGBColorSpace);
  const rgb = [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
  const glsl = `if (!gl_FrontFacing) gl_FragColor = vec4(${rgb.map((v) => (v / 255).toFixed(4)).join(', ')}, 1.0);`;
  const saved = new Map();
  const created = [];
  model.traverse((o) => {
    if (!o.isMesh || !o.material || !isEffectivelyVisible(o, model)) return;
    const one = (mat) => {
      if (!mat || typeof mat.clone !== 'function') return mat;
      const m = mat.clone();
      const before = mat.onBeforeCompile;
      const key = mat.customProgramCacheKey();
      m.side = T.DoubleSide;
      m.onBeforeCompile = (shader, r) => {
        before.call(mat, shader, r);
        shader.fragmentShader = shader.fragmentShader.replace(/\}\s*$/, `${glsl}\n}`);
      };
      m.customProgramCacheKey = () => `${key}|backface:${glsl}`;
      created.push(m);
      return m;
    };
    saved.set(o, o.material);
    o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material);
  });
  return {
    rgb,
    restore: () => {
      for (const [o, mat] of saved) o.material = mat;
      for (const m of created) m.dispose();
    },
  };
}

/** Share (percent) of an image's pixels that have the flat colour `rgb`. */
async function pixelShare(dataUrl, rgb) {
  const img = await loadImage(dataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let n = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (Math.abs(px[i] - rgb[0]) < 20 && Math.abs(px[i + 1] - rgb[1]) < 20 && Math.abs(px[i + 2] - rgb[2]) < 20) n++;
  }
  return Math.round((n / (px.length / 4)) * 100000) / 1000;
}

/**
 * Collects world-space posed vertices driven by bones matching `bonePatterns` (weight >= 0.25) plus any
 * renderables parented under those bones, falling back to bone joint positions when unweighted.
 */
function sampleBoneFocusPoints(model, bonePatterns, fullSpan, maxPoints = 60_000) {
  updatePoseMatrices(model);
  const rig = collectRig(model);
  const matchedBones = new Set();
  for (const b of rig.bones) {
    const bn = typeof b.name === 'string' ? b.name.trim() : '';
    if (bn && matchesPatterns([bn], bonePatterns)) matchedBones.add(b);
  }
  // Also match non-renderable named locator/empty nodes.
  const matchedNodes = new Set(matchedBones);
  model.traverse((o) => {
    if (isRenderable(o)) return;
    const n = typeof o.name === 'string' ? o.name.trim() : '';
    if (n && matchesPatterns([n], bonePatterns)) matchedNodes.add(o);
  });
  if (matchedNodes.size === 0) return null;

  let coords = new Float32Array(3072);
  let count = 0;
  const box = new T.Box3();
  const v = new T.Vector3();
  const pushPt = (x, y, z) => {
    if (count * 3 + 3 > coords.length) {
      const next = new Float32Array(coords.length * 2);
      next.set(coords);
      coords = next;
    }
    const off = count * 3;
    coords[off] = x; coords[off + 1] = y; coords[off + 2] = z;
    count++;
    v.set(x, y, z);
    box.expandByPoint(v);
  };

  if (matchedBones.size > 0) {
    // 1. Collect posed vertices weighted >= 0.25 to any matched bone.
    model.traverse((o) => {
      if (!o.isSkinnedMesh || !o.skeleton || !isEffectivelyVisible(o, model)) return;
      const boneIdxSet = new Set();
      o.skeleton.bones.forEach((b, idx) => {
        if (matchedBones.has(b)) boneIdxSet.add(idx);
      });
      if (boneIdxSet.size === 0) return;
      const pos = o.geometry?.attributes?.position;
      const si = o.geometry?.attributes?.skinIndex;
      const sw = o.geometry?.attributes?.skinWeight;
      if (!pos || !si || !sw) return;
      const mask = referencedVertexMask(o.geometry);
      const stride = pos.count > maxPoints ? Math.ceil(pos.count / maxPoints) : 1;
      for (let i = 0; i < pos.count; i += stride) {
        if (mask && !mask[i]) continue;
        let wSum = 0;
        if (boneIdxSet.has(si.getX(i))) wSum += sw.getX(i);
        if (boneIdxSet.has(si.getY(i))) wSum += sw.getY(i);
        if (boneIdxSet.has(si.getZ(i))) wSum += sw.getZ(i);
        if (boneIdxSet.has(si.getW(i))) wSum += sw.getW(i);
        if (wSum < 0.25) continue;
        if (o.getVertexPosition) o.getVertexPosition(i, v);
        else v.fromBufferAttribute(pos, i);
        v.applyMatrix4(o.matrixWorld);
        pushPt(v.x, v.y, v.z);
      }
    });
  }

  // 2. Also include vertices of any non-skinned renderable attached directly to a matched node/bone
  // (walking through non-bone wrapper groups, but stopping at any other bone so Chest doesn't pull in HandR's rifle).
  const isDirectlyUnderMatched = (obj) => {
    let cur = obj.parent;
    while (cur && cur !== model) {
      if (matchedNodes.has(cur)) return true;
      if (cur.isBone) return false;
      cur = cur.parent;
    }
    return false;
  };
  model.traverse((o) => {
    if (!isRenderable(o) || o.isSkinnedMesh || !isEffectivelyVisible(o, model)) return;
    if (!isDirectlyUnderMatched(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    const mask = referencedVertexMask(o.geometry);
    const stride = pos.count > maxPoints ? Math.ceil(pos.count / maxPoints) : 1;
    for (let i = 0; i < pos.count; i += stride) {
      if (mask && !mask[i]) continue;
      v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
      pushPt(v.x, v.y, v.z);
    }
  });

  // 3. Fallback to matched bone/node positions (and immediate child bones) when no vertices are attached.
  if (count === 0) {
    for (const node of matchedNodes) {
      node.getWorldPosition(v);
      pushPt(v.x, v.y, v.z);
      for (const ch of node.children ?? []) {
        if (ch.isBone) {
          ch.getWorldPosition(v);
          pushPt(v.x, v.y, v.z);
        }
      }
    }
    if (!box.isEmpty()) {
      const sz = box.getSize(new T.Vector3());
      const minPad = fullSpan * 0.08;
      if (Math.max(sz.x, sz.y, sz.z) < minPad) {
        box.expandByScalar(fullSpan * 0.12);
        return { coords: boxToCoords(box), count: 8, box };
      }
    }
  }
  return { coords, count, box };
}

/** Applies `only` and `hide` visibility filters to renderables in `model`, returning a restore callback. */
export function applyMeshVisibilityFilter(model, only, hide) {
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
    throw new Error(`No meshes matched "only" filter ${JSON.stringify(only)}. Available: ${formatAvailableNames(model, only)}`);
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

export function dispose(object) {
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
  const orthoCamera = (() => {
    const c = new T.PerspectiveCamera(40, 1, 0.01, 1000);
    c.type = 'OrthographicCamera';
    c.isPerspectiveCamera = false;
    c.isOrthographicCamera = true;
    c.zoom = 1;
    c.left = -1;
    c.right = 1;
    c.top = 1;
    c.bottom = -1;
    c.updateProjectionMatrix = function updateProjectionMatrix() {
      const dx = (this.right - this.left) / (2 * this.zoom);
      const dy = (this.top - this.bottom) / (2 * this.zoom);
      const cx = (this.right + this.left) / 2;
      const cy = (this.top + this.bottom) / 2;
      this.projectionMatrix.makeOrthographic(cx - dx, cx + dx, cy + dy, cy - dy, this.near, this.far, this.coordinateSystem);
      this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
    };
    c.updateProjectionMatrix();
    return c;
  })();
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
    // A capture sets the pose of each frame itself and waits between frames, so the clip must not run on meanwhile.
    if (mixer && playing && !capturing) {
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
    if (time > 0 && clipDuration > 0) seekClip(mixer, time, clipDuration);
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
    /** Temporarily mounts an already-posed, already-grounded model without modifying its transform or disposing it on detach. */
    setPreparedModel(object, rig = null) {
      if (model) this.clear();
      model = object;
      hasMeshes = false;
      object.traverse((o) => {
        if (o.isMesh || o.isPoints || o.isLine) hasMeshes = true;
        if (o.isSkinnedMesh) o.frustumCulled = false;
      });
      scene.add(object);
      const r = rig ?? collectRig(object);
      const box = objectBounds(object, r.bones);
      if (!box.isEmpty()) {
        const size = box.getSize(new T.Vector3());
        const rigSpan = Math.max(size.x, size.y, size.z, 1e-4);
        const span = Math.max(size.x, size.z, size.y * 0.5) * 2;
        const step = 10 ** Math.floor(Math.log10(span / 2 || 1));
        const cells = Math.max(2, Math.min(40, Math.round(span / step)));
        grid = new T.GridHelper(cells * step, cells, 0x5a606e, 0x353943);
        grid.material.transparent = true;
        grid.material.opacity = 0.7;
        scene.add(grid);
        if (r.bones.length) {
          rigOverlay = createRigOverlay(object, r, rigSpan);
          scene.add(rigOverlay.group);
        }
      }
    },
    detachPreparedModel() {
      if (model) {
        scene.remove(model);
        model = null;
      }
      if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        grid.material.dispose();
        grid = null;
      }
      if (rigOverlay) {
        scene.remove(rigOverlay.group);
        rigOverlay.dispose();
        rigOverlay = null;
      }
      hasMeshes = false;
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
    async turntable({ side = 320, frames = 30, yieldMs = 0, shouldStop = null, animation = null, animationTime = null, only = null, hide = null } = {}) {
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
        const bind = typeof animation === 'string' && /^(none|bind)$/i.test(animation.trim());
        const timed = animationTime !== null && Number.isFinite(animationTime);
        if (timed && !bind && !mixer) throw new Error('"animation_time" was given, but this model has no animation clips.');
        // One moment of a clip, or the bind pose, held still while the model turns.
        const frozen = bind || timed;
        if (mixer && bind) {
          mixer.stopAllAction();
          bindPose(model);
        } else if (mixer && (timed || (animation !== null && animation !== undefined))) {
          const wanted = animation ?? clip;
          const targetIdx = resolveClipIndex(wanted);
          if (targetIdx < 0) throw new Error(`Animation "${wanted}" not found. Available: ${this.clipNames.slice(0, 20).join(', ')}`);
          activateClip(targetIdx, timed ? Math.max(0, animationTime) : 0);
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
        if (mixer && clipDuration > 0 && !frozen) {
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
          if (mixer && clipDuration > 0 && !frozen) {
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
     * Supports per-view tight framing (`margin`), orthographic camera (`ortho`), mesh filtering (`only`, `hide`),
     * dark-plain highlighting (`highlight`, `highlightDim`, `highlightColor`), and close-up framing on meshes or bones
     * (`focus`, `yRange`, `target`, `zoom`).
     */
    async captureShot({
      width = 1024,
      height = width,
      azimuth = 38,
      elevation = 24,
      ortho = false,
      margin = 0.05,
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
      highlightColor = null,
      mapView = null,
      backfaces = null,
      report = null,
      sampledPoints = null,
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
      let restoreMap = () => {};
      let restoreBack = () => {};
      try {
        if (mapView) {
          const mv = applyMapView(model, mapView);
          restoreMap = mv.restore;
          if (report) report.mapView = mv.info;
        }
        restoreHighlight = applyHighlightFilter(model, highlight, highlightDim, mapView ? null : highlightColor);
        if (backfaces) {
          const bf = applyBackfaceColor(model, typeof backfaces === 'string' ? backfaces : '#ff00ff');
          restoreBack = bf.restore;
          if (report) report.backfaceRgb = bf.rgb;
        }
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
            const wantBind = typeof animation === 'string' && /^(none|bind)$/i.test(animation.trim());
            if (wantBind) {
              mixer.stopAllAction();
              bindPose(model);
            } else {
              const targetIdx = resolveClipIndex(animation);
              if (targetIdx >= 0) activateClip(targetIdx, animationTime ?? 0);
            }
          } else if (animationTime != null && Number.isFinite(animationTime)) {
            seekClip(mixer, animationTime, clipDuration);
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

        const rawFocusPatterns = normalizeNamePatterns(focus);
        let focusFilter = null;
        let framingBox = fullBox;
        let focusPoints = null;

        if (rawFocusPatterns.length) {
          const boneExplicit = rawFocusPatterns
            .filter((p) => p.startsWith('bone:'))
            .map((p) => p.slice(5).trim())
            .filter(Boolean);
          const meshCandidates = rawFocusPatterns.filter((p) => !p.startsWith('bone:'));

          if (boneExplicit.length && !meshCandidates.length) {
            const bp = sampleBoneFocusPoints(model, boneExplicit, fullSpan);
            if (!bp || bp.box.isEmpty()) {
              throw new Error(`No bone matched "focus" ${JSON.stringify(focus)}. Available bones: ${formatBoneNames(model, boneExplicit)}`);
            }
            focusPoints = bp;
            framingBox = bp.box;
          } else {
            focusFilter = (o) => matchesPatterns(ancestorNames(o, model), meshCandidates);
            const fBox = visibleRenderableBounds(model, focusFilter);
            if (fBox.isEmpty()) {
              const bp = sampleBoneFocusPoints(model, rawFocusPatterns.map((p) => p.replace(/^bone:/, '')), fullSpan);
              if (!bp || bp.box.isEmpty()) {
                throw new Error(
                  `No visible mesh or bone matched "focus" ${JSON.stringify(focus)}. Available meshes: ${formatAvailableNames(model, rawFocusPatterns)}; bones: ${formatBoneNames(model, rawFocusPatterns)}`,
                );
              }
              focusFilter = null;
              focusPoints = bp;
              framingBox = bp.box;
            } else {
              framingBox = fBox;
            }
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
          focusPoints = null;
        }

        let targetOverride = null;
        if (target !== null && target !== undefined) {
          if (!Array.isArray(target) || target.length !== 3 || !target.every((n) => typeof n === 'number' && Number.isFinite(n))) {
            throw new Error('target must be a 3-element numeric array [x, y, z].');
          }
          targetOverride = new T.Vector3(target[0], target[1], target[2]);
        }
        if (zoom !== null && zoom !== undefined) {
          const z = Number(zoom);
          if (!Number.isFinite(z) || z <= 0) throw new Error(`Invalid zoom "${zoom}". Expected a positive number.`);
        }

        const pts = focusPoints
          ?? (!focusFilter && !yClip && sampledPoints ? sampledPoints : sampleModelWorldPoints(model, { filterFn: focusFilter, yClip }));

        const fitCam = computeViewCameraFit({
          coords: pts.coords,
          count: pts.count,
          fallbackBox: framingBox,
          azimuth,
          elevation,
          aspect,
          fovDeg: camera.fov,
          ortho: !!ortho,
          margin: margin ?? 0.05,
          targetOverride,
          zoom,
        });
        if (!fitCam) return null;

        let activeCam;
        if (fitCam.ortho) {
          orthoCamera.left = -fitCam.orthoHalfW;
          orthoCamera.right = fitCam.orthoHalfW;
          orthoCamera.top = fitCam.orthoHalfH;
          orthoCamera.bottom = -fitCam.orthoHalfH;
          orthoCamera.near = fitCam.near;
          orthoCamera.far = fitCam.far;
          orthoCamera.up.copy(fitCam.basis.worldUp);
          orthoCamera.position.copy(fitCam.center).addScaledVector(fitCam.basis.dir, fitCam.distance);
          orthoCamera.lookAt(fitCam.center);
          orthoCamera.updateProjectionMatrix();
          activeCam = orthoCamera;
        } else {
          camera.aspect = aspect;
          camera.near = Math.max(Math.min(fitCam.near, fullSpan / 500), 1e-4);
          camera.far = Math.max(fitCam.far, fullSpan * 20);
          camera.up.copy(fitCam.basis.worldUp);
          camera.position.copy(fitCam.center).addScaledVector(fitCam.basis.dir, fitCam.distance);
          camera.lookAt(fitCam.center);
          camera.updateProjectionMatrix();
          activeCam = camera;
        }
        renderer.render(scene, activeCam);
        const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        return format === 'jpeg'
          ? renderer.domElement.toDataURL(mime, quality)
          : renderer.domElement.toDataURL(mime);
      } finally {
        restoreBack();
        restoreHighlight();
        restoreMap();
        restoreVis();
        renderer.toneMappingExposure = saved.exposure;
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || width, size.y || height, false);
        scene.background = saved.bg;
        camera.up.set(0, 1, 0);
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
    /**
     * Renders the currently loaded model with explicit camera parameters (orthographic or perspective),
     * used for shared-scale multi-model comparisons.
     */
    renderWithCamera({
      width = 512,
      height = 768,
      ortho = true,
      center,
      basis,
      orthoHalfH = 1,
      distance = 5,
      near = 0.01,
      far = 1000,
      format = 'png',
      quality = 0.92,
      wireframe = false,
      rig = false,
      grid: showGrid = false,
      background = null,
      exposure = null,
      highlight = null,
      highlightDim = 0.28,
    }) {
      const size = renderer.getSize(new T.Vector2());
      const ratio = renderer.getPixelRatio();
      const saved = {
        grid: grid?.visible,
        wire,
        rig: rigOverlay?.group.visible,
        bg: scene.background,
        exposure: renderer.toneMappingExposure,
      };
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
        if (rigOverlay) {
          const wantRig = !!rig || !hasMeshes;
          if (wantRig) rigOverlay.update();
          rigOverlay.group.visible = wantRig;
        }
        let activeCam;
        if (ortho) {
          const halfW = orthoHalfH * aspect;
          orthoCamera.left = -halfW;
          orthoCamera.right = halfW;
          orthoCamera.top = orthoHalfH;
          orthoCamera.bottom = -orthoHalfH;
          orthoCamera.near = near;
          orthoCamera.far = far;
          orthoCamera.up.copy(basis.worldUp);
          orthoCamera.position.copy(center).addScaledVector(basis.dir, distance);
          orthoCamera.lookAt(center);
          orthoCamera.updateProjectionMatrix();
          activeCam = orthoCamera;
        } else {
          camera.aspect = aspect;
          camera.near = near;
          camera.far = far;
          camera.up.copy(basis.worldUp);
          camera.position.copy(center).addScaledVector(basis.dir, distance);
          camera.lookAt(center);
          camera.updateProjectionMatrix();
          activeCam = camera;
        }
        renderer.render(scene, activeCam);
        const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        return format === 'jpeg'
          ? renderer.domElement.toDataURL(mime, quality)
          : renderer.domElement.toDataURL(mime);
      } finally {
        restoreHighlight();
        renderer.toneMappingExposure = saved.exposure;
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || width, size.y || height, false);
        scene.background = saved.bg;
        camera.up.set(0, 1, 0);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (rigOverlay && saved.rig !== undefined) rigOverlay.group.visible = saved.rig;
        applyWireframe(saved.wire);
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
      const boneNameSet = new Set();
      for (const b of collectRig(model).bones) {
        const bn = typeof b.name === 'string' ? b.name.trim() : '';
        if (bn) boneNameSet.add(bn);
      }
      const boneNames = [...boneNameSet];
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
        ...(boneNames.length ? { boneNames } : {}),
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
export async function drawTurntable(model, { side = 320, frames = 30, yieldMs = 12, shouldStop = null, compact = false, full = false, animation = null, animationTime = null, only = null, hide = null } = {}) {
  const { object, animations } = await loadModel(model, { full, quick: !full, compact });
  if (shouldStop?.()) {
    dispose(object);
    return null;
  }
  const stage = acquireThumbStage(side);
  try {
    stage.resize(side, side);
    stage.show(object, animations);
    return await stage.turntable({ side, frames, yieldMs, shouldStop, animation, animationTime, only, hide });
  } finally {
    releaseThumbStage();
  }
}

/** Named camera angles (azimuth, elevation in degrees) for perspective snapshots. */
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

/** Named camera angles for orthographic shots and comparisons (true level elevations on cardinal views). */
const VIEW_PRESETS_ORTHO = {
  iso: { azimuth: 38, elevation: 24 },
  front: { azimuth: 0, elevation: 0 },
  back: { azimuth: 180, elevation: 0 },
  left: { azimuth: -90, elevation: 0 },
  right: { azimuth: 90, elevation: 0 },
  top: { azimuth: 0, elevation: 89.9 },
  bottom: { azimuth: 0, elevation: -89.9 },
  'iso-back': { azimuth: -142, elevation: 24 },
};

function resolveViewSpec(v, ortho = false) {
  const table = ortho ? VIEW_PRESETS_ORTHO : VIEW_PRESETS;
  if (typeof v === 'string') {
    const key = v.trim().toLowerCase();
    const preset = table[key];
    if (!preset) throw new Error(`Unknown view "${v}". Valid views: ${Object.keys(VIEW_PRESETS).join(', ')}.`);
    return { name: key, ...preset };
  }
  if (v && typeof v === 'object') {
    const azimuth = Number(v.azimuth ?? 38);
    const elevation = Number(v.elevation ?? (ortho ? 0 : 24));
    const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim() : `az${Math.round(azimuth)}_el${Math.round(elevation)}`;
    return { name, azimuth, elevation };
  }
  return { name: 'iso', ...table.iso };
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

export function findBoneOrNode(baseObject, spec) {
  const raw = String(spec || '').trim();
  const lower = raw.toLowerCase();
  if (!lower) return null;
  const rig = collectRig(baseObject);
  const sameName = (name, want) => {
    const n = (name || '').trim().toLowerCase();
    return n === want || shortName(n) === want;
  };
  let found = rig.bones.find((b) => sameName(b.name, lower));
  if (found) return found;
  found = rig.bones.find((b) => (b.name || '').trim().toLowerCase().includes(lower));
  if (found) return found;
  let exactNode = null;
  let subNode = null;
  baseObject.traverse((o) => {
    if (exactNode) return;
    const n = (o.name || '').trim().toLowerCase();
    if (!n) return;
    if (sameName(n, lower)) exactNode = o;
    else if (!subNode && n.includes(lower)) subNode = o;
  });
  return exactNode ?? subNode;
}

/**
 * Loads and mounts additional 3D models onto `baseObject`, either in grounded character space or parented to a
 * named bone/node (with automatic bone-scale compensation so metre dimensions and offsets stay 1:1 even on cm rigs).
 * Must be called after `baseObject` is grounded and pose matrices are initialized.
 */
async function attachModelsToScene(baseObject, attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  updatePoseMatrices(baseObject);
  const attachedInfo = [];
  let worldAnchor = null;

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const { object: child } = await loadModel(att.model, { full: true });
    const label = (typeof att.name === 'string' && att.name.trim()) ? att.name.trim() : `attachment_${i + 1}`;
    const holder = new T.Group();
    holder.name = label;
    holder.add(child);

    if (Array.isArray(att.position) && att.position.length === 3) {
      holder.position.set(Number(att.position[0]) || 0, Number(att.position[1]) || 0, Number(att.position[2]) || 0);
    }
    if (Array.isArray(att.rotation) && att.rotation.length === 3) {
      const d2r = Math.PI / 180;
      holder.rotation.set(
        (Number(att.rotation[0]) || 0) * d2r,
        (Number(att.rotation[1]) || 0) * d2r,
        (Number(att.rotation[2]) || 0) * d2r,
        'XYZ',
      );
    }
    if (typeof att.scale === 'number' && Number.isFinite(att.scale) && att.scale > 0) {
      holder.scale.setScalar(att.scale);
    } else if (Array.isArray(att.scale) && att.scale.length === 3) {
      holder.scale.set(Number(att.scale[0]) || 1, Number(att.scale[1]) || 1, Number(att.scale[2]) || 1);
    }

    if (typeof att.color === 'string' && att.color.trim()) {
      const tint = new T.Color(att.color.trim());
      child.traverse((o) => {
        if (!o.isMesh || !o.material) return;
        const tintOne = (mat) => {
          if (!mat || typeof mat.clone !== 'function') return mat;
          const c = mat.clone();
          if (c.color) c.color.copy(tint);
          c.needsUpdate = true;
          return c;
        };
        o.material = Array.isArray(o.material) ? o.material.map(tintOne) : tintOne(o.material);
      });
    }

    let resolvedBone = null;
    if (typeof att.bone === 'string' && att.bone.trim()) {
      const target = findBoneOrNode(baseObject, att.bone);
      if (!target) {
        dispose(holder);
        throw new Error(`Attachment "${label}" bone "${att.bone}" not found. Available bones: ${formatBoneNames(baseObject, att.bone)}`);
      }
      resolvedBone = target.name || att.bone;
      const ws = new T.Vector3();
      target.getWorldScale(ws);
      const comp = new T.Group();
      comp.name = `${label}__boneScaleComp`;
      comp.scale.set(
        Math.abs(ws.x) > 1e-6 ? 1 / ws.x : 1,
        Math.abs(ws.y) > 1e-6 ? 1 / ws.y : 1,
        Math.abs(ws.z) > 1e-6 ? 1 / ws.z : 1,
      );
      comp.add(holder);
      target.add(comp);
    } else {
      if (!worldAnchor) {
        worldAnchor = new T.Group();
        worldAnchor.name = '__attachmentsWorldAnchor';
        const bs = baseObject.scale;
        worldAnchor.scale.set(
          Math.abs(bs.x) > 1e-6 ? 1 / bs.x : 1,
          Math.abs(bs.y) > 1e-6 ? 1 / bs.y : 1,
          Math.abs(bs.z) > 1e-6 ? 1 / bs.z : 1,
        );
        worldAnchor.position.set(
          -baseObject.position.x * worldAnchor.scale.x,
          -baseObject.position.y * worldAnchor.scale.y,
          -baseObject.position.z * worldAnchor.scale.z,
        );
        baseObject.add(worldAnchor);
      }
      worldAnchor.add(holder);
    }
    attachedInfo.push({ name: label, bone: resolvedBone });
  }
  updatePoseMatrices(baseObject);
  return attachedInfo;
}

/**
 * Renders one or more studio-lit shots of a 3D model off screen, returning data URLs, optional labeled
 * contact sheet, and geometry/rig/animation metadata. Supports optional `attachments` (extra GLBs placed in
 * scene space or parented to a named bone so they follow poses).
 */
export async function renderModelShots(model, opts = {}) {
  const width = Math.max(128, Math.min(4096, Math.round(Number(opts.width ?? opts.size ?? 1024))));
  const height = Math.max(128, Math.min(4096, Math.round(Number(opts.height ?? opts.size ?? width))));
  const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = Math.max(0.1, Math.min(1, Number(opts.quality ?? 0.92)));
  const ortho = Boolean(opts.ortho);
  const rawViews = Array.isArray(opts.views) && opts.views.length ? opts.views : ['iso'];
  const views = rawViews.map((v) => resolveViewSpec(v, ortho));
  const { object, animations } = await loadModel(model, { full: opts.full !== false });
  const stage = acquireThumbStage(Math.max(width, height));
  try {
    stage.resize(width, height);
    stage.show(object, animations);
    if (Array.isArray(opts.attachments) && opts.attachments.length) {
      await attachModelsToScene(object, opts.attachments);
    }
    const meta = stage.metadata();
    const shots = [];
    const report = {};
    const backfacePercent = {};
    for (const view of views) {
      const dataUrl = await stage.captureShot({
        width,
        height,
        azimuth: view.azimuth,
        elevation: view.elevation,
        ortho,
        margin: opts.margin ?? 0.05,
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
        highlightColor: opts.highlightColor ?? null,
        mapView: opts.mapView ?? null,
        backfaces: opts.backfaces ?? null,
        report,
      });
      if (!dataUrl) throw new Error('Model has no visible geometry to render.');
      shots.push({ view: view.name, dataUrl, width, height });
      if (report.backfaceRgb) backfacePercent[view.name] = await pixelShare(dataUrl, report.backfaceRgb);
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
    return {
      shots,
      sheet,
      meta,
      ...(report.mapView ? { mapView: report.mapView } : {}),
      ...(report.backfaceRgb ? { backfacePercent } : {}),
    };
  } finally {
    releaseThumbStage();
  }
}

/** Loads a 3D model off screen (with optional pose and attachments) and returns its metadata. */
export async function inspectModel(model, opts = {}) {
  const { object, animations } = await loadModel(model, { full: true });
  const stage = acquireThumbStage(128);
  try {
    stage.show(object, animations);
    if (Array.isArray(opts.attachments) && opts.attachments.length) {
      await attachModelsToScene(object, opts.attachments);
    }
    if (opts.animation !== undefined && opts.animation !== null && animations.length) {
      const wantBind = typeof opts.animation === 'string' && /^(none|bind)$/i.test(opts.animation.trim());
      if (wantBind) {
        bindPose(object);
        updatePoseMatrices(object);
      } else {
        const idx = resolveClipIndexInList(animations, opts.animation);
        if (idx < 0) {
          const avail = animations.map((c, i) => c.name || `Animation ${i + 1}`).slice(0, 20).join(', ');
          throw new Error(`Animation "${opts.animation}" not found. Available: ${avail}`);
        }
        stage.setClip(idx);
        stage.setPlaying(false);
        const mixer = new T.AnimationMixer(object);
        mixer.clipAction(animations[idx]).reset().play();
        if (Number.isFinite(opts.animationTime) && opts.animationTime > 0) seekClip(mixer, opts.animationTime, animations[idx].duration);
        else mixer.update(0);
        updatePoseMatrices(object);
      }
    }
    return stage.metadata();
  } finally {
    releaseThumbStage();
  }
}

/** World-space triangle soup (9 numbers per triangle) of the posed meshes accepted by `filterFn`. */
function collectPosedTriangles(model, filterFn) {
  updatePoseMatrices(model);
  const parts = [];
  let total = 0;
  const v = new T.Vector3();
  model.traverse((o) => {
    if (!o.isMesh || !o.geometry || !isEffectivelyVisible(o, model)) return;
    if (filterFn && !filterFn(o)) return;
    const pos = o.geometry.attributes?.position;
    if (!pos) return;
    const posed = new Float32Array(pos.count * 3);
    const deform = (o.isSkinnedMesh && o.skeleton) || (o.morphTargetInfluences?.length > 0);
    for (let i = 0; i < pos.count; i++) {
      if (deform && o.getVertexPosition) o.getVertexPosition(i, v);
      else v.fromBufferAttribute(pos, i);
      v.applyMatrix4(o.matrixWorld);
      posed[i * 3] = v.x;
      posed[i * 3 + 1] = v.y;
      posed[i * 3 + 2] = v.z;
    }
    const idx = o.geometry.index;
    const n = idx ? idx.count - (idx.count % 3) : pos.count - (pos.count % 3);
    const out = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const vi = idx ? idx.array[i] : i;
      out[i * 3] = posed[vi * 3];
      out[i * 3 + 1] = posed[vi * 3 + 1];
      out[i * 3 + 2] = posed[vi * 3 + 2];
    }
    parts.push(out);
    total += out.length;
  });
  const tris = new Float32Array(total);
  let off = 0;
  for (const part of parts) {
    tris.set(part, off);
    off += part.length;
  }
  return tris;
}

/**
 * Measures a posed model: distance between bones or points, size of a named mesh, girth of a mesh on a cutting
 * plane, and the smallest gap or deepest overlap between two meshes. Everything is in the model's own units
 * (metres for glTF) in grounded space: +Y up, the posed base model's lowest point at y = 0, centred on X and Z.
 * Needs no WebGL. Each result says how exact its numbers are.
 */
export async function measureModel(model, opts = {}) {
  const { object, animations } = await loadModel(model, { full: true });
  try {
    let activeAnimation = null;
    let activeTime = 0;
    const animSpec = opts.animation;
    const hasSpec = animSpec !== undefined && animSpec !== null && animSpec !== '';
    const wantBind = typeof animSpec === 'string' && /^(none|bind)$/i.test(animSpec.trim());
    if (!wantBind && animations.length > 0) {
      const idx = hasSpec ? resolveClipIndexInList(animations, animSpec) : 0;
      if (idx < 0) {
        const avail = animations.map((c, i) => c.name || `Animation ${i + 1}`).slice(0, 20).join(', ');
        throw new Error(`Animation "${animSpec}" not found. Available: ${avail}`);
      }
      const clipObj = animations[idx];
      activeAnimation = clipObj.name || `Animation ${idx + 1}`;
      activeTime = Number.isFinite(opts.animationTime) ? Math.max(0, Number(opts.animationTime)) : 0;
      const mixer = new T.AnimationMixer(object);
      mixer.clipAction(clipObj).reset().play();
      if (activeTime > 0 && (clipObj.duration || 0) > 0) seekClip(mixer, activeTime, clipObj.duration);
      else mixer.update(0);
    } else if (!wantBind && hasSpec) {
      throw new Error(`Animation "${animSpec}" requested, but this model has no animation clips.`);
    }
    updatePoseMatrices(object);
    applyMeshVisibilityFilter(object, null, opts.hide ?? null);
    const rig = collectRig(object);
    const baseBox = objectBounds(object, rig.bones);
    if (baseBox.isEmpty()) throw new Error('Model has no visible geometry to measure.');
    const c0 = baseBox.getCenter(new T.Vector3());
    object.position.sub(new T.Vector3(c0.x, baseBox.min.y, c0.z));
    updatePoseMatrices(object);
    const modelHeight = baseBox.max.y - baseBox.min.y;
    const attached = Array.isArray(opts.attachments) && opts.attachments.length
      ? await attachModelsToScene(object, opts.attachments)
      : [];
    const attachmentNames = new Set(attached.map((a) => a.name));
    const inAttachment = (o) => {
      for (let cur = o; cur && cur !== object; cur = cur.parent) if (attachmentNames.has(cur.name)) return true;
      return false;
    };

    const round = (n) => Math.round(n * 100000) / 100000;
    const vec = (p) => [round(p[0] ?? p.x), round(p[1] ?? p.y), round(p[2] ?? p.z)];
    /** Mesh filter for a name or list of names; with no name, every mesh of the base model (attachments left out). */
    const meshFilter = (spec, what) => {
      const patterns = normalizeNamePatterns(spec);
      if (!patterns.length) return (o) => !inAttachment(o);
      let any = false;
      object.traverse((o) => {
        if (o.isMesh && matchesPatterns(ancestorNames(o, object), patterns)) any = true;
      });
      if (!any) throw new Error(`No mesh matched ${what} ${JSON.stringify(spec)}. Available: ${formatAvailableNames(object, spec)}`);
      return (o) => matchesPatterns(ancestorNames(o, object), patterns);
    };
    const meshBox = (spec, what) => {
      const tris = collectPosedTriangles(object, meshFilter(spec, what));
      const box = new T.Box3();
      const p = new T.Vector3();
      for (let i = 0; i < tris.length; i += 3) box.expandByPoint(p.set(tris[i], tris[i + 1], tris[i + 2]));
      if (box.isEmpty()) throw new Error(`Mesh ${JSON.stringify(spec)} has no triangles.`);
      return { box, triangles: tris.length / 9 };
    };
    /** A point given as [x, y, z], "bone:Name", "mesh:Name" (centre of its posed box) or a bare bone or mesh name. */
    const point = (spec, what) => {
      if (Array.isArray(spec) && spec.length === 3 && spec.every((n) => Number.isFinite(Number(n)))) {
        return { p: new T.Vector3(Number(spec[0]), Number(spec[1]), Number(spec[2])), kind: 'point', name: null };
      }
      if (typeof spec !== 'string' || !spec.trim()) throw new Error(`"${what}" must be [x, y, z], "bone:Name" or "mesh:Name".`);
      const raw = spec.trim();
      const m = /^(bone|mesh|node)\s*:\s*(.+)$/i.exec(raw);
      const kind = m ? m[1].toLowerCase() : null;
      const name = m ? m[2].trim() : raw;
      if (kind !== 'mesh') {
        const bone = findBoneOrNode(object, name);
        if (bone && (kind || bone.isBone)) {
          return { p: bone.getWorldPosition(new T.Vector3()), kind: bone.isBone ? 'bone' : 'node', name: bone.name };
        }
        if (kind) {
          throw new Error(`Bone "${name}" not found for "${what}". Available bones: ${formatBoneNames(object, name)}`);
        }
      }
      const { box } = meshBox(name, `"${what}"`);
      return { p: box.getCenter(new T.Vector3()), kind: 'mesh', name };
    };

    const measureOne = (m) => {
      const type = String(m?.type || '').toLowerCase();
      if (type === 'distance') {
        const a = point(m.from, 'from');
        const b = point(m.to, 'to');
        const d = b.p.clone().sub(a.p);
        return {
          distance: round(d.length()),
          delta: vec(d),
          from: { kind: a.kind, name: a.name, position: vec(a.p) },
          to: { kind: b.kind, name: b.name, position: vec(b.p) },
          accuracy: a.kind === 'mesh' || b.kind === 'mesh'
            ? 'Exact straight line between the given points; a "mesh:" end is the centre of that mesh\'s posed bounding box, not a surface point.'
            : 'Exact straight line between the posed bone origins or given points (float precision).',
        };
      }
      if (type === 'size') {
        const { box, triangles } = meshBox(m.mesh, '"mesh"');
        const size = box.getSize(new T.Vector3());
        return {
          width: round(size.x), height: round(size.y), depth: round(size.z),
          min: vec(box.min), max: vec(box.max), center: vec(box.getCenter(new T.Vector3())),
          triangles,
          accuracy: 'Exact axis-aligned box of every posed vertex of the mesh (width = X, height = Y, depth = Z). A tilted part reads larger than its own length; measure along bones for that.',
        };
      }
      if (type === 'girth') {
        const tris = collectPosedTriangles(object, meshFilter(m.mesh, '"mesh"'));
        let origin;
        let normal = [0, 1, 0];
        let around = null;
        let plane;
        if (m.bone !== undefined && m.bone !== null) {
          const a = point(`bone:${m.bone}`, 'bone');
          const toSpec = m.to_bone ?? m.toBone;
          if (toSpec === undefined || toSpec === null) throw new Error('girth with "bone" also needs "to_bone" (the cut is square to the line between them).');
          const b = point(`bone:${toSpec}`, 'to_bone');
          const t = Number.isFinite(m.t) ? Number(m.t) : 0.5;
          const dir = b.p.clone().sub(a.p);
          if (dir.length() < 1e-9) throw new Error('girth "bone" and "to_bone" are at the same place.');
          const o = a.p.clone().addScaledVector(dir, t);
          origin = [o.x, o.y, o.z];
          normal = [dir.x, dir.y, dir.z];
          around = origin;
          plane = `square to ${a.name} -> ${b.name} at t=${t}`;
        } else {
          const frac = m.height_frac ?? m.heightFrac;
          const h = Number.isFinite(m.height) ? Number(m.height) : Number.isFinite(frac) ? Number(frac) * modelHeight : NaN;
          if (!Number.isFinite(h)) throw new Error('girth needs "height" (model units above the ground), "height_frac" (0..1) or "bone" + "to_bone".');
          origin = [0, h, 0];
          if (m.around !== undefined && m.around !== null) {
            const ap = point(m.around, 'around').p;
            around = [ap.x, h, ap.z];
          }
          plane = `level at height ${round(h)}`;
        }
        const section = crossSection(tris, origin, normal);
        const loop = pickLoop(section, origin, around);
        if (!loop) throw new Error(`The cut (${plane}) does not touch the mesh.`);
        const brief = (l) => ({
          girth: round(l.contour + l.gap), tape: round(l.tape), closed: l.closed,
          center: vec(l.center), extent: [round(l.extent[0]), round(l.extent[1])],
        });
        return {
          girth: round(loop.contour + loop.gap),
          tape: round(loop.tape),
          closed: loop.closed,
          ...(loop.closed ? {} : { gap: round(loop.gap), openEnds: loop.openEnds }),
          center: vec(loop.center),
          extent: [round(loop.extent[0]), round(loop.extent[1])],
          segments: loop.segments,
          plane,
          outlines: section.loops.length,
          ...(section.loops.length > 1 ? { otherOutlines: section.loops.filter((l) => l !== loop).slice(0, 6).map(brief) } : {}),
          accuracy: (loop.closed
            ? `Exact length of the mesh's own outline on that cut (${loop.segments} straight pieces); a smooth body is longer by well under 1%. `
            : `The outline is open (${loop.openEnds} loose ends), so the girth includes a straight closing piece of ${round(loop.gap)} and is approximate. `)
            + '"girth" follows every dent; "tape" is a tape pulled tight round it (convex hull), which is what a rigid plate has to clear.'
            + (section.loops.length > 1 ? ` The cut meets ${section.loops.length} separate outlines; this is the ${around ? 'one round the given point' : 'longest'}. Pass "around" to choose another.` : ''),
        };
      }
      if (type === 'clearance' || type === 'gap') {
        const aSpec = m.a ?? m.mesh;
        const bSpec = m.b ?? m.against ?? null;
        if (!normalizeNamePatterns(aSpec).length) throw new Error('clearance needs "a": the mesh or attachment name to check.');
        const aFilter = meshFilter(aSpec, '"a"');
        const bPatterns = normalizeNamePatterns(bSpec);
        const bNamed = bPatterns.length ? meshFilter(bSpec, '"b"') : null;
        // With no "b", A is checked against the base model, never against itself.
        const bFilter = (o) => !aFilter(o) && (bNamed ? bNamed(o) : !inAttachment(o));
        const a = collectPosedTriangles(object, aFilter);
        const b = collectPosedTriangles(object, bFilter);
        if (!a.length) throw new Error(`"a" ${JSON.stringify(aSpec)} has no triangles.`);
        if (!b.length) throw new Error('"b" has no triangles left after leaving out "a".');
        const r = meshClearance(a, b, {
          spacing: Number.isFinite(m.spacing) ? Number(m.spacing) : 0,
          maxOverlap: Number.isFinite(m.max_overlap ?? m.maxOverlap) ? Number(m.max_overlap ?? m.maxOverlap) : 0,
        });
        const pts = (pp) => (pp ? { a: vec(pp.a), b: vec(pp.b) } : null);
        return {
          overlapping: r.overlapping,
          minGap: r.minGap === null ? null : round(r.minGap),
          gapPoints: pts(r.gapPoints),
          overlapDepth: round(r.overlapDepth),
          overlapPoints: pts(r.overlapPoints),
          insidePercent: Math.round(r.insideFraction * 1000) / 10,
          bCornersInsideA: r.bCornersInsideA,
          tolerance: round(r.tolerance),
          samples: r.samples,
          spacing: round(r.spacing),
          triangles: { a: a.length / 9, b: b.length / 9 },
          ...(r.ignoredDeepSamples ? { ignoredDeepSamples: r.ignoredDeepSamples, depthLimit: round(r.depthLimit) } : {}),
          accuracy: `Sampled: ${r.samples} points on A every ${round(r.spacing)} measured to B's exact faces, then B's corners near A measured to A's exact faces. `
            + `The true smallest gap is at most ${round(r.tolerance)} smaller than "minGap" and never larger; the true deepest overlap is at most ${round(r.tolerance)} deeper than "overlapDepth". `
            + 'A point counts as inside when it lies behind B\'s nearest faces and most directions from it meet B from within; where the body is an open single-sided sheet (cape, coat hem, hair cards) "inside" is not well defined, so check a picture there.'
            + (r.insideOut.a || r.insideOut.b ? ` ${r.insideOut.a && r.insideOut.b ? 'Both meshes are' : r.insideOut.b ? 'B is' : 'A is'} saved inside-out (faces pointing inward); this was allowed for.` : '')
            + (r.ignoredDeepSamples ? ` ${r.ignoredDeepSamples} samples looked deeper than ${round(r.depthLimit)} inside and were ignored as not believable; raise "max_overlap" if the part really is that deep.` : ''),
        };
      }
      throw new Error(`Unknown measurement type "${m?.type}". Use distance, size, girth or clearance.`);
    };

    const list = Array.isArray(opts.measurements) ? opts.measurements : [];
    const results = list.map((m, i) => {
      const head = { ...(m?.label ? { label: String(m.label) } : {}), type: String(m?.type || ''), index: i };
      const t0 = performance.now();
      try {
        return { ...head, ok: true, ...measureOne(m), ms: Math.round(performance.now() - t0) };
      } catch (err) {
        return { ...head, ok: false, error: String(err?.message ?? err) };
      }
    });
    const size = objectBounds(object, rig.bones).getSize(new T.Vector3());
    let meshes = 0;
    object.traverse((o) => { if (o.isMesh) meshes++; });
    return {
      animation: activeAnimation,
      animationTime: activeAnimation ? activeTime : null,
      space: 'Model units (metres for glTF). +Y is up, the posed base model\'s lowest point is y = 0 and it is centred on X and Z.',
      bounds: { width: round(size.x), height: round(size.y), depth: round(size.z) },
      baseHeight: round(modelHeight),
      meshes,
      ...(opts.names ? collectSceneNames(object) : {}),
      attachments: attached,
      results,
    };
  } finally {
    dispose(object);
  }
}

function bytesToBase64(typed) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Puts a model into the asked pose, hides what `opts.hide` names and stands it on the ground; returns the clip's name. */
function poseToMeasure(object, animations, opts) {
  let activeAnimation = null;
  const animSpec = opts.animation;
  const hasSpec = animSpec !== undefined && animSpec !== null && animSpec !== '';
  const wantBind = typeof animSpec === 'string' && /^(none|bind)$/i.test(animSpec.trim());
  if (!wantBind && animations.length > 0) {
    const idx = hasSpec ? resolveClipIndexInList(animations, animSpec) : 0;
    if (idx < 0) {
      const avail = animations.map((c, i) => c.name || `Animation ${i + 1}`).slice(0, 20).join(', ');
      throw new Error(`Animation "${animSpec}" not found. Available: ${avail}`);
    }
    activeAnimation = animations[idx].name || `Animation ${idx + 1}`;
    const mixer = new T.AnimationMixer(object);
    mixer.clipAction(animations[idx]).reset().play();
    const t = Number.isFinite(opts.animationTime) ? Math.max(0, Number(opts.animationTime)) : 0;
    if (t > 0 && (animations[idx].duration || 0) > 0) seekClip(mixer, t, animations[idx].duration);
    else mixer.update(0);
  }
  updatePoseMatrices(object);
  applyMeshVisibilityFilter(object, null, opts.hide ?? null);
  const baseBox = objectBounds(object, collectRig(object).bones);
  if (baseBox.isEmpty()) throw new Error('Model has no visible geometry to fit to.');
  const c0 = baseBox.getCenter(new T.Vector3());
  object.position.sub(new T.Vector3(c0.x, baseBox.min.y, c0.z));
  updatePoseMatrices(object);
  return activeAnimation;
}

/**
 * Bends a plate so it follows the posed body at a set distance (see fitPlate in fit-geom.js). `opts.plate` is one
 * attachment ({ model, name, bone, position, rotation, scale }). The fitted mesh comes back in the plate's own
 * space, so the same attachment settings put it in the same place.
 */
export async function fitPlateModel(model, opts = {}) {
  const { object, animations } = await loadModel(model, { full: true });
  try {
    const activeAnimation = poseToMeasure(object, animations, opts);
    const plateName = '__fit_plate__';
    await attachModelsToScene(object, [{ ...opts.plate, name: plateName, color: null }]);
    const holder = object.getObjectByName(plateName);
    const inPlate = (o) => {
      for (let cur = o; cur && cur !== object; cur = cur.parent) if (cur === holder) return true;
      return false;
    };
    const bodyPatterns = normalizeNamePatterns(opts.body);
    const bodyFilter = (o) => !inPlate(o) && (!bodyPatterns.length || matchesPatterns(ancestorNames(o, object), bodyPatterns));
    const plate = collectPosedTriangles(object, inPlate);
    const wholeBody = collectPosedTriangles(object, bodyFilter);
    if (!plate.length) throw new Error('The plate file has no triangles.');
    if (!wholeBody.length) throw new Error(`No body mesh matched ${JSON.stringify(opts.body)}. Available: ${formatAvailableNames(object, opts.body)}`);

    // The plate's own axes in the scene, and its size along each.
    holder.updateWorldMatrix(true, false);
    const toLocal = holder.matrixWorld.clone().invert();
    const local = new T.Box3();
    const world = new T.Box3();
    const p = new T.Vector3();
    for (let i = 0; i < plate.length; i += 3) {
      world.expandByPoint(p.set(plate[i], plate[i + 1], plate[i + 2]));
      local.expandByPoint(p.applyMatrix4(toLocal));
    }
    // Only the body near the plate matters; leaving the rest out keeps a 600,000-triangle character fast.
    const margin = Math.max(world.getSize(new T.Vector3()).length(), Number(opts.reach) || 0);
    const body = cropSoup(
      wholeBody,
      [world.min.x - margin, world.min.y - margin, world.min.z - margin],
      [world.max.x + margin, world.max.y + margin, world.max.z + margin],
    );
    if (!body.length) throw new Error('The plate is not near the body. Check its position and bone.');
    const bodyBvh = buildTriBvh(body);
    const localSize = local.getSize(new T.Vector3());
    const centre = world.getCenter(new T.Vector3());
    const axisDir = (k) => new T.Vector3().setFromMatrixColumn(holder.matrixWorld, k).normalize();
    let outward;
    let outwardFrom;
    const spec = opts.outward;
    if (Array.isArray(spec) && spec.length === 3) {
      outward = new T.Vector3(Number(spec[0]), Number(spec[1]), Number(spec[2])).normalize();
      outwardFrom = 'given direction';
    } else {
      const m = typeof spec === 'string' ? /^([+-]?)([xyz])$/i.exec(spec.trim()) : null;
      if (m) {
        outward = axisDir('xyz'.indexOf(m[2].toLowerCase())).multiplyScalar(m[1] === '-' ? -1 : 1);
        outwardFrom = `plate ${m[1] || '+'}${m[2].toLowerCase()} axis`;
      } else {
        // Thinnest side of the plate, pointing away from the body that lies near it.
        const sizes = [localSize.x, localSize.y, localSize.z];
        const k = sizes.indexOf(Math.min(...sizes));
        outward = axisDir(k);
        const radius = world.getSize(new T.Vector3()).length();
        const near = new T.Vector3();
        let n = 0;
        for (let i = 0; i < body.length; i += 3) {
          const dx = body[i] - centre.x, dy = body[i + 1] - centre.y, dz = body[i + 2] - centre.z;
          if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
          near.x += body[i]; near.y += body[i + 1]; near.z += body[i + 2];
          n++;
        }
        if (n) near.multiplyScalar(1 / n);
        else {
          // A body with big faces may have no corner nearby, so ask for the nearest point of its surface.
          const hit = bodyBvh.closest(centre.x, centre.y, centre.z, radius);
          if (!hit) throw new Error('The plate is not near the body. Check its position, or pass "outward".');
          near.set(hit.q[0], hit.q[1], hit.q[2]);
        }
        const sign = centre.clone().sub(near).dot(outward) >= 0 ? 1 : -1;
        outward.multiplyScalar(sign);
        outwardFrom = `auto: plate ${sign < 0 ? '-' : '+'}${'xyz'[k]} axis (its thinnest side), away from the body`;
      }
    }
    const dir = [outward.x, outward.y, outward.z];
    const offset = Number.isFinite(opts.offset) ? Math.max(0, Number(opts.offset)) : 0.005;
    const fit = fitPlate(plate, body, {
      bvh: bodyBvh,
      outward: dir,
      offset,
      curve: opts.curve,
      smooth: opts.smooth,
      grid: opts.grid,
      maxEdge: opts.maxEdge,
      keepSize: opts.keepSize,
      reach: opts.reach,
    });
    // Check the result against the real body surface and lift it if a detail between samples still comes too close.
    const span = Math.max(fit.stats.footprint[0], fit.stats.footprint[1]);
    let check = null;
    let lifted = 0;
    for (let pass = 0; pass < 5; pass++) {
      check = checkFit(fit.mesh, dir, bodyBvh, { spacing: span / 100, reach: fit.stats.reach });
      if (!check.overlapping && check.minGap === null) break;
      // Too close: lift a little more than the shortfall. Too far (the tightest spot lay outside the bent plate):
      // lower by the surplus, which can never overshoot because a shift moves no point's distance by more than itself.
      const short = check.overlapping ? offset + check.overlapDepth : offset - check.minGap;
      if (Math.abs(short) <= offset * 0.03 + 1e-6 || pass === 4) break;
      const shift = short > 0 ? short * 1.02 : short;
      liftMesh(fit.mesh, dir, shift);
      lifted += shift;
    }
    const out = new Float32Array(fit.mesh.positions.length);
    for (let i = 0; i < out.length; i += 3) {
      p.set(fit.mesh.positions[i], fit.mesh.positions[i + 1], fit.mesh.positions[i + 2]).applyMatrix4(toLocal);
      out[i] = p.x; out[i + 1] = p.y; out[i + 2] = p.z;
    }
    let colour = null;
    holder.traverse((o) => {
      if (colour || !o.isMesh) return;
      const mat = [o.material].flat()[0];
      if (mat?.color) colour = { color: [mat.color.r, mat.color.g, mat.color.b], metallic: mat.metalness ?? 0, roughness: mat.roughness ?? 0.6 };
    });
    const round = (n) => Math.round(n * 100000) / 100000;
    const st = fit.stats;
    return {
      positions: bytesToBase64(out),
      indices: bytesToBase64(fit.mesh.indices),
      material: colour,
      animation: activeAnimation,
      outward: { direction: [round(dir[0]), round(dir[1]), round(dir[2])], from: outwardFrom },
      stats: {
        curve: st.curve,
        offset: round(offset),
        thickness: round(st.thickness),
        footprint: [round(st.footprint[0]), round(st.footprint[1])],
        coveragePercent: Math.round(st.coverage * 100),
        standOff: { mean: round(Math.max(0, st.standOff.mean + lifted)), max: round(Math.max(0, st.standOff.max + lifted)) },
        steepestDegrees: Math.round(st.steepest * 10) / 10,
        tightestBendRadius: st.tightestRadius === null ? null : round(st.tightestRadius),
        sizeKept: st.sizeKept,
        triangles: st.triangles,
        vertices: st.vertices,
        watertightBefore: st.watertightBefore,
        watertight: st.watertight,
        selfOverlapRisk: st.selfOverlapRisk,
        liftedAfterCheck: round(lifted),
      },
      check: {
        overlapping: check.overlapping,
        minGap: check.minGap === null ? null : round(check.minGap),
        overlapDepth: round(check.overlapDepth),
        tolerance: round(check.tolerance),
      },
    };
  } finally {
    dispose(object);
  }
}

const WORLD_WAYS = { front: [0, 0, 1], back: [0, 0, -1], left: [1, 0, 0], right: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0] };

/** A point or direction given as [x, y, z]. */
function asVector(v, field) {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => Number.isFinite(Number(n)))) throw new Error(`"${field}" must be [x, y, z].`);
  return new T.Vector3(Number(v[0]), Number(v[1]), Number(v[2]));
}

/**
 * Posed triangles of the meshes that pass `filterFn` and hang on one of `bones`: skinned ones by the bone that moves a
 * corner most, others by the bone they are parented to. World space, 9 numbers per triangle. `spans(a, b, c)` marks
 * long triangles that bridge much of the limb: on a coarse body a corner that moves partly with the limb is enough.
 */
function collectBoneTriangles(model, filterFn, bones, boneSet, spans) {
  const out = [];
  const v = new T.Vector3();
  model.traverse((o) => {
    if (!o.isMesh || !isEffectivelyVisible(o, model) || !filterFn(o)) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    const { skinIndex, skinWeight } = o.geometry.attributes;
    let owns;
    let partly = () => false;
    if (o.isSkinnedMesh && o.skeleton && skinIndex && skinWeight) {
      const mine = o.skeleton.bones.map((b) => bones.has(b));
      owns = (i) => {
        let best = -1;
        let most = 0;
        for (let k = 0; k < 4; k++) {
          const w = skinWeight.getComponent(i, k);
          if (w > most) { most = w; best = skinIndex.getComponent(i, k); }
        }
        return best >= 0 && mine[best];
      };
      partly = (i) => {
        let sum = 0;
        for (let k = 0; k < 4; k++) if (mine[skinIndex.getComponent(i, k)]) sum += skinWeight.getComponent(i, k);
        return sum >= 0.2;
      };
    } else {
      let holder = o;
      while (holder && !boneSet.has(holder)) holder = holder.parent;
      if (!holder || !bones.has(holder)) return;
      owns = () => true;
    }
    const idx = o.geometry.index;
    const n = idx ? idx.count : pos.count;
    const deform = (o.isSkinnedMesh && o.skeleton) || (o.morphTargetInfluences?.length > 0);
    for (let t = 0; t + 2 < n; t += 3) {
      const c = [t, t + 1, t + 2].map((i) => (idx ? idx.getX(i) : i));
      const mine = c.some(owns);
      if (!mine && !c.some(partly)) continue;
      const p = [];
      for (const i of c) {
        if (deform && o.getVertexPosition) o.getVertexPosition(i, v);
        else v.fromBufferAttribute(pos, i);
        v.applyMatrix4(o.matrixWorld);
        p.push(v.x, v.y, v.z);
      }
      if (mine || spans(p)) out.push(...p);
    }
  });
  return Float32Array.from(out);
}

/**
 * Fits a shell of flat facets round a limb of the posed body (see wrap-geom.js). Gives the shell's outlines in limb
 * space, where that space sits (as an attachment: bone, position, rotation), and how far the shell stands off.
 */
export async function wrapLimbModel(model, opts = {}) {
  const { object, animations } = await loadModel(model, { full: true });
  try {
    const activeAnimation = poseToMeasure(object, animations, opts);
    const rig = collectRig(object);
    const findBone = (spec, field) => {
      const found = findBoneOrNode(object, spec);
      if (!found) throw new Error(`"${field}": bone "${spec}" not found. Available bones: ${formatBoneNames(object, spec)}`);
      return found;
    };
    const bone = opts.bone ? findBone(opts.bone, 'bone') : null;
    if (!bone && !opts.from) throw new Error('Give "bone" (the limb\'s bone) or "from" and "to" (two points of its centre line).');
    const from = opts.from ? asVector(opts.from, 'from') : bone.getWorldPosition(new T.Vector3());
    let toBone = opts.toBone ? findBone(opts.toBone, 'to_bone') : null;
    let to;
    if (opts.to) to = asVector(opts.to, 'to');
    else {
      if (!toBone && bone) {
        let far = 0;
        for (const child of bone.children) {
          if (!rig.boneSet.has(child)) continue;
          const d = child.getWorldPosition(new T.Vector3()).distanceTo(from);
          if (d > far) { far = d; toBone = child; }
        }
      }
      if (!toBone) throw new Error(bone ? `Bone "${bone.name}" has no child bone to end at. Give "to_bone" or "to".` : 'Give "to" as well: the other end of the centre line.');
      to = toBone.getWorldPosition(new T.Vector3());
    }
    const length = to.distanceTo(from);
    if (!(length > 1e-9)) throw new Error('The centre line has no length: its two ends are the same point.');
    const axis = to.clone().sub(from).normalize();

    // Which way the middle of the plate faces, square to the centre line.
    const way = opts.facing ?? 'front';
    if (typeof way === 'string' && !WORLD_WAYS[way]) throw new Error(`"facing" must be ${Object.keys(WORLD_WAYS).join(', ')} or [x, y, z].`);
    const facing = typeof way === 'string' ? new T.Vector3(...WORLD_WAYS[way]) : asVector(way, 'facing');
    facing.normalize().addScaledVector(axis, -facing.dot(axis));
    if (facing.length() < 0.05) throw new Error('"facing" points along the limb. Choose a direction square to it.');
    facing.normalize();
    const side = axis.clone().cross(facing);

    // The bones whose surface belongs to this limb: the bone itself and those along the line, such as twist bones.
    const notes = [];
    let bones = null;
    if (opts.bones?.length) bones = new Set(opts.bones.map((b) => findBone(b, 'bones')));
    else if (bone && rig.boneSet.has(bone)) {
      bones = new Set([bone]);
      const visit = (b) => {
        for (const child of b.children) {
          if (!rig.boneSet.has(child) || child === toBone) continue;
          const d = child.getWorldPosition(new T.Vector3()).sub(from);
          const s = d.dot(axis);
          if (s > -0.02 * length && s < 0.98 * length && d.addScaledVector(axis, -s).length() < 0.15 * length) {
            bones.add(child);
            visit(child);
          }
        }
      };
      visit(bone);
    }
    const bodyPatterns = normalizeNamePatterns(opts.body);
    const bodyFilter = (o) => !bodyPatterns.length || matchesPatterns(ancestorNames(o, object), bodyPatterns);
    const start = (opts.start ?? 0.1) * length;
    const end = (opts.end ?? 0.9) * length;
    const alongOf = (p, i) => (p[i] - from.x) * axis.x + (p[i + 1] - from.y) * axis.y + (p[i + 2] - from.z) * axis.z;
    const spans = (p) => {
      const s = [alongOf(p, 0), alongOf(p, 3), alongOf(p, 6)];
      return Math.min(end, Math.max(...s)) - Math.max(start, Math.min(...s)) > (end - start) * 0.3;
    };
    let world = bones ? collectBoneTriangles(object, bodyFilter, bones, rig.boneSet, spans) : null;
    if (!world?.length) {
      if (bones) notes.push('No surface is tied to this bone, so everything near the line was used.');
      bones = null;
      world = collectPosedTriangles(object, bodyFilter);
    }
    if (!world.length) throw new Error(`No body mesh matched ${JSON.stringify(opts.body)}. Available: ${formatAvailableNames(object, opts.body)}`);

    // Limb space: u = facing, v = side, s = along the line from its start.
    const reach = Number.isFinite(opts.reach) ? Number(opts.reach) : Infinity;
    let near = [];
    const p = new T.Vector3();
    for (let t = 0; t < world.length; t += 9) {
      const tri = [];
      let close = false;
      for (let i = 0; i < 9; i += 3) {
        p.set(world[t + i], world[t + i + 1], world[t + i + 2]).sub(from);
        const u = p.dot(facing);
        const v = p.dot(side);
        close ||= Math.hypot(u, v) <= reach;
        tri.push(u, v, p.dot(axis));
      }
      if (close) near.push(...tri);
    }
    if (!bones && near.length && !Number.isFinite(opts.reach)) {
      near = aroundLine(near, start, end);
      if (!near) throw new Error('No surface runs round this line, so it is not clear what the limb is. Check "from" and "to", or give "reach": everything nearer than that to the line then counts.');
    }
    if (!near.length) throw new Error('No body surface lies near this line. Check "bone", "from" and "to", or raise "reach".');
    const body = Float64Array.from(near);

    const arc = Array.isArray(opts.arc) ? opts.arc.map(Number) : [-(opts.arc ?? 180) / 2, (opts.arc ?? 180) / 2];
    if (!(arc[1] > arc[0]) || arc[1] - arc[0] > 360) throw new Error('"arc" must be up to 360 degrees, or [from, to] with from < to.');
    const wanted = opts.rowAt?.length ? opts.rowAt.map((f) => f * length) : null;
    const inner = opts.gap;
    const outer = opts.gap + opts.thickness;
    let rows = wanted ? wanted.length + 1 : opts.rows ?? 2;
    let shell = null;
    for (; rows >= 1 && !shell; rows--) {
      const stations = wanted && rows === wanted.length + 1
        ? [start, ...wanted, end]
        : Array.from({ length: rows + 1 }, (_, i) => start + ((end - start) * i) / rows);
      // Narrow facets can vanish when the shell moves out; wider ones then cost a little tightness.
      for (const open of [0.01, 0.025, 0.05]) {
        const fit = fitShell(body, { stations, facets: opts.facets, angles: opts.facetAngles, open, beyond: inner });
        for (const part of [0.01, 0.001]) {
          const over = (end - start) * part;
          const rings = [inner, outer].map((d) => shellRings(fit.angles, stations, fit.rows, d, over));
          if (rings.every(Boolean)) { shell = { ...fit, stations, inner: rings[0], outer: rings[1] }; break; }
        }
        if (shell) break;
      }
    }
    if (!shell) throw new Error('No shell with this gap and thickness fits here. Use fewer facets, a thinner plate, or a shorter stretch of the limb.');
    if (shell.stations.length - 1 < (wanted ? wanted.length + 1 : opts.rows ?? 2)) {
      notes.push(`Only ${shell.stations.length - 1} row(s) of facets fit: with more, the creases of the outer face would cross.`);
    }

    // How far the inner face stands from the body, on the part that is kept.
    const samples = shellSamples(shell.angles, shell.stations, shell.rows, inner, arc);
    const bvh = buildTriBvh(Float32Array.from(body, (x, i) => (i % 3 === 0 ? x - shell.centre[0] : i % 3 === 1 ? x - shell.centre[1] : x)));
    let sum = 0;
    let most = 0;
    let least = Infinity;
    let count = 0;
    for (let i = 0; i < samples.length; i += 3) {
      const hit = bvh.closest(samples[i], samples[i + 1], samples[i + 2], length * 4);
      if (!hit) continue;
      sum += hit.d;
      most = Math.max(most, hit.d);
      least = Math.min(least, hit.d);
      count++;
    }

    // The plate's own axes: x to the side, y along the limb, z the way it faces; its origin on the shifted line.
    const origin = from.clone().addScaledVector(facing, shell.centre[0]).addScaledVector(side, shell.centre[1]);
    const frame = new T.Matrix4().makeBasis(side, axis, facing).setPosition(origin);
    if (bone) {
      const ws = bone.getWorldScale(new T.Vector3());
      const holder = bone.matrixWorld.clone().multiply(new T.Matrix4().makeScale(1 / (Math.abs(ws.x) || 1), 1 / (Math.abs(ws.y) || 1), 1 / (Math.abs(ws.z) || 1)));
      frame.premultiply(holder.invert());
    }
    const position = new T.Vector3();
    const turn = new T.Quaternion();
    const scale = new T.Vector3();
    frame.decompose(position, turn, scale);
    if ([scale.x, scale.y, scale.z].some((k) => Math.abs(k - 1) > 1e-3)) throw new Error(`Bone "${bone?.name}" is mirrored or stretched unevenly, so a plate can't be fixed to it. Give "from" and "to" instead of "bone".`);
    const holderNode = new T.Group();
    holderNode.quaternion.copy(turn);
    const euler = holderNode.rotation;
    const ray = (a) => {
      const r = (a * Math.PI) / 180;
      return facing.clone().multiplyScalar(Math.cos(r)).addScaledVector(side, Math.sin(r)).toArray().map((x) => Math.round(x * 1000) / 1000);
    };
    return {
      animation: activeAnimation,
      attachment: {
        ...(bone ? { bone: bone.name } : {}),
        position: position.toArray(),
        rotation: [euler.x, euler.y, euler.z].map((a) => (a * 180) / Math.PI),
      },
      line: { from: from.toArray(), to: to.toArray(), length, ...(bone ? { bone: bone.name } : {}), ...(toBone && !opts.to ? { toBone: toBone.name } : {}) },
      bones: bones ? [...bones].map((b) => b.name) : null,
      start, end, arc,
      arcDirections: { from: ray(arc[0]), middle: ray((arc[0] + arc[1]) / 2), to: ray(arc[1]) },
      facing: facing.toArray(),
      side: side.toArray(),
      axis: axis.toArray(),
      angles: shell.angles,
      stations: shell.stations,
      inner: shell.inner,
      outer: shell.outer,
      radius: Math.max(...shell.outer.flatMap((r) => r.points.map((q) => Math.hypot(q[0], q[1])))),
      standOff: count ? { least, mean: sum / count, most } : null,
      notes,
    };
  } finally {
    dispose(object);
  }
}

function parseHexRgb(hex, fallback = [56, 232, 255]) {
  if (typeof hex !== 'string') return fallback;
  const s = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16)];
  }
  if (/^[0-9a-f]{6}$/i.test(s)) {
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }
  return fallback;
}

/**
 * Extracts a crisp pixel-exact silhouette outline canvas (colored contour + 1px dark halo) from a transparent-background shot.
 */
async function extractSilhouetteOutline(transparentDataUrl, color = '#38e8ff', lineWidth = 2) {
  const img = await loadImage(transparentDataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const sctx = srcCanvas.getContext('2d');
  sctx.drawImage(img, 0, 0, w, h);
  const src = sctx.getImageData(0, 0, w, h).data;
  const solid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (src[i * 4 + 3] >= 64) solid[i] = 1;
  }
  const edge = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (!solid[idx]) continue;
      if (x === 0 || x === w - 1 || y === 0 || y === h - 1
        || !solid[idx - 1] || !solid[idx + 1] || !solid[idx - w] || !solid[idx + w]) {
        edge[idx] = 1;
      }
    }
  }
  const r = Math.max(1, Math.min(5, Math.round(Number(lineWidth) || 2)));
  const haloR = r + 1;
  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const octx = outCanvas.getContext('2d');
  const outImg = octx.createImageData(w, h);
  const dst = outImg.data;
  const [cr, cg, cb] = parseHexRgb(color, [56, 232, 255]);
  const r2 = r * r;
  const haloR2 = haloR * haloR;

  // Pass 1: dark halo for contrast against light materials.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!edge[row + x]) continue;
      const y0 = Math.max(0, y - haloR);
      const y1 = Math.min(h - 1, y + haloR);
      const x0 = Math.max(0, x - haloR);
      const x1 = Math.min(w - 1, x + haloR);
      for (let yy = y0; yy <= y1; yy++) {
        const dy2 = (yy - y) * (yy - y);
        const drow = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          const d2 = dy2 + (xx - x) * (xx - x);
          if (d2 <= haloR2) {
            const p = (drow + xx) * 4;
            if (dst[p + 3] < 140) {
              dst[p] = 8;
              dst[p + 1] = 10;
              dst[p + 2] = 14;
              dst[p + 3] = 150;
            }
          }
        }
      }
    }
  }
  // Pass 2: crisp colored contour on top.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!edge[row + x]) continue;
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      for (let yy = y0; yy <= y1; yy++) {
        const dy2 = (yy - y) * (yy - y);
        const drow = yy * w;
        for (let xx = x0; xx <= x1; xx++) {
          const d2 = dy2 + (xx - x) * (xx - x);
          if (d2 <= r2) {
            const p = (drow + xx) * 4;
            dst[p] = cr;
            dst[p + 1] = cg;
            dst[p + 2] = cb;
            dst[p + 3] = 240;
          }
        }
      }
    }
  }
  octx.putImageData(outImg, 0, 0);
  return outCanvas;
}

function pickHeightTicks(maxHeight) {
  const h = Math.max(maxHeight, 1e-4);
  const raw = h / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  let step;
  if (norm <= 1.2) step = 1 * mag;
  else if (norm <= 2.2) step = 2 * mag;
  else if (norm <= 3.0) step = 2.5 * mag;
  else if (norm <= 6.0) step = 5 * mag;
  else step = 10 * mag;
  const ticks = [];
  for (let v = step; v <= h + step * 0.25; v += step) {
    const rounded = Math.round(v * 10000) / 10000;
    if (rounded <= h * 1.08) ticks.push(rounded);
  }
  return ticks;
}

function formatMeasure(val, unit = 'm') {
  const abs = Math.abs(val);
  const decimals = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const txt = val.toFixed(decimals);
  return unit ? `${txt} ${unit}` : txt;
}

export function resolveClipIndexInList(clips, spec) {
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
}

function resolveCompareIndex(entries, ref, fallbackIdx) {
  if (ref === undefined || ref === null || ref === '') return fallbackIdx;
  if (typeof ref === 'number' && Number.isInteger(ref)) {
    if (ref < 0 || ref >= entries.length) throw new Error(`outline_overlay index ${ref} out of range (0..${entries.length - 1}).`);
    return ref;
  }
  const s = String(ref).trim().toLowerCase();
  const exact = entries.findIndex((e) => e.label.toLowerCase() === s);
  if (exact >= 0) return exact;
  const sub = entries.findIndex((e) => e.label.toLowerCase().includes(s));
  if (sub >= 0) return sub;
  throw new Error(`outline_overlay reference "${ref}" did not match any model label (${entries.map((e) => e.label).join(', ')}).`);
}

/**
 * Loads one model for a comparison: scaled, posed (`animation`, `animationTime`), filtered (`only`, `hide`), standing
 * on the ground at y = 0 centred on X and Z, with its `attachments` in place. The caller disposes `object`.
 */
async function loadPosedModel(entry) {
  const { object, animations } = await loadModel(entry.model, { full: true });
  try {
    const scale = Number.isFinite(entry.scale) && entry.scale > 0 ? Number(entry.scale) : 1;
    if (scale !== 1) object.scale.multiplyScalar(scale);

    let activeAnimation = null;
    let activeTime = 0;
    const animSpec = entry.animation;
    const wantBind = typeof animSpec === 'string' && /^(none|bind)$/i.test(animSpec.trim());
    if (!wantBind && animations.length > 0) {
      const mixer = new T.AnimationMixer(object);
      let idx = 0;
      if (animSpec !== undefined && animSpec !== null && animSpec !== '') {
        idx = resolveClipIndexInList(animations, animSpec);
        if (idx < 0) {
          const avail = animations.map((c, i) => c.name || `Animation ${i + 1}`).slice(0, 20).join(', ');
          throw new Error(`Animation "${animSpec}" not found in "${entry.label}". Available: ${avail}`);
        }
      }
      const clipObj = animations[idx];
      activeAnimation = clipObj.name || `Animation ${idx + 1}`;
      const dur = clipObj.duration || 0;
      const t = Number.isFinite(entry.animationTime) ? Math.max(0, Number(entry.animationTime)) : 0;
      activeTime = t;
      mixer.clipAction(clipObj).reset().play();
      if (t > 0 && dur > 0) seekClip(mixer, t, dur);
      else mixer.update(0);
    } else if (!wantBind && animSpec !== undefined && animSpec !== null && animSpec !== '') {
      throw new Error(`Animation "${animSpec}" requested for "${entry.label}", but this model has no animation clips.`);
    }

    updatePoseMatrices(object);
    applyMeshVisibilityFilter(object, entry.only ?? null, entry.hide ?? null);
    const rig = collectRig(object);
    const box = objectBounds(object, rig.bones);
    if (box.isEmpty()) throw new Error(`Model "${entry.label}" has no visible geometry to render.`);
    const center = box.getCenter(new T.Vector3());
    // Ground feet at Y = 0 and center horizontally on X/Z.
    object.position.sub(new T.Vector3(center.x, box.min.y, center.z));
    updatePoseMatrices(object);
    if (Array.isArray(entry.attachments) && entry.attachments.length) {
      await attachModelsToScene(object, entry.attachments);
    }
    return { object, rig, scale, activeAnimation, activeTime };
  } catch (err) {
    dispose(object);
    throw err;
  }
}

/**
 * The posed model as one solid shape seen from `view`, `rows` pixels tall from its lowest to its highest point.
 * Every surface counts from both sides and glass counts as solid; cut-out textures (hair cards) keep their holes.
 * Returns the picture's pixels, the length of one pixel in model units, and where the model's middle (x = z = 0) is.
 */
export async function modelSilhouette(entry, { view = 'front', rows = 1000 } = {}) {
  const spec = resolveViewSpec(view, true);
  const { object, rig, scale, activeAnimation, activeTime } = await loadPosedModel(entry);
  const stage = acquireThumbStage(rows);
  try {
    const basis = viewBasis(spec.azimuth, spec.elevation);
    const box = objectBounds(object, rig.bones);
    const pts = sampleModelWorldPoints(object, { maxPoints: 5_000_000 });
    const seen = pts.count > 0 ? projectPointsToView(pts.coords, pts.count, basis) : projectPointsToView(boxToCoords(box), 8, basis);
    if (Math.abs(spec.elevation) < 1e-6) {
      seen.minV = box.min.y;
      seen.maxV = box.max.y;
    }
    const tall = seen.maxV - seen.minV;
    if (!(tall > 1e-9)) throw new Error('The model is flat seen from this view, so it has no height to compare.');
    const unit = tall / rows;
    // Two empty columns on each side, with the model's left edge exactly on a pixel's edge.
    const width = Math.ceil((seen.maxU - seen.minU) / unit - 1e-3) + 4;
    const midU = seen.minU + (width / 2 - 2) * unit;
    const most = Math.min(8192, stage.renderer.capabilities.maxTextureSize);
    if (width > most) throw new Error(`Seen from this view the model is ${Math.round(width / rows)} times as wide as it is tall, too wide to compare by height. Hide what sticks out, or use a smaller "height".`);
    const materials = new Set();
    object.traverse((o) => { if (o.isMesh) for (const m of [o.material].flat()) if (m) materials.add(m); });
    for (const m of materials) {
      m.side = T.DoubleSide;
      if (m.transparent && !m.map && !m.alphaMap && m.opacity > 0.02) {
        m.transparent = false;
        m.opacity = 1;
      }
      if ('transmission' in m) m.transmission = 0;
      m.needsUpdate = true;
    }
    stage.setPreparedModel(object, rig);
    let url;
    const deep = seen.maxW - seen.minW;
    try {
      url = stage.renderWithCamera({
        width, height: rows, basis, orthoHalfH: tall / 2,
        center: new T.Vector3()
          .addScaledVector(basis.right, midU)
          .addScaledVector(basis.up, (seen.minV + seen.maxV) / 2)
          .addScaledVector(basis.dir, (seen.minW + seen.maxW) / 2),
        distance: deep + tall, near: tall / 100, far: 2 * deep + 2 * tall,
        background: 'transparent',
      });
    } finally {
      stage.detachPreparedModel();
    }
    const size = box.getSize(new T.Vector3());
    const round4 = (n) => Math.round(n * 10000) / 10000;
    return {
      url, width, height: rows, unit,
      middle: width / 2 - midU / unit,
      /** Height of the lowest row; 0 is the ground on level views. */
      bottom: seen.minV,
      view: spec,
      summary: {
        scale,
        bounds: { width: round4(size.x), height: round4(size.y), depth: round4(size.z) },
        animation: activeAnimation,
        animationTime: activeAnimation ? round4(activeTime) : null,
      },
    };
  } finally {
    releaseThumbStage();
    dispose(object);
  }
}

/**
 * Compares 2+ 3D models side-by-side from the same views using one shared orthographic camera scale,
 * feet aligned on a single ground line, per-model poses/filters/labels, optional silhouette outline overlay,
 * and optional metric height lines.
 */
export async function compareModels(entries, opts = {}) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new Error('compareModels requires at least 2 models.');
  }
  const panelW = Math.max(128, Math.min(2048, Math.round(Number(opts.width ?? 512))));
  const panelH = Math.max(128, Math.min(2048, Math.round(Number(opts.height ?? 768))));
  const aspect = panelW / panelH;
  const ortho = opts.ortho !== false;
  const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = Math.max(0.1, Math.min(1, Number(opts.quality ?? 0.92)));
  const margin = Math.max(0.02, Math.min(0.35, Number.isFinite(opts.margin) ? Number(opts.margin) : 0.06));
  const groundLine = opts.groundLine !== false;
  const labels = opts.labels !== false;
  const unit = typeof opts.unit === 'string' ? opts.unit.trim() : 'm';
  const rawViews = Array.isArray(opts.views) && opts.views.length ? opts.views : ['front'];
  const views = rawViews.map((v) => resolveViewSpec(v, ortho));
  const bases = views.map((v) => viewBasis(v.azimuth, v.elevation));

  // Resolve outline overlay configuration.
  let overlayCfg = null;
  if (opts.outlineOverlay) {
    const raw = typeof opts.outlineOverlay === 'object' ? opts.outlineOverlay : {};
    const srcIdx = resolveCompareIndex(entries, raw.source, 0);
    let targetIdxs;
    if (raw.target === 'all') {
      targetIdxs = entries.map((_, i) => i).filter((i) => i !== srcIdx);
    } else if (Array.isArray(raw.target)) {
      targetIdxs = raw.target.map((t) => resolveCompareIndex(entries, t, -1)).filter((i) => i >= 0 && i !== srcIdx);
    } else if (raw.target !== undefined && raw.target !== null) {
      targetIdxs = [resolveCompareIndex(entries, raw.target, srcIdx === 0 ? 1 : 0)];
    } else {
      targetIdxs = entries.length === 2
        ? [srcIdx === 0 ? 1 : 0]
        : entries.map((_, i) => i).filter((i) => i !== srcIdx);
    }
    overlayCfg = {
      source: srcIdx,
      targets: [...new Set(targetIdxs)],
      color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : '#38e8ff',
      width: Math.max(1, Math.min(5, Math.round(Number(raw.width ?? 2)))),
    };
  }

  const totalBytes = entries.reduce((acc, e) => acc + (Number(e.model?.size) || 0), 0);
  const streaming = entries.length > 2 && totalBytes > 120 * 1024 * 1024;

  const prepareEntry = async (entry) => {
    const { object, rig, scale, activeAnimation, activeTime } = await loadPosedModel(entry);
    const groundedBox = objectBounds(object, rig.bones);
    const gSize = groundedBox.getSize(new T.Vector3());
    const pts = sampleModelWorldPoints(object, { maxPoints: 100_000 });
    const projections = bases.map((basis, vi) => {
      const pr = pts.count > 0
        ? projectPointsToView(pts.coords, pts.count, basis)
        : projectPointsToView(boxToCoords(groundedBox), 8, basis);
      // On level views, anchor vertical min/max to exact posed AABB so strided sampling never misses feet or crown.
      if (Math.abs(views[vi].elevation) < 1) {
        pr.minV = Math.min(pr.minV, groundedBox.min.y);
        pr.maxV = Math.max(pr.maxV, groundedBox.max.y);
      }
      return pr;
    });

    let triangles = 0;
    object.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      const pos = o.geometry.attributes?.position;
      if (o.geometry.index) triangles += Math.floor(o.geometry.index.count / 3);
      else if (pos) triangles += Math.floor(pos.count / 3);
    });
    const round4 = (n) => Math.round(n * 10000) / 10000;
    const summary = {
      label: entry.label,
      scale,
      bounds: { width: round4(gSize.x), height: round4(gSize.y), depth: round4(gSize.z) },
      animation: activeAnimation,
      animationTime: activeAnimation ? round4(activeTime) : null,
      boneCount: rig.bones.length,
      triangles,
    };
    return { object, rig, groundedBox, projections, summary };
  };

  const prepared = [];
  const loadedObjects = [];
  const stage = acquireThumbStage(Math.max(panelW, panelH));
  try {
    for (let i = 0; i < entries.length; i++) {
      const p = await prepareEntry(entries[i]);
      if (streaming) {
        prepared.push({ projections: p.projections, summary: p.summary, groundedBox: p.groundedBox, object: null, rig: null });
        dispose(p.object);
      } else {
        prepared.push(p);
        loadedObjects.push(p.object);
      }
    }

    // Compute shared camera framing per view (and unify scale across all level views!).
    const padScale = 1 / (1 - 2 * margin);
    const viewCameras = views.map((v, vi) => {
      let sharedMinV = Infinity;
      let sharedMaxV = -Infinity;
      let sharedMaxHalfU = 0;
      let sharedMaxHalfW = 0;
      for (const p of prepared) {
        const pr = p.projections[vi];
        if (pr.minV < sharedMinV) sharedMinV = pr.minV;
        if (pr.maxV > sharedMaxV) sharedMaxV = pr.maxV;
        const hu = (pr.maxU - pr.minU) * 0.5;
        if (hu > sharedMaxHalfU) sharedMaxHalfU = hu;
        const hw = (pr.maxW - pr.minW) * 0.5;
        if (hw > sharedMaxHalfW) sharedMaxHalfW = hw;
      }
      const halfV = Math.max((sharedMaxV - sharedMinV) * 0.5, 1e-4);
      const halfU = Math.max(sharedMaxHalfU, 1e-4);
      const orthoHalfH = Math.max(halfV, halfU / aspect) * padScale;
      const isLevel = Math.abs(v.elevation) < 1;
      // On level views, keep feet anchored cleanly at the bottom margin even when width-limited (e.g. long rifles).
      const camV = isLevel
        ? sharedMinV + orthoHalfH * (1 - 2 * margin)
        : (sharedMinV + sharedMaxV) * 0.5;
      return { isLevel, sharedMinV, sharedMaxV, halfU, halfW: Math.max(sharedMaxHalfW, 1e-4), orthoHalfH, camV };
    });

    // Unify scale & vertical anchor across all level views so Front/Right/Back/Left align identically.
    const levelCams = viewCameras.filter((c) => c.isLevel);
    if (levelCams.length > 0) {
      const globalOrthoHalfH = Math.max(...levelCams.map((c) => c.orthoHalfH));
      const globalMinV = Math.min(...levelCams.map((c) => c.sharedMinV));
      const globalCamV = globalMinV + globalOrthoHalfH * (1 - 2 * margin);
      for (const c of levelCams) {
        c.orthoHalfH = globalOrthoHalfH;
        c.camV = globalCamV;
      }
    }

    // Render all (model, view) panels and optional silhouette outlines.
    const panels = Array.from({ length: views.length }, () => new Array(entries.length));
    const outlines = new Array(views.length).fill(null);

    const renderEntryPanels = async (mi, p) => {
      const entry = entries[mi];
      stage.setPreparedModel(p.object, p.rig);
      try {
        for (let vi = 0; vi < views.length; vi++) {
          const vc = viewCameras[vi];
          const basis = bases[vi];
          const pr = p.projections[vi];
          const uMid = (pr.minU + pr.maxU) * 0.5;
          const wMid = (pr.minW + pr.maxW) * 0.5;
          const center = new T.Vector3()
            .addScaledVector(basis.right, uMid)
            .addScaledVector(basis.up, vc.camV)
            .addScaledVector(basis.dir, wMid);
          const fovRad = (40 * Math.PI) / 180;
          const dist = ortho
            ? Math.max(vc.halfW * 2 + 10, vc.orthoHalfH * 4)
            : vc.halfW + vc.orthoHalfH / Math.tan(fovRad / 2);
          const shotUrl = stage.renderWithCamera({
            width: panelW,
            height: panelH,
            ortho,
            center,
            basis,
            orthoHalfH: vc.orthoHalfH,
            distance: dist,
            near: ortho ? 0.01 : Math.max(dist / 200, 1e-4),
            far: dist + vc.halfW * 4 + 20,
            format: 'png',
            wireframe: !!opts.wireframe,
            rig: !!opts.rig,
            grid: !!opts.grid,
            background: opts.background ?? null,
            exposure: entry.exposure ?? null,
            highlight: entry.highlight ?? null,
            highlightDim: entry.highlightDim ?? 0.28,
          });
          panels[vi][mi] = await loadImage(shotUrl);

          if (overlayCfg && overlayCfg.source === mi) {
            const silUrl = stage.renderWithCamera({
              width: panelW,
              height: panelH,
              ortho,
              center,
              basis,
              orthoHalfH: vc.orthoHalfH,
              distance: dist,
              near: ortho ? 0.01 : Math.max(dist / 200, 1e-4),
              far: dist + vc.halfW * 4 + 20,
              format: 'png',
              wireframe: false,
              rig: false,
              grid: false,
              background: 'transparent',
            });
            outlines[vi] = await extractSilhouetteOutline(silUrl, overlayCfg.color, overlayCfg.width);
          }
        }
      } finally {
        stage.detachPreparedModel();
      }
    };

    for (let mi = 0; mi < entries.length; mi++) {
      if (streaming) {
        const reloaded = await prepareEntry(entries[mi]);
        try {
          await renderEntryPanels(mi, reloaded);
        } finally {
          dispose(reloaded.object);
        }
      } else {
        await renderEntryPanels(mi, prepared[mi]);
      }
    }

    // Height lines configuration.
    const wantHeightLines = Boolean(opts.heightLines);
    const hasLevelView = viewCameras.some((c) => c.isLevel);
    const maxHeight = Math.max(...prepared.map((p) => p.summary.bounds.height));
    let heightTicks = [];
    if (wantHeightLines && hasLevelView) {
      if (Array.isArray(opts.heightLines)) {
        heightTicks = opts.heightLines
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => a - b);
      } else {
        heightTicks = pickHeightTicks(maxHeight);
      }
    }

    // Composite final labeled comparison image.
    const pad = Math.max(8, Math.round(panelW * 0.02));
    const headerH = labels ? Math.max(44, Math.round(panelW * 0.11)) : 0;
    const footerH = Math.max(30, Math.round(panelW * 0.065));
    const rulerW = wantHeightLines && hasLevelView ? Math.max(76, Math.round(panelW * 0.16)) : 0;
    const totalW = rulerW + entries.length * panelW + (entries.length + 1) * pad;
    const totalH = headerH + views.length * panelH + (views.length + 1) * pad + footerH;

    const canvas = document.createElement('canvas');
    canvas.width = totalW;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    const bgColor = typeof opts.background === 'string' && opts.background.trim() && opts.background !== 'transparent'
      ? opts.background.trim()
      : '#14171d';
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, totalW, totalH);

    const titleFont = Math.max(15, Math.round(panelW * 0.036));
    const subFont = Math.max(11, Math.round(panelW * 0.024));
    const badgeFont = Math.max(12, Math.round(panelW * 0.026));

    // Column headers (per-model label, pose, and exact height).
    if (labels) {
      ctx.fillStyle = 'rgba(12, 15, 20, 0.85)';
      ctx.fillRect(0, 0, totalW, headerH);
      for (let mi = 0; mi < entries.length; mi++) {
        const x = rulerW + pad + mi * (panelW + pad);
        const s = prepared[mi].summary;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.font = `700 ${titleFont}px system-ui, -apple-system, sans-serif`;
        ctx.fillStyle = '#f4f6fa';
        ctx.fillText(s.label, x + panelW / 2, Math.round(headerH * 0.14), panelW - 16);

        const poseStr = s.animation
          ? `${s.animation}${s.animationTime ? ` @ ${s.animationTime}s` : ''}`
          : 'Rest pose';
        const subLine = `${poseStr}  ·  H ${formatMeasure(s.bounds.height, unit)}`;
        ctx.font = `500 ${subFont}px system-ui, -apple-system, sans-serif`;
        ctx.fillStyle = '#9aa6ba';
        ctx.fillText(subLine, x + panelW / 2, Math.round(headerH * 0.56), panelW - 16);
      }
      ctx.textAlign = 'left';
    }

    const yToPixel = (worldY, vc, rowTop) => rowTop + panelH * (0.5 - (worldY - vc.camV) / (2 * vc.orthoHalfH));

    // Rows (one row per view).
    for (let vi = 0; vi < views.length; vi++) {
      const vc = viewCameras[vi];
      const rowTop = headerH + pad + vi * (panelH + pad);
      const rowLeft = rulerW + pad;
      const rowRight = totalW - pad;

      // Draw each model panel.
      for (let mi = 0; mi < entries.length; mi++) {
        const x = rulerW + pad + mi * (panelW + pad);
        ctx.drawImage(panels[vi][mi], x, rowTop, panelW, panelH);

        // Subtle panel divider border.
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, rowTop + 0.5, panelW - 1, panelH - 1);

        // Silhouette outline overlay if this model is a target.
        if (overlayCfg && outlines[vi] && overlayCfg.targets.includes(mi)) {
          ctx.drawImage(outlines[vi], x, rowTop, panelW, panelH);
        }
      }

      // Metric height ticks across level orthographic views.
      if (wantHeightLines && vc.isLevel && ortho) {
        ctx.save();
        ctx.font = `600 ${subFont}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textBaseline = 'middle';
        for (const hVal of heightTicks) {
          const py = Math.round(yToPixel(hVal, vc, rowTop)) + 0.5;
          if (py < rowTop + 4 || py > rowTop + panelH - 4) continue;
          ctx.strokeStyle = 'rgba(210, 224, 248, 0.24)';
          ctx.lineWidth = 1;
          ctx.setLineDash([5, 5]);
          ctx.beginPath();
          ctx.moveTo(rowLeft, py);
          ctx.lineTo(rowRight, py);
          ctx.stroke();
          ctx.setLineDash([]);
          // Left gutter label.
          ctx.fillStyle = '#c5d0e4';
          ctx.textAlign = 'right';
          ctx.fillText(formatMeasure(hVal, unit), rulerW - 4, py);
        }

        // Per-model exact peak height callout line & pill badge.
        for (let mi = 0; mi < entries.length; mi++) {
          const hVal = prepared[mi].summary.bounds.height;
          const py = Math.round(yToPixel(hVal, vc, rowTop)) + 0.5;
          if (py < rowTop + 2 || py > rowTop + panelH - 2) continue;
          const x = rulerW + pad + mi * (panelW + pad);
          ctx.strokeStyle = 'rgba(255, 204, 77, 0.85)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(x + 8, py);
          ctx.lineTo(x + panelW - 8, py);
          ctx.stroke();
          ctx.setLineDash([]);

          const pillTxt = formatMeasure(hVal, unit);
          ctx.font = `700 ${subFont}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          const tw = ctx.measureText(pillTxt).width;
          const pw = tw + 10;
          const ph = subFont + 6;
          const px = x + panelW - pw - 8;
          const pillY = Math.max(rowTop + 4, py - ph - 3);
          ctx.fillStyle = 'rgba(14, 17, 24, 0.82)';
          ctx.fillRect(px, pillY, pw, ph);
          ctx.strokeStyle = 'rgba(255, 204, 77, 0.7)';
          ctx.lineWidth = 1;
          ctx.strokeRect(px + 0.5, pillY + 0.5, pw - 1, ph - 1);
          ctx.fillStyle = '#ffd56b';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(pillTxt, px + 5, pillY + ph / 2);
        }
        ctx.restore();
      }

      // Ground line at Y = 0 across the entire row.
      if (groundLine && ortho && vc.isLevel) {
        const pyGround = Math.round(yToPixel(0, vc, rowTop)) + 0.5;
        if (pyGround >= rowTop && pyGround <= rowTop + panelH) {
          ctx.save();
          ctx.strokeStyle = 'rgba(130, 224, 170, 0.85)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(rowLeft, pyGround);
          ctx.lineTo(rowRight, pyGround);
          ctx.stroke();
          if (rulerW > 0) {
            ctx.font = `700 ${subFont}px ui-monospace, SFMono-Regular, Menlo, monospace`;
            ctx.fillStyle = '#82e0aa';
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            ctx.fillText(formatMeasure(0, unit), rulerW - 4, pyGround);
          }
          ctx.restore();
        }
      }

      // View name badge on top-left of each row.
      if (labels) {
        const vLabel = views[vi].name.toUpperCase();
        ctx.font = `700 ${badgeFont}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const lpx = Math.round(badgeFont * 0.55);
        const lpy = Math.round(badgeFont * 0.28);
        const tw = ctx.measureText(vLabel).width;
        ctx.fillStyle = 'rgba(12, 15, 22, 0.78)';
        ctx.fillRect(rowLeft + 8, rowTop + 8, tw + lpx * 2, badgeFont + lpy * 2);
        ctx.fillStyle = '#eef2f9';
        ctx.fillText(vLabel, rowLeft + 8 + lpx, rowTop + 8 + lpy);
      }
    }

    // Footer bar: shared scale & outline legend.
    const refCam = levelCams[0] ?? viewCameras[0];
    const pixelsPerUnit = Math.round((panelH / (2 * refCam.orthoHalfH)) * 100) / 100;
    const footerY = totalH - footerH;
    ctx.fillStyle = 'rgba(12, 15, 20, 0.85)';
    ctx.fillRect(0, footerY, totalW, footerH);
    ctx.font = `500 ${subFont}px system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const scaleParts = [
      ortho ? 'Orthographic' : 'Perspective',
      `Shared scale: ${pixelsPerUnit.toFixed(1)} px/${unit || 'unit'}`,
      groundLine ? 'Feet aligned on ground line (0)' : null,
    ].filter(Boolean);
    ctx.fillStyle = '#9aa6ba';
    ctx.fillText(scaleParts.join('  ·  '), pad, footerY + footerH / 2);

    if (overlayCfg && overlayCfg.targets.length > 0) {
      const srcLabel = prepared[overlayCfg.source].summary.label;
      const tgtLabels = overlayCfg.targets.map((i) => prepared[i].summary.label).join(', ');
      const legendTxt = `Outline: ${srcLabel} over ${tgtLabels}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = '#dce4f2';
      ctx.fillText(legendTxt, totalW - pad, footerY + footerH / 2);
      const lw = ctx.measureText(legendTxt).width;
      ctx.fillStyle = overlayCfg.color;
      ctx.fillRect(totalW - pad - lw - 18, footerY + footerH / 2 - 4, 12, 8);
      ctx.textAlign = 'left';
    }

    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const dataUrl = format === 'jpeg' ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
    return {
      dataUrl,
      width: totalW,
      height: totalH,
      views: views.map((v) => v.name),
      models: prepared.map((p) => p.summary),
      sharedScale: {
        ortho,
        pixelsPerUnit,
        orthoHeight: Math.round(refCam.orthoHalfH * 2 * 10000) / 10000,
        unit: unit || 'units',
      },
      ...(wantHeightLines ? { heightLines: heightTicks } : {}),
      ...(overlayCfg ? {
        outlineOverlay: {
          source: prepared[overlayCfg.source].summary.label,
          targets: overlayCfg.targets.map((i) => prepared[i].summary.label),
          color: overlayCfg.color,
          width: overlayCfg.width,
        },
      } : {}),
    };
  } finally {
    for (const obj of loadedObjects) dispose(obj);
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
