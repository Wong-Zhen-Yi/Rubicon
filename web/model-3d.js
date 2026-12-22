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

/** Triangles, points, meshes and materials in an object, for the details panel. */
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
  const box = new T.Box3().setFromObject(object);
  const size = box.isEmpty() ? null : box.getSize(new T.Vector3());
  return { triangles: Math.round(triangles), vertices, meshes, materials: materials.size, size: size && [size.x, size.y, size.z] };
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
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: keepPixels, powerPreference: 'high-performance' });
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
  let mixer = null;
  let clips = [];
  let clip = 0;
  let clipDuration = 0;
  let playing = false;
  let wire = false;
  let frame = 0;
  let home = null;

  const draw = () => {
    frame = 0;
    const moving = controls ? controls.update() : false;
    const dt = clock.getDelta();
    if (mixer && playing) mixer.update(dt);
    renderer.render(scene, camera);
    if (moving || (mixer && playing)) request();
  };
  const request = () => {
    if (!frame) frame = requestAnimationFrame(draw);
  };
  controls?.addEventListener('change', request);

  const computeOrbit = (aspect, { tight = false } = {}) => {
    if (!model) return null;
    const box = new T.Box3().setFromObject(model);
    if (box.isEmpty()) return null;
    const center = box.getCenter(new T.Vector3());
    let r = 0;
    if (tight) {
      model.updateMatrixWorld(true);
      const v = new T.Vector3();
      let exact = true;
      let total = 0;
      model.traverse((o) => {
        if (!exact) return;
        const pos = o.geometry?.attributes?.position;
        if (!pos) return;
        if (o.isSkinnedMesh || o.morphTargetInfluences?.length || total + pos.count > 200_000) {
          exact = false;
          return;
        }
        total += pos.count;
        for (let i = 0; i < pos.count; i++) {
          v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
          const d = v.distanceToSquared(center);
          if (d > r) r = d;
        }
      });
      r = exact ? Math.sqrt(r) : 0;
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
    /** Shows `object`, replacing the model shown before, standing on a grid sized to it. */
    show(object, animations = []) {
      this.clear();
      model = object;
      const box = new T.Box3().setFromObject(object);
      if (!box.isEmpty()) {
        const center = box.getCenter(new T.Vector3());
        // Centred, standing on the floor.
        object.position.sub(new T.Vector3(center.x, box.min.y, center.z));
        const size = box.getSize(new T.Vector3());
        const span = Math.max(size.x, size.z, size.y * 0.5) * 2;
        const step = 10 ** Math.floor(Math.log10(span / 2 || 1));
        const cells = Math.max(2, Math.min(40, Math.round(span / step)));
        grid = new T.GridHelper(cells * step, cells, 0x5a606e, 0x353943);
        grid.material.transparent = true;
        grid.material.opacity = 0.7;
        scene.add(grid);
      }
      scene.add(object);
      if (animations.length) {
        mixer = new T.AnimationMixer(object);
        clips = animations;
        clip = 0;
        mixer.clipAction(clips[0]).play();
        clipDuration = clips[0].duration || 0;
        playing = true;
        clock.getDelta();
      }
      if (wire) this.setWireframe(true);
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
      model = grid = mixer = null;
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
    setGrid(on) {
      if (grid) grid.visible = on;
      request();
    },
    get hasAnimation() {
      return !!mixer;
    },
    /** The names of the model's animations, in file order. */
    get clipNames() {
      return clips.map((c, i) => c.name || `Animation ${i + 1}`);
    },
    get clip() {
      return clip;
    },
    /** Plays another of the model's animations, from its start. */
    setClip(index) {
      if (!mixer || !clips[index]) return;
      mixer.stopAllAction();
      clip = index;
      clipDuration = clips[index].duration || 0;
      mixer.clipAction(clips[index]).reset().play();
      this.setPlaying(true);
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
      playing = on && !!mixer;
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
      try {
        renderer.setPixelRatio(1);
        renderer.setSize(side, side, false);
        camera.aspect = 1;
        if (grid) grid.visible = false;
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
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || side, size.y || side, false);
        camera.aspect = saved.aspect;
        camera.near = saved.near;
        camera.far = saved.far;
        camera.position.copy(saved.position);
        if (controls && saved.target) controls.target.copy(saved.target);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (saved.wire) applyWireframe(true);
        camera.updateProjectionMatrix();
        controls?.update();
        if (interactive) renderer.render(scene, camera);
        else request();
      }
      return blob;
    },
    /**
     * A 360-degree turntable of the model as concatenated JPEG frames (`video/x-motion-jpeg`), so the server can
     * encode a looping GIF poster. Frame 0 matches the starting view; the floor grid and wireframe are hidden for a
     * clean, shimmer-free poster, and the stage is restored afterwards.
     */
    async turntable({ side = 320, frames = 30, yieldMs = 0, shouldStop = null } = {}) {
      const size = renderer.getSize(new T.Vector2());
      const ratio = renderer.getPixelRatio();
      const saved = {
        position: camera.position.clone(), target: controls?.target.clone(),
        aspect: camera.aspect, near: camera.near, far: camera.far, grid: grid?.visible, wire,
        mixerTime: mixer?.time ?? 0,
      };
      const parts = [];
      let aborted = false;
      try {
        renderer.setPixelRatio(1);
        renderer.setSize(side, side, false);
        camera.aspect = 1;
        if (grid) grid.visible = false;
        if (saved.wire) applyWireframe(false);
        const orbit = computeOrbit(1, { tight: true });
        if (!orbit) return null;
        camera.near = orbit.distance / 200;
        camera.far = orbit.distance * 50;
        camera.updateProjectionMatrix();
        const count = frames;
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
            const dir = new T.Vector3(orbit.dir.x * cos + orbit.dir.z * sin, orbit.dir.y, -orbit.dir.x * sin + orbit.dir.z * cos);
            camera.position.copy(orbit.center).addScaledVector(dir, orbit.distance);
            camera.lookAt(orbit.center);
          }
          if (mixer && clipDuration > 0) mixer.setTime((i / count) * clipDuration);
          renderer.render(scene, camera);
          const frameBlob = await canvasJpegBlob(renderer.domElement, 0.85);
          parts.push(new Uint8Array(await frameBlob.arrayBuffer()));
          if (yieldMs > 0 && i + 1 < count && performance.now() - slice >= yieldMs) {
            await new Promise((r) => setTimeout(r, 0));
            slice = performance.now();
          }
        }
      } finally {
        renderer.setPixelRatio(ratio);
        renderer.setSize(size.x || side, size.y || side, false);
        camera.aspect = saved.aspect;
        camera.near = saved.near;
        camera.far = saved.far;
        camera.position.copy(saved.position);
        if (controls && saved.target) controls.target.copy(saved.target);
        if (grid && saved.grid !== undefined) grid.visible = saved.grid;
        if (saved.wire) applyWireframe(true);
        if (mixer) mixer.setTime(saved.mixerTime);
        camera.updateProjectionMatrix();
        controls?.update();
        if (interactive) renderer.render(scene, camera);
        else request();
      }
      if (aborted) return null;
      return new Blob(parts, { type: 'video/x-motion-jpeg' });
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
export async function drawTurntable(model, { side = 320, frames = 30, yieldMs = 12, shouldStop = null, compact = false } = {}) {
  const { object, animations } = await loadModel(model, { quick: true, compact });
  if (shouldStop?.()) {
    dispose(object);
    return null;
  }
  const stage = acquireThumbStage(side);
  try {
    stage.resize(side, side);
    stage.show(object, animations);
    return await stage.turntable({ side, frames, yieldMs, shouldStop });
  } finally {
    releaseThumbStage();
  }
}

/**
 * Draws a model's thumbnail off screen and returns it as a JPEG blob. One drawing surface is kept for all of them,
 * since a browser allows only a few at a time, and is disposed after 30 seconds of idle.
 */
export async function drawThumbnail(model, opts = 512) {
  const { side = 512, compact = false } = typeof opts === 'number' ? { side: opts } : opts;
  const { object } = await loadModel(model, { quick: true, compact });
  const stage = acquireThumbStage(side);
  try {
    stage.resize(side, side);
    stage.show(object);
    return await stage.snapshot(side);
  } finally {
    releaseThumbStage();
  }
}
