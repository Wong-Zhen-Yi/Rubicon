// Rubicon 3D Studio — Interactive Blender-inspired + Bob-Pipe hybrid 3D workspace.
// Zero-bundler ES module reusing Rubicon's bundled Three.js (web/vendor/three.js).
import { api, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';
import { activeLiveCounts, createLiveJobsBoard, getLiveJobsState, subscribeLiveJobs } from './live-jobs.js';

const PRESET_LABELS = {
  studio_pedestal: 'Studio Pedestal',
  mechanical_bracket: 'Mechanical Bracket',
  chess_pawn: 'Chess Pawn',
  desk_lamp: 'Desk Lamp',
  architectural_arch: 'Architectural Arch',
  empty: 'Empty Scene',
};

const PRIMITIVE_DEFAULTS = {
  box: () => ({ kind: 'box', size: [0.6, 0.6, 0.6] }),
  cylinder: () => ({ kind: 'cylinder', radius: 0.35, height: 0.8, segments: 48 }),
  sphere: () => ({ kind: 'sphere', radius: 0.4, segments: 40, rings: 24 }),
  cone: () => ({ kind: 'cone', radiusBottom: 0.4, radiusTop: 0.0, height: 0.8, segments: 48 }),
  torus: () => ({ kind: 'torus', majorRadius: 0.42, minorRadius: 0.14 }),
  pipe: () => ({ kind: 'pipe', outerRadius: 0.38, innerRadius: 0.24, height: 0.7 }),
  terrain: () => ({ kind: 'terrain', width: 3.0, depth: 3.0, height: 0.7, res: 64, seed: 4, octaves: 5 }),
};

function hexOf(c, fallback = '#b8bcc6') {
  if (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c.trim())) return c.trim();
  if (Array.isArray(c) && c.length === 3) {
    const ch = (v) => Math.round(Math.max(0, Math.min(1, v > 1 ? v / 255 : v)) * 255).toString(16).padStart(2, '0');
    return `#${ch(c[0])}${ch(c[1])}${ch(c[2])}`;
  }
  return fallback;
}

class StudioViewport {
  constructor(canvas) {
    this.canvas = canvas;
    this.T = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.controls = null;
    this.grid = null;
    this.modelRoot = null;
    this.envTex = null;
    this.draco = null;
    this.wireframe = false;
    this.showGrid = true;
    this.raf = 0;
    this.disposed = false;
    this.framed = false;
    this.resizeObs = null;
  }

  async init() {
    const T = await import('./vendor/three.js');
    if (this.disposed) return;
    this.T = T;
    const renderer = new T.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = T.SRGBColorSpace;
    this.renderer = renderer;

    const scene = new T.Scene();
    scene.background = new T.Color(0x181c26);
    const pmrem = new T.PMREMGenerator(renderer);
    this.envTex = pmrem.fromScene(new T.RoomEnvironment(), 0.04).texture;
    scene.environment = this.envTex;
    pmrem.dispose();

    const hemi = new T.HemisphereLight(0xdce6ff, 0x262a34, 0.7);
    const key = new T.DirectionalLight(0xfff5e8, 1.35);
    key.position.set(4, 6, 5);
    const fillLight = new T.DirectionalLight(0xbcd3ff, 0.55);
    fillLight.position.set(-5, 3, -4);
    scene.add(hemi, key, fillLight);

    const grid = new T.GridHelper(10, 20, 0x454e66, 0x272d3d);
    grid.visible = this.showGrid;
    scene.add(grid);
    this.grid = grid;

    const camera = new T.PerspectiveCamera(38, 1, 0.01, 500);
    camera.position.set(2.4, 1.8, 2.6);
    const controls = new T.OrbitControls(camera, this.canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0.35, 0);
    controls.update();

    this.scene = scene;
    this.camera = camera;
    this.controls = controls;
    this.resize();
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.canvas.parentElement);

    // Moving the camera, and its glide afterwards, report a change; everything else asks for a frame itself.
    controls.addEventListener('change', () => this.redraw());
    this.redraw();
  }

  /** Draws one frame. A still model costs nothing until something changes. */
  redraw() {
    if (this.raf || this.disposed || !this.renderer || !this.controls) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.disposed) return;
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    });
  }

  resize() {
    if (!this.renderer || !this.camera || !this.canvas.parentElement) return;
    const w = Math.max(100, this.canvas.parentElement.clientWidth);
    const h = Math.max(100, this.canvas.parentElement.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.redraw();
  }

  async loadGlb(url, { resetCamera = false, background = false } = {}) {
    if (!this.T || !this.scene) await this.init();
    if (this.disposed) return;
    const T = this.T;
    const loader = new T.GLTFLoader();
    if (T.DRACOLoader) {
      if (!this.draco) this.draco = new T.DRACOLoader().setDecoderPath('/vendor/draco/');
      loader.setDRACOLoader(this.draco);
    }
    if (background) loader.setRequestHeader({ 'X-Rubicon-Background': '1' });
    const gltf = await loader.loadAsync(url);
    if (this.disposed) return;

    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((n) => {
        if (n.geometry) n.geometry.dispose();
        if (n.material) {
          const mats = Array.isArray(n.material) ? n.material : [n.material];
          for (const m of mats) m.dispose();
        }
      });
    }
    this.modelRoot = gltf.scene ?? gltf.scenes?.[0] ?? new T.Group();
    this.applyWireframe();
    this.scene.add(this.modelRoot);

    if (!this.framed || resetCamera) {
      this.frameModel('iso');
      this.framed = true;
    }
    this.redraw();
  }

  applyWireframe() {
    if (!this.modelRoot) return;
    this.modelRoot.traverse((n) => {
      if (!n.isMesh || !n.material) return;
      const mats = Array.isArray(n.material) ? n.material : [n.material];
      for (const m of mats) {
        if ('wireframe' in m) m.wireframe = this.wireframe;
      }
    });
  }

  setWireframe(on) {
    this.wireframe = on;
    this.applyWireframe();
    this.redraw();
  }

  setGrid(on) {
    this.showGrid = on;
    if (this.grid) this.grid.visible = on;
    this.redraw();
  }

  frameModel(view = 'iso') {
    if (!this.T || !this.camera || !this.controls) return;
    const T = this.T;
    const box = new T.Box3();
    if (this.modelRoot) box.setFromObject(this.modelRoot);
    const empty = box.isEmpty();
    const center = empty ? new T.Vector3(0, 0.35, 0) : box.getCenter(new T.Vector3());
    const size = empty ? new T.Vector3(1.2, 1.2, 1.2) : box.getSize(new T.Vector3());
    const radius = Math.max(0.25, size.length() * 0.5);
    const dist = radius * 2.4;

    const dirs = {
      iso: new T.Vector3(0.75, 0.58, 0.85),
      front: new T.Vector3(0, 0.08, 1),
      right: new T.Vector3(1, 0.08, 0),
      top: new T.Vector3(0, 1, 0.01),
    };
    const dir = (dirs[view] ?? dirs.iso).clone().normalize();
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.controls.target.copy(center);
    this.controls.update();
    this.redraw();
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs?.disconnect();
    if (this.modelRoot) {
      this.scene?.remove(this.modelRoot);
      this.modelRoot.traverse((n) => {
        if (n.geometry) n.geometry.dispose();
        if (n.material) {
          const mats = Array.isArray(n.material) ? n.material : [n.material];
          for (const m of mats) m.dispose();
        }
      });
      this.modelRoot = null;
    }
    this.envTex?.dispose();
    this.envTex = null;
    this.draco?.dispose();
    this.draco = null;
    this.controls?.dispose();
    this.renderer?.dispose();
  }
}

export async function studio3dView() {
  const [statusInfo, listResp, computeInfo] = await Promise.all([
    api('/api/studio/3d/status'),
    api('/api/studio/3d/projects'),
    api('/api/compute/status').catch(() => ({ peers: [], defaultOffloadPeerId: null })),
  ]);
  let projects = listResp.projects ?? [];

  if (!projects.length) {
    const created = await api('/api/studio/3d/projects', {
      method: 'POST',
      body: { name: 'Starter Pedestal', preset: 'studio_pedestal' },
    });
    projects = [{ id: created.scene.id, name: created.scene.name, revision: created.scene.revision, mode: created.scene.mode, objectCount: created.scene.objects.length, updatedAt: created.scene.updatedAt }];
  }

  const state = {
    projects,
    scene: null,
    pipe: '',
    canUndo: false,
    canRedo: false,
    selected: { kind: 'object', id: null }, // 'object' | 'light' | 'world' | 'camera' | 'render'
    lastEval: null,
    wireframe: false,
    grid: true,
    showPipe: true,
    building: false,
    rendering: false,
    renderModal: null,
    showLiveJobs: false,
    computePeers: computeInfo?.peers ?? [],
    renderTarget: 'local', // 'local' or peer.id
  };

  // Layout containers — uniform compressible 3-column studio workspace
  const topBar = h('div.st3-toolbar');
  const canvas = h('canvas.st3-canvas');
  const hud = h('div.st3-hud');
  const liveBoard = createLiveJobsBoard({ compact: true, showHeaderLink: true, title: 'Live Builds' });
  const liveDrawer = h('div.st3-live-drawer', { hidden: true }, liveBoard.el);
  const renderOverlay = h('div.st3-render-overlay', { hidden: true });
  const viewportWrap = h('div.st3-viewport', canvas, hud, liveDrawer, renderOverlay);
  const pipeDrawer = h('div.st3-pipe-drawer');
  const centerCol = h('div.st3-center', viewportWrap, pipeDrawer);
  const cols = createThreeColumnLayout({
    storagePrefix: 'studio3d',
    className: 'st3-body',
    left: { title: 'Outliner', iconName: 'list', className: 'st3-outliner' },
    center: centerCol,
    right: { title: 'Inspector', iconName: 'gear', className: 'st3-inspector' },
  });
  const outliner = cols.left.body;
  const inspector = cols.right.body;
  const body = cols.el;
  const root = h('section.studio-page.st3-root', topBar, body);

  const viewport = new StudioViewport(canvas);
  let sse = null;
  let buildSeq = 0;
  let liveBtn = null;

  function syncLiveJobsButton() {
    if (!liveBtn) return;
    const { snapshot } = getLiveJobsState();
    const { running, total } = activeLiveCounts(snapshot);
    const totalJobs = snapshot?.jobs?.length ?? 0;
    liveBtn.classList.toggle('primary', running > 0 || state.showLiveJobs);
    liveBtn.setAttribute('aria-pressed', String(state.showLiveJobs));
    fill(liveBtn,
      running > 0 ? h('span.lj-dot.pulse', { 'aria-hidden': 'true' }) : icon('activity'),
      running > 0
        ? `${running} Live Build${running === 1 ? '' : 's'}`
        : total > 0
          ? `${total} Queued`
          : totalJobs > 0
            ? `Live Builds (${totalJobs})`
            : 'Live Builds',
    );
  }
  const unsubLiveJobs = subscribeLiveJobs(syncLiveJobsButton);

  async function refreshProjectList(opts) {
    const r = await api('/api/studio/3d/projects', opts);
    state.projects = r.projects ?? [];
  }

  async function loadProject(id, { resetCamera = true, build = true, preserveSelection = false, background = false } = {}) {
    const data = await api(`/api/studio/3d/projects/${encodeURIComponent(id)}`, { background });
    state.scene = data.scene;
    state.pipe = data.pipe;
    state.canUndo = Boolean(data.canUndo);
    state.canRedo = Boolean(data.canRedo);
    const keepCurrent = preserveSelection && (
      (state.selected.kind === 'object' && state.scene.objects.some((o) => o.id === state.selected.id))
      || (state.selected.kind === 'light' && state.scene.lights.some((l) => l.id === state.selected.id))
      || ['world', 'camera', 'render'].includes(state.selected.kind)
    );
    if (!keepCurrent) {
      if (state.scene.objects.length) {
        state.selected = { kind: 'object', id: state.scene.objects[0].id };
      } else {
        state.selected = { kind: 'world', id: null };
      }
    }
    renderAll();
    if (build) await rebuildViewport({ resetCamera, background });
  }

  async function applyOps(ops, { resetCamera = false } = {}) {
    if (!state.scene) return;
    try {
      const data = await api(`/api/studio/3d/projects/${encodeURIComponent(state.scene.id)}/ops`, {
        method: 'POST',
        body: { ops, expectedRevision: state.scene.revision },
      });
      state.scene = data.scene;
      state.pipe = data.pipe;
      state.canUndo = Boolean(data.canUndo);
      state.canRedo = Boolean(data.canRedo);
      // Keep selection valid
      if (state.selected.kind === 'object' && !state.scene.objects.some((o) => o.id === state.selected.id)) {
        state.selected = state.scene.objects.length
          ? { kind: 'object', id: state.scene.objects[state.scene.objects.length - 1].id }
          : { kind: 'world', id: null };
      }
      renderAll();
      await rebuildViewport({ resetCamera });
    } catch (err) {
      toast(err.message || 'Edit failed', 'error');
    }
  }

  async function doUndoRedo(dir) {
    if (!state.scene) return;
    try {
      const data = await api(`/api/studio/3d/projects/${encodeURIComponent(state.scene.id)}/${dir}`, { method: 'POST' });
      state.scene = data.scene;
      state.pipe = data.pipe;
      state.canUndo = Boolean(data.canUndo);
      state.canRedo = Boolean(data.canRedo);
      renderAll();
      await rebuildViewport({ resetCamera: false });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function rebuildViewport({ resetCamera = false, background = false } = {}) {
    if (!state.scene) return;
    const seq = ++buildSeq;
    state.building = true;
    renderHud();
    try {
      const res = await api(`/api/studio/3d/projects/${encodeURIComponent(state.scene.id)}/build`, {
        method: 'POST',
        body: { solid: false },
        background,
      });
      if (seq !== buildSeq) return;
      state.lastEval = res.eval;
      state.building = false;
      renderHud();
      if (res.ok && res.glbUrl) {
        await viewport.loadGlb(res.glbUrl, { resetCamera, background });
      }
    } catch (err) {
      if (seq !== buildSeq) return;
      state.building = false;
      state.lastEval = { ok: false, error: err.message, parts: {}, engine: 'bob', elapsedMs: 0 };
      renderHud();
    }
  }

  async function runPathTrace(format = 'png') {
    if (!state.scene || state.rendering) return;
    state.rendering = true;
    renderTopBar();
    const peer = state.renderTarget !== 'local'
      ? state.computePeers.find((p) => p.id === state.renderTarget)
      : null;
    toast(peer
      ? `Offloading ${format.toUpperCase()} render to ${peer.name}…`
      : (format === 'gif' ? 'Rendering animated GIF with Bob…' : 'Path-tracing render with Bob…'));
    try {
      if (peer) {
        const res = await api('/api/compute/jobs', {
          method: 'POST',
          body: {
            peerId: peer.id,
            kind: 'studio3d_project',
            projectId: state.scene.id,
            format,
            width: state.scene.render.width,
            height: state.scene.render.height,
            spp: state.scene.render.spp,
          },
        });
        if (res.job?.status !== 'done' || !res.job?.outputs?.[0]?.url) {
          throw new Error(res.job?.error || `Remote render on ${peer.name} failed.`);
        }
        const out = res.job.outputs[0];
        state.renderModal = { url: out.url, filename: out.name, elapsedMs: res.job.elapsedMs ?? 0 };
      } else {
        const res = await api(`/api/studio/3d/projects/${encodeURIComponent(state.scene.id)}/render`, {
          method: 'POST',
          body: { format },
        });
        state.renderModal = res;
      }
      renderOverlayPanel();
    } catch (err) {
      toast(err.message || 'Render failed', 'error');
    } finally {
      state.rendering = false;
      renderTopBar();
    }
  }

  function renderOverlayPanel() {
    if (!state.renderModal) {
      renderOverlay.hidden = true;
      fill(renderOverlay);
      return;
    }
    const r = state.renderModal;
    renderOverlay.hidden = false;
    fill(renderOverlay,
      h('div.st3-render-card',
        h('div.st3-render-head',
          h('strong', `Path-Traced Render (${r.elapsedMs} ms)`),
          h('div.st3-row-actions',
            h('a.btn.primary', { href: r.url, download: r.filename }, icon('download'), 'Download'),
            h('button.btn', { type: 'button', onclick: () => { state.renderModal = null; renderOverlayPanel(); } }, 'Close'),
          ),
        ),
        h('img.st3-render-img', { src: r.url, alt: 'Path-traced render' }),
      ),
    );
  }

  function renderTopBar() {
    const s = state.scene;
    if (!s) return;

    const projSelect = h('select.st3-select', {
      'aria-label': 'Project',
      onchange: async (e) => loadProject(e.target.value, { resetCamera: true }),
    }, state.projects.map((p) => h('option', { value: p.id, selected: p.id === s.id }, p.name)));

    const newPresetSelect = h('select.st3-select', {
      'aria-label': 'New from preset',
      onchange: async (e) => {
        const preset = e.target.value;
        e.target.value = '';
        if (!preset) return;
        const created = await api('/api/studio/3d/projects', {
          method: 'POST',
          body: { name: `${PRESET_LABELS[preset] || preset}`, preset },
        });
        await refreshProjectList();
        await loadProject(created.scene.id, { resetCamera: true });
        toast(`Created "${created.scene.name}"`);
      },
    },
      h('option', { value: '' }, '+ New Scene…'),
      ...statusInfo.presets.map((p) => h('option', { value: p }, PRESET_LABELS[p] || p)),
    );

    const exportSelect = h('select.st3-select', {
      'aria-label': 'Export 3D',
      onchange: (e) => {
        const fmt = e.target.value;
        e.target.value = '';
        if (!fmt) return;
        window.location.href = `/api/studio/3d/projects/${encodeURIComponent(s.id)}/export/${fmt}`;
      },
    },
      h('option', { value: '' }, 'Export…'),
      h('option', { value: 'glb' }, 'GLB (Three.js / Unity / Blender)'),
      h('option', { value: 'stl' }, 'STL (3D Printing)'),
      h('option', { value: 'obj' }, 'OBJ (Universal Mesh)'),
      h('option', { value: 'pipe' }, 'Bob .pipe Script'),
      statusInfo.blenderAvailable ? h('option', { value: 'blend' }, 'Blender .blend Scene') : null,
    );

    const addPrimSelect = h('select.st3-select', {
      'aria-label': 'Add primitive',
      onchange: async (e) => {
        const kind = e.target.value;
        e.target.value = '';
        if (!kind || !PRIMITIVE_DEFAULTS[kind]) return;
        const id = `obj_${Date.now().toString(36)}`;
        state.selected = { kind: 'object', id };
        await applyOps([{
          type: 'add_object',
          object: {
            id,
            name: `${kind[0].toUpperCase()}${kind.slice(1)} ${s.objects.length + 1}`,
            primitive: PRIMITIVE_DEFAULTS[kind](),
            position: [0, 0, 0.35],
            material: { preset: 'plastic', color: '#7ea8e8', roughness: 0.38 },
          },
        }]);
      },
    },
      h('option', { value: '' }, '+ Add Mesh…'),
      h('option', { value: 'box' }, 'Box'),
      h('option', { value: 'cylinder' }, 'Cylinder'),
      h('option', { value: 'sphere' }, 'Sphere'),
      h('option', { value: 'cone' }, 'Cone'),
      h('option', { value: 'torus' }, 'Torus'),
      h('option', { value: 'pipe' }, 'Hollow Pipe'),
      h('option', { value: 'terrain' }, 'Terrain'),
    );

    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('cube'), '3D Studio'),
        projSelect,
        newPresetSelect,
      ),
      h('div.st3-group',
        addPrimSelect,
        h('button.btn', {
          type: 'button',
          title: 'Add Area Light',
          onclick: () => applyOps([{ type: 'add_light', light: { kind: 'area', position: [2.5, -2.5, 3.5], lookAt: [0, 0, 0.4], power: 300, size: 2 } }]),
        }, '+ Light'),
        h('button.btn', { type: 'button', disabled: !state.canUndo, title: 'Undo (Ctrl+Z)', onclick: () => doUndoRedo('undo') }, 'Undo'),
        h('button.btn', { type: 'button', disabled: !state.canRedo, title: 'Redo (Ctrl+Y)', onclick: () => doUndoRedo('redo') }, 'Redo'),
      ),
      h('div.st3-group',
        h('button.btn', {
          type: 'button',
          'aria-pressed': String(s.mode === 'pipe'),
          onclick: () => applyOps([{ type: 'set_meta', mode: s.mode === 'pipe' ? 'scene' : 'pipe' }]),
        }, s.mode === 'pipe' ? 'Mode: Bob-Pipe' : 'Mode: Visual'),
        h('button.btn', {
          type: 'button',
          'aria-pressed': String(state.wireframe),
          onclick: () => { state.wireframe = !state.wireframe; viewport.setWireframe(state.wireframe); renderTopBar(); },
        }, icon('wire'), 'Wire'),
        h('button.btn', {
          type: 'button',
          'aria-pressed': String(state.grid),
          onclick: () => { state.grid = !state.grid; viewport.setGrid(state.grid); renderTopBar(); },
        }, 'Grid'),
        h('div.st3-cam-pills',
          ...['iso', 'front', 'right', 'top'].map((v) =>
            h('button.st3-pill', { type: 'button', onclick: () => viewport.frameModel(v) }, v[0].toUpperCase() + v.slice(1)),
          ),
        ),
      ),
      h('div.st3-group',
        state.computePeers.length
          ? h('select.st3-select', {
              'aria-label': 'Render worker',
              onchange: (e) => { state.renderTarget = e.target.value; renderTopBar(); },
            },
              h('option', { value: 'local', selected: state.renderTarget === 'local' }, 'Run: Local'),
              ...state.computePeers.map((p) => h('option', { value: p.id, selected: state.renderTarget === p.id }, `Offload: ${p.name}`)),
            )
          : null,
        (statusInfo.bobAvailable || state.renderTarget !== 'local')
          ? h('button.btn.primary', { type: 'button', disabled: state.rendering, onclick: () => runPathTrace('png') }, state.rendering ? 'Rendering…' : (state.renderTarget === 'local' ? 'Path-Trace' : 'Offload Render'))
          : null,
        (liveBtn = h('button.btn', {
          type: 'button',
          onclick: () => {
            state.showLiveJobs = !state.showLiveJobs;
            liveDrawer.hidden = !state.showLiveJobs;
            syncLiveJobsButton();
          },
        })),
        exportSelect,
      ),
    );
    syncLiveJobsButton();
  }

  function renderOutliner() {
    const s = state.scene;
    if (!s) return;

    const objRows = s.objects.map((o) => {
      const active = state.selected.kind === 'object' && state.selected.id === o.id;
      return h('div.st3-out-row' + (active ? '.active' : ''), {
        onclick: () => { state.selected = { kind: 'object', id: o.id }; renderOutliner(); renderInspector(); },
      },
        h('span.st3-swatch', { style: { background: hexOf(o.material?.color) } }),
        h('span.st3-out-name', o.name, o.role === 'cutter' ? h('span.st3-tag', 'cutter') : null),
        h('button.st3-mini-btn', {
          type: 'button',
          title: o.visible === false ? 'Show' : 'Hide',
          onclick: (e) => { e.stopPropagation(); applyOps([{ type: 'update_object', id: o.id, patch: { visible: o.visible === false } }]); },
        }, o.visible === false ? '○' : '●'),
        h('button.st3-mini-btn', {
          type: 'button',
          title: 'Duplicate',
          onclick: (e) => { e.stopPropagation(); applyOps([{ type: 'duplicate_object', id: o.id }]); },
        }, '⧉'),
        h('button.st3-mini-btn.danger', {
          type: 'button',
          title: 'Delete',
          onclick: (e) => { e.stopPropagation(); applyOps([{ type: 'delete_object', id: o.id }]); },
        }, '×'),
      );
    });

    const lightRows = s.lights.map((l) => {
      const active = state.selected.kind === 'light' && state.selected.id === l.id;
      return h('div.st3-out-row' + (active ? '.active' : ''), {
        onclick: () => { state.selected = { kind: 'light', id: l.id }; renderOutliner(); renderInspector(); },
      },
        h('span.st3-swatch', { style: { background: hexOf(l.color, '#fff6ea') } }),
        h('span.st3-out-name', l.name),
        h('button.st3-mini-btn.danger', {
          type: 'button',
          title: 'Delete light',
          onclick: (e) => { e.stopPropagation(); applyOps([{ type: 'delete_light', id: l.id }]); },
        }, '×'),
      );
    });

    const sceneTab = (kind, label) => h('button.st3-out-tab' + (state.selected.kind === kind ? '.active' : ''), {
      type: 'button',
      onclick: () => { state.selected = { kind, id: null }; renderOutliner(); renderInspector(); },
    }, label);

    fill(outliner,
      h('div.st3-section-label', `Objects (${s.objects.length})`),
      h('div.st3-out-list', objRows.length ? objRows : h('p.muted.small', 'No objects yet. Use + Add Mesh.')),
      h('div.st3-section-label', `Lights (${s.lights.length})`),
      h('div.st3-out-list', lightRows),
      h('div.st3-section-label', 'Scene Settings'),
      h('div.st3-scene-tabs',
        sceneTab('world', 'World & Floor'),
        sceneTab('camera', 'Camera'),
        sceneTab('render', 'Render & Anim'),
      ),
    );
  }

  function numInput(label, value, step, onCommit) {
    const inp = h('input.st3-num', {
      type: 'number',
      step: String(step),
      value: String(Number(Number(value ?? 0).toFixed(4))),
      onchange: () => {
        const n = Number(inp.value);
        if (Number.isFinite(n)) onCommit(n);
      },
    });
    return h('label.st3-field', h('span', label), inp);
  }

  function vec3Row(label, vec, step, onCommit) {
    const cur = [...vec];
    const mk = (axis, idx) => {
      const inp = h('input.st3-num', {
        type: 'number',
        step: String(step),
        value: String(Number(Number(cur[idx] ?? 0).toFixed(4))),
        onchange: () => {
          const n = Number(inp.value);
          if (!Number.isFinite(n)) return;
          const next = [...vec];
          next[idx] = n;
          onCommit(next);
        },
      });
      return h('label.st3-vec-cell', h('span.st3-axis.' + axis, axis.toUpperCase()), inp);
    };
    return h('div.st3-vec-group', h('div.st3-sub-label', label), h('div.st3-vec3', mk('x', 0), mk('y', 1), mk('z', 2)));
  }

  function renderInspector() {
    const s = state.scene;
    if (!s) return;

    if (state.selected.kind === 'object') {
      const obj = s.objects.find((o) => o.id === state.selected.id);
      if (!obj) {
        fill(inspector, h('div.st3-panel-head', 'Inspector'), h('p.muted.small', 'Select an object or scene tab in the outliner.'));
        return;
      }

      const p = obj.primitive;
      const primFields = [];
      const updatePrim = (patch) => applyOps([{ type: 'update_object', id: obj.id, patch: { primitive: { ...p, ...patch } } }]);
      if (p.kind === 'box') {
        primFields.push(vec3Row('Dimensions (m)', p.size, 0.05, (size) => updatePrim({ size: size.map((v) => Math.max(0.001, v)) })));
      } else if (p.kind === 'cylinder') {
        primFields.push(
          numInput('Radius', p.radius, 0.02, (radius) => updatePrim({ radius: Math.max(0.001, radius) })),
          numInput('Height', p.height, 0.05, (height) => updatePrim({ height: Math.max(0.001, height) })),
          numInput('Segments', p.segments ?? 48, 4, (segments) => updatePrim({ segments: Math.max(6, Math.round(segments)) })),
        );
      } else if (p.kind === 'cone') {
        primFields.push(
          numInput('Bottom R', p.radiusBottom, 0.02, (radiusBottom) => updatePrim({ radiusBottom: Math.max(0, radiusBottom) })),
          numInput('Top R', p.radiusTop, 0.02, (radiusTop) => updatePrim({ radiusTop: Math.max(0, radiusTop) })),
          numInput('Height', p.height, 0.05, (height) => updatePrim({ height: Math.max(0.001, height) })),
        );
      } else if (p.kind === 'sphere' || p.kind === 'icosphere') {
        primFields.push(numInput('Radius', p.radius, 0.02, (radius) => updatePrim({ radius: Math.max(0.001, radius) })));
      } else if (p.kind === 'torus') {
        primFields.push(
          numInput('Major R', p.majorRadius, 0.02, (majorRadius) => updatePrim({ majorRadius: Math.max(0.01, majorRadius) })),
          numInput('Minor R', p.minorRadius, 0.01, (minorRadius) => updatePrim({ minorRadius: Math.max(0.005, minorRadius) })),
        );
      } else if (p.kind === 'pipe') {
        primFields.push(
          numInput('Outer R', p.outerRadius, 0.02, (outerRadius) => updatePrim({ outerRadius: Math.max(0.005, outerRadius) })),
          numInput('Inner R', p.innerRadius, 0.02, (innerRadius) => updatePrim({ innerRadius: Math.max(0.001, innerRadius) })),
          numInput('Height', p.height, 0.05, (height) => updatePrim({ height: Math.max(0.001, height) })),
        );
      } else if (p.kind === 'terrain') {
        primFields.push(
          numInput('Width', p.width, 0.2, (width) => updatePrim({ width: Math.max(0.1, width) })),
          numInput('Depth', p.depth, 0.2, (depth) => updatePrim({ depth: Math.max(0.1, depth) })),
          numInput('Height', p.height, 0.1, (height) => updatePrim({ height: Math.max(0.05, height) })),
          numInput('Seed', p.seed ?? 0, 1, (seed) => updatePrim({ seed: Math.round(seed) })),
        );
      }

      // Modifier stack UI
      const modCards = obj.modifiers.map((m) => h('div.st3-mod-card',
        h('div.st3-mod-head',
          h('strong', m.type === 'boolean' ? `Boolean (${m.op})` : m.type[0].toUpperCase() + m.type.slice(1)),
          h('div.st3-row-actions',
            h('button.st3-mini-btn', {
              type: 'button',
              title: m.enabled === false ? 'Enable' : 'Disable',
              onclick: () => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { enabled: m.enabled === false } }]),
            }, m.enabled === false ? 'Off' : 'On'),
            h('button.st3-mini-btn.danger', {
              type: 'button',
              title: 'Remove modifier',
              onclick: () => applyOps([{ type: 'remove_modifier', objectId: obj.id, modifierId: m.id }]),
            }, '×'),
          ),
        ),
        m.type === 'bevel' ? h('div.st3-grid2',
          numInput('Width', m.width, 0.005, (width) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { width: Math.max(0.001, width) } }])),
          numInput('Segs', m.segments ?? 3, 1, (segments) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { segments: Math.max(1, Math.round(segments)) } }])),
        ) : null,
        m.type === 'shell' || m.type === 'solidify' ? numInput('Thickness', m.thickness, 0.005, (thickness) =>
          applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { thickness: Math.max(0.001, thickness) } }]),
        ) : null,
        m.type === 'array' ? h('div.st3-grid2',
          numInput('Count', m.count, 1, (count) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { count: Math.max(1, Math.round(count)) } }])),
          numInput('Step X', m.step[0], 0.1, (dx) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { step: [dx, m.step[1], m.step[2]] } }])),
        ) : null,
        m.type === 'radial' ? h('div.st3-grid2',
          numInput('Count', m.count, 1, (count) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { count: Math.max(2, Math.round(count)) } }])),
          numInput('Radius', m.radius ?? 0.5, 0.05, (radius) => applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { radius } }])),
        ) : null,
        m.type === 'subsurf' ? numInput('Levels', m.levels, 1, (levels) =>
          applyOps([{ type: 'update_modifier', objectId: obj.id, modifierId: m.id, patch: { levels: Math.max(1, Math.min(3, Math.round(levels))) } }]),
        ) : null,
      ));

      const addModSelect = h('select.st3-select.full', {
        onchange: (e) => {
          const kind = e.target.value;
          e.target.value = '';
          if (!kind) return;
          const defaults = {
            bevel: { type: 'bevel', edges: 'all', width: 0.02, segments: 3 },
            cut_hole: { type: 'boolean', op: 'cut', primitive: { kind: 'cylinder', radius: 0.12, height: 1.5, segments: 32 }, position: obj.position },
            mirror_x: { type: 'mirror', axis: 'x' },
            array: { type: 'array', count: 3, step: [0.8, 0, 0] },
            radial: { type: 'radial', count: 6, radius: 0.6, axis: 'z' },
            shell: { type: 'shell', thickness: 0.02, openTop: true },
            solidify: { type: 'solidify', thickness: 0.02 },
            subsurf: { type: 'subsurf', levels: 1 },
          };
          if (defaults[kind]) applyOps([{ type: 'add_modifier', objectId: obj.id, modifier: defaults[kind] }]);
        },
      },
        h('option', { value: '' }, '+ Add Modifier…'),
        h('option', { value: 'bevel' }, 'Bevel Edges'),
        h('option', { value: 'cut_hole' }, 'Boolean Cut (Center Hole)'),
        h('option', { value: 'mirror_x' }, 'Mirror (X Axis)'),
        h('option', { value: 'array' }, 'Linear Array'),
        h('option', { value: 'radial' }, 'Radial Array'),
        h('option', { value: 'shell' }, 'Shell (Hollow Out)'),
        h('option', { value: 'solidify' }, 'Solidify'),
        h('option', { value: 'subsurf' }, 'Subdivision Surface'),
      );

      // Material UI
      const mat = obj.material ?? {};
      const setMat = (patch) => applyOps([{ type: 'set_material', objectId: obj.id, material: patch }]);
      const presetSel = h('select.st3-select.full', {
        onchange: (e) => setMat({ preset: e.target.value || undefined }),
      },
        h('option', { value: '', selected: !mat.preset }, 'Custom PBR'),
        ...statusInfo.materials.map((m) => h('option', { value: m, selected: mat.preset === m }, m)),
      );
      const shaderSel = h('select.st3-select.full', {
        onchange: (e) => setMat({ shader: e.target.value || undefined }),
      },
        h('option', { value: '', selected: !mat.shader }, 'Solid Color'),
        ...statusInfo.shaders.map((sh) => h('option', { value: sh, selected: mat.shader === sh }, sh)),
      );

      fill(inspector,
        h('div.st3-panel-head', 'Object Inspector'),
        h('label.st3-field', h('span', 'Name'), h('input.st3-text', {
          value: obj.name,
          onchange: (e) => applyOps([{ type: 'rename_object', id: obj.id, name: e.target.value }]),
        })),
        h('div.st3-grid2',
          h('label.st3-field', h('span', 'Role'), h('select.st3-select', {
            onchange: (e) => applyOps([{ type: 'update_object', id: obj.id, patch: { role: e.target.value } }]),
          },
            h('option', { value: 'solid', selected: obj.role !== 'cutter' }, 'Solid Part'),
            h('option', { value: 'cutter', selected: obj.role === 'cutter' }, 'Boolean Cutter'),
          )),
          h('div.st3-field', h('span', 'Primitive'), h('div.st3-readonly', p.kind)),
        ),
        primFields.length ? h('div.st3-section', h('div.st3-section-label', 'Geometry'), ...primFields) : null,
        h('div.st3-section',
          h('div.st3-section-label', 'Transform (Z-up)'),
          vec3Row('Position', obj.position, 0.05, (position) => applyOps([{ type: 'transform_object', id: obj.id, position }])),
          vec3Row('Rotation (°)', obj.rotation, 5, (rotation) => applyOps([{ type: 'transform_object', id: obj.id, rotation }])),
          vec3Row('Scale', obj.scale, 0.1, (scale) => applyOps([{ type: 'transform_object', id: obj.id, scale }])),
        ),
        h('div.st3-section',
          h('div.st3-section-label', `Modifiers (${obj.modifiers.length})`),
          ...modCards,
          addModSelect,
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Material (Principled BSDF)'),
          h('label.st3-field', h('span', 'Preset'), presetSel),
          h('div.st3-grid2',
            h('label.st3-field', h('span', 'Color'), h('input.st3-color', {
              type: 'color',
              value: hexOf(mat.color),
              onchange: (e) => setMat({ color: e.target.value }),
            })),
            h('label.st3-field', h('span', 'Shader'), shaderSel),
          ),
          h('div.st3-grid2',
            numInput('Metallic', mat.metallic ?? 0, 0.1, (metallic) => setMat({ metallic: Math.max(0, Math.min(1, metallic)) })),
            numInput('Roughness', mat.roughness ?? 0.45, 0.05, (roughness) => setMat({ roughness: Math.max(0, Math.min(1, roughness)) })),
            numInput('Glass', mat.transmission ?? 0, 0.1, (transmission) => setMat({ transmission: Math.max(0, Math.min(1, transmission)) })),
            numInput('Emission', mat.emission ?? 0, 1, (emission) => setMat({ emission: Math.max(0, emission), emissive: mat.emissive ?? hexOf(mat.color) })),
          ),
        ),
      );
      return;
    }

    if (state.selected.kind === 'light') {
      const light = s.lights.find((l) => l.id === state.selected.id);
      if (!light) {
        fill(inspector, h('div.st3-panel-head', 'Light'), h('p.muted.small', 'Light removed.'));
        return;
      }
      const patchLight = (patch) => applyOps([{ type: 'update_light', id: light.id, patch }]);
      fill(inspector,
        h('div.st3-panel-head', 'Light Inspector'),
        h('label.st3-field', h('span', 'Name'), h('input.st3-text', { value: light.name, onchange: (e) => patchLight({ name: e.target.value }) })),
        h('div.st3-grid2',
          h('label.st3-field', h('span', 'Type'), h('select.st3-select', {
            onchange: (e) => patchLight({ kind: e.target.value }),
          }, ...['area', 'point', 'spot', 'sun'].map((k) => h('option', { value: k, selected: light.kind === k }, k)))),
          h('label.st3-field', h('span', 'Color'), h('input.st3-color', { type: 'color', value: hexOf(light.color, '#ffffff'), onchange: (e) => patchLight({ color: e.target.value }) })),
        ),
        h('div.st3-grid2',
          numInput('Power (W)', light.power, 50, (power) => patchLight({ power: Math.max(0, power) })),
          numInput('Size', light.size ?? 2, 0.2, (size) => patchLight({ size: Math.max(0.05, size) })),
        ),
        vec3Row('Position', light.position, 0.25, (position) => patchLight({ position })),
        vec3Row('Look At', light.lookAt ?? [0, 0, 0], 0.25, (lookAt) => patchLight({ lookAt })),
      );
      return;
    }

    if (state.selected.kind === 'world') {
      const w = s.world;
      const setWorld = (world) => applyOps([{ type: 'set_world', world }]);
      fill(inspector,
        h('div.st3-panel-head', 'World & Ground'),
        h('label.st3-field', h('span', 'Sky Mode'), h('select.st3-select.full', {
          onchange: (e) => setWorld({ mode: e.target.value }),
        }, ...['studio', 'physical', 'gradient', 'color'].map((m) => h('option', { value: m, selected: w.mode === m }, m)))),
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: w.ground, onchange: (e) => setWorld({ ground: e.target.checked }) }),
          'Include Ground Floor in Path-Trace',
        ),
        h('div.st3-grid2',
          h('label.st3-field', h('span', 'Ground Color'), h('input.st3-color', { type: 'color', value: hexOf(w.groundColor, '#252932'), onchange: (e) => setWorld({ groundColor: e.target.value }) })),
          numInput('Roughness', w.groundRoughness ?? 0.55, 0.05, (groundRoughness) => setWorld({ groundRoughness })),
        ),
      );
      return;
    }

    if (state.selected.kind === 'camera') {
      const c = s.camera;
      const setCam = (camera) => applyOps([{ type: 'set_camera', camera }]);
      fill(inspector,
        h('div.st3-panel-head', 'Path-Trace Camera'),
        vec3Row('Position', c.position, 0.2, (position) => setCam({ position })),
        vec3Row('Look At', c.lookAt, 0.2, (lookAt) => setCam({ lookAt })),
        numInput('Field of View (°)', c.fov, 2, (fov) => setCam({ fov })),
      );
      return;
    }

    // Render & Animation
    const r = s.render;
    const a = s.animation;
    const setRender = (render) => applyOps([{ type: 'set_render', render }]);
    const setAnim = (animation) => applyOps([{ type: 'set_animation', animation }]);
    fill(inspector,
      h('div.st3-panel-head', 'Render & Animation'),
      h('div.st3-grid2',
        numInput('Width', r.width, 64, (width) => setRender({ width })),
        numInput('Height', r.height, 64, (height) => setRender({ height })),
        numInput('Samples (SPP)', r.spp, 8, (spp) => setRender({ spp })),
        numInput('Exposure', r.exposure, 0.2, (exposure) => setRender({ exposure })),
      ),
      h('label.st3-field', h('span', 'Tonemap'), h('select.st3-select.full', {
        onchange: (e) => setRender({ tonemap: e.target.value }),
      }, ...['agx', 'aces', 'filmic', 'none'].map((t) => h('option', { value: t, selected: r.tonemap === t }, t)))),
      h('div.st3-section',
        h('div.st3-section-label', 'Animation'),
        h('div.st3-grid2',
          numInput('Frames', a.frames, 12, (frames) => setAnim({ frames })),
          numInput('FPS', a.fps, 6, (fps) => setAnim({ fps })),
        ),
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: Boolean(a.orbitCamera), onchange: (e) => setAnim({ orbitCamera: e.target.checked }) }),
          '360° Orbit Camera',
        ),
        statusInfo.bobAvailable
          ? h('button.btn.primary', { type: 'button', style: { marginTop: '8px', width: '100%' }, disabled: state.rendering, onclick: () => runPathTrace('gif') }, 'Render Turntable GIF')
          : null,
      ),
    );
  }

  function renderHud() {
    const ev = state.lastEval;
    if (state.building) {
      fill(hud, h('span.st3-badge', 'Building geometry…'));
      return;
    }
    if (!ev) {
      fill(hud);
      return;
    }
    if (!ev.ok) {
      fill(hud, h('span.st3-badge.err', `Error: ${ev.error || 'Build failed'}`));
      return;
    }
    const parts = Object.values(ev.parts ?? {});
    const totalTris = parts.reduce((acc, p) => acc + (p.tris || 0), 0);
    const allSolid = parts.length > 0 && parts.every((p) => p.watertight && p.non_manifold_edges === 0);
    fill(hud,
      h('span.st3-badge', `${ev.engine === 'bob' ? 'Bob Engine' : 'Fallback'} · ${ev.elapsedMs} ms`),
      h('span.st3-badge', `${parts.length} part${parts.length === 1 ? '' : 's'} · ${totalTris.toLocaleString()} tris`),
      parts.length ? h('span.st3-badge.' + (allSolid ? 'ok' : 'warn'), allSolid ? '✓ Watertight Solid' : '⚠ Open Mesh') : null,
    );
  }

  function renderPipeDrawer() {
    const s = state.scene;
    if (!s) return;
    const isPipeMode = s.mode === 'pipe';
    const editor = h('textarea.st3-pipe-code', {
      spellcheck: 'false',
      readOnly: !isPipeMode,
      onkeydown: (e) => {
        if (isPipeMode && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          applyOps([{ type: 'set_pipe', pipe: editor.value, mode: 'pipe' }]);
        }
      },
    }, isPipeMode ? (s.customPipe ?? state.pipe) : state.pipe);
    fill(pipeDrawer,
      h('div.st3-pipe-head',
        h('span', isPipeMode ? 'Bob-Pipe Live Script (Ctrl+Enter to build)' : 'Compiled Bob-Pipe Preview (read-only in Visual Mode)'),
        h('div.st3-row-actions',
          !isPipeMode
            ? h('button.btn', {
                type: 'button',
                onclick: () => applyOps([{ type: 'set_pipe', pipe: state.pipe, mode: 'pipe' }]),
              }, 'Edit as Bob-Pipe')
            : h('button.btn.primary', {
                type: 'button',
                onclick: () => applyOps([{ type: 'set_pipe', pipe: editor.value, mode: 'pipe' }]),
              }, 'Run Script'),
          h('button.btn', {
            type: 'button',
            onclick: async () => {
              try {
                if (navigator.clipboard?.writeText) {
                  await navigator.clipboard.writeText(editor.value);
                } else {
                  editor.select();
                  document.execCommand('copy');
                }
                toast('Copied Bob-Pipe script');
              } catch {
                toast('Could not copy to clipboard', 'error');
              }
            },
          }, 'Copy'),
          h('button.btn', {
            type: 'button',
            onclick: () => { state.showPipe = !state.showPipe; renderPipeDrawer(); },
          }, state.showPipe ? 'Hide' : 'Show'),
        ),
      ),
      state.showPipe ? editor : null,
    );
  }

  function renderAll() {
    renderTopBar();
    renderOutliner();
    renderInspector();
    renderPipeDrawer();
    renderHud();
  }

  // Keyboard shortcuts
  const onKeyDown = (e) => {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      void doUndoRedo(e.shiftKey ? 'redo' : 'undo');
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      void doUndoRedo('redo');
    } else if (e.key.toLowerCase() === 'w') {
      state.wireframe = !state.wireframe;
      viewport.setWireframe(state.wireframe);
      renderTopBar();
    } else if (e.key.toLowerCase() === 'g') {
      state.grid = !state.grid;
      viewport.setGrid(state.grid);
      renderTopBar();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // Live SSE sync when an AI agent or another tab updates the project
  try {
    sse = new EventSource('/api/studio/3d/events');
    sse.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'updated' && state.scene && msg.projectId === state.scene.id && msg.revision !== state.scene.revision) {
          void loadProject(state.scene.id, { resetCamera: false, preserveSelection: true, background: true });
        } else if (msg.type === 'deleted' && state.scene && msg.projectId === state.scene.id) {
          void refreshProjectList({ background: true }).then(() => {
            if (state.projects.length) return loadProject(state.projects[0].id, { resetCamera: true, background: true });
          });
        }
      } catch {}
    };
  } catch {}

  await loadProject(projects[0].id, { resetCamera: true, build: false });

  return {
    el: root,
    title: '3D Studio',
    onShown() {
      void rebuildViewport({ resetCamera: true });
    },
    cleanup() {
      window.removeEventListener('keydown', onKeyDown);
      unsubLiveJobs();
      liveBoard.destroy();
      sse?.close();
      viewport.dispose();
    },
  };
}
