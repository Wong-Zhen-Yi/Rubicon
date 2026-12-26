// Live Build Jobs — real-time SSE subscriber, reusable Live Jobs board, and live 3D/image artifact previewer.
// Zero-bundler ES module reusing Rubicon's bundled Three.js (web/vendor/three.js) lazily on demand.
import { api, bytes, fill, h, icon, toast } from './lib.js';

const listeners = new Set();
let source = null;
let wanted = false;
let connected = false;
let snapshot = null;
let lastError = null;
let reconnectTimer = 0;

function emit() {
  const payload = { snapshot, connected, error: lastError };
  for (const fn of listeners) {
    try { fn(payload); } catch {}
  }
}

function openStream() {
  if (!wanted || source || document.hidden || !window.EventSource) return;
  clearTimeout(reconnectTimer);
  const es = new EventSource('/api/jobs/events');
  source = es;
  es.addEventListener('jobs', (ev) => {
    if (source !== es) return;
    try {
      snapshot = JSON.parse(ev.data);
      connected = true;
      lastError = null;
      emit();
    } catch {}
  });
  es.onopen = () => {
    if (source !== es) return;
    connected = true;
    lastError = null;
    emit();
  };
  es.onerror = () => {
    if (source !== es) return;
    connected = false;
    emit();
    if (es.readyState === EventSource.CLOSED) {
      source = null;
      if (wanted && !document.hidden) {
        reconnectTimer = setTimeout(openStream, 4000);
      }
    }
  };
}

function closeStream() {
  clearTimeout(reconnectTimer);
  reconnectTimer = 0;
  source?.close();
  source = null;
  connected = false;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeStream();
  else if (wanted) openStream();
});

export function startLiveJobs() {
  if (wanted) return;
  wanted = true;
  openStream();
  void refreshLiveJobs();
}

export function stopLiveJobs() {
  wanted = false;
  closeStream();
  snapshot = null;
  lastError = null;
  emit();
}

export async function refreshLiveJobs() {
  try {
    snapshot = await api('/api/jobs?limit=80');
    lastError = null;
    emit();
    return snapshot;
  } catch (err) {
    lastError = err?.message || 'Could not load live jobs';
    emit();
    return null;
  }
}

export function getLiveJobsState() {
  return { snapshot, connected, error: lastError };
}

export function subscribeLiveJobs(fn) {
  listeners.add(fn);
  fn(getLiveJobsState());
  return () => { listeners.delete(fn); };
}

export function activeLiveCounts(snap = snapshot) {
  const running = snap?.active?.total ?? 0;
  const queued = snap?.queued ?? 0;
  return { running, queued, total: running + queued };
}

export async function cancelLiveJob(id) {
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    if (res.cancelled) toast('Cancelled job');
    else toast('Job already finished');
    void refreshLiveJobs();
    return Boolean(res.cancelled);
  } catch (err) {
    toast(err?.message || 'Could not cancel job', 'error');
    return false;
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function liveElapsedMs(job) {
  if (job.status === 'running' && job.startedAt) {
    const t = Date.parse(job.startedAt);
    if (Number.isFinite(t)) return Math.max(0, Date.now() - t);
  }
  if (typeof job.elapsedMs === 'number') return job.elapsedMs;
  if (job.startedAt && job.finishedAt) {
    const d = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
    if (Number.isFinite(d) && d >= 0) return d;
  }
  return null;
}

const SOURCE_LABELS = {
  mcp: 'MCP',
  cli: 'CLI',
  studio3d: '3D Studio',
  server: 'Server',
  offload: 'Offload',
};

const LANE_LABELS = {
  local_heavy: 'Heavy',
  local_light: 'Light',
  offload: 'Offload',
};

const STATUS_LABELS = {
  running: 'Building',
  queued: 'Queued',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function cacheBustUrl(url, stamp) {
  if (!url) return '';
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${encodeURIComponent(stamp || Date.now())}`;
}

// ---------- Interactive 3D / Image Artifact Preview Modal ----------

class MiniModelPreview {
  constructor(canvas) {
    this.canvas = canvas;
    this.T = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.controls = null;
    this.modelRoot = null;
    this.envTex = null;
    this.draco = null;
    this.wireframe = false;
    this.framed = false;
    this.raf = 0;
    this.disposed = false;
    this.resizeObs = null;
  }

  async init() {
    const T = await import('./vendor/three.js');
    if (this.disposed) return;
    this.T = T;
    const renderer = new T.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = T.SRGBColorSpace;
    this.renderer = renderer;

    const scene = new T.Scene();
    scene.background = new T.Color(0x161a24);
    const pmrem = new T.PMREMGenerator(renderer);
    this.envTex = pmrem.fromScene(new T.RoomEnvironment(), 0.04).texture;
    scene.environment = this.envTex;
    pmrem.dispose();

    const hemi = new T.HemisphereLight(0xdce6ff, 0x262a34, 0.75);
    const key = new T.DirectionalLight(0xfff5e8, 1.35);
    key.position.set(4, 6, 5);
    const fillLight = new T.DirectionalLight(0xbcd3ff, 0.55);
    fillLight.position.set(-5, 3, -4);
    scene.add(hemi, key, fillLight, new T.GridHelper(10, 20, 0x454e66, 0x272d3d));

    const camera = new T.PerspectiveCamera(38, 1, 0.01, 500);
    camera.position.set(2.4, 1.8, 2.6);
    const controls = new T.OrbitControls(camera, this.canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.update();

    this.scene = scene;
    this.camera = camera;
    this.controls = controls;
    this.resize();
    this.resizeObs = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) this.resizeObs.observe(this.canvas.parentElement);

    const tick = () => {
      if (this.disposed) return;
      this.raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();
  }

  resize() {
    if (!this.renderer || !this.camera || !this.canvas.parentElement) return;
    const w = Math.max(120, this.canvas.parentElement.clientWidth);
    const hPx = Math.max(120, this.canvas.parentElement.clientHeight);
    this.renderer.setSize(w, hPx, false);
    this.camera.aspect = w / hPx;
    this.camera.updateProjectionMatrix();
  }

  async load(url, { resetCamera = false } = {}) {
    if (!this.T || !this.scene) await this.init();
    if (this.disposed) return;
    const T = this.T;
    const loader = new T.GLTFLoader();
    if (T.DRACOLoader) {
      if (!this.draco) this.draco = new T.DRACOLoader().setDecoderPath('/vendor/draco/');
      loader.setDRACOLoader(this.draco);
    }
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
      this.frame('iso');
      this.framed = true;
    }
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
  }

  frame(view = 'iso') {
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
    this.draco?.dispose();
    this.controls?.dispose();
    this.renderer?.dispose();
  }
}

let activeModalClose = null;

export function openLiveArtifactModal(job, initialArtifact) {
  activeModalClose?.();
  let currentJob = job;
  let currentArt = initialArtifact || job.artifacts?.find((a) => a.kind === 'model' || a.kind === 'image');
  if (!currentArt?.url) return;

  let viewer = null;
  let wireframe = false;
  let lastLoadedStamp = '';

  const headTitle = h('strong');
  const headStatus = h('span.st3-badge');
  const switcher = h('div.lj-modal-tabs');
  const controlsBar = h('div.lj-modal-controls');
  const stage = h('div.lj-modal-stage');
  const downloadBtn = h('a.btn', { download: currentArt.name, href: currentArt.url }, icon('download'), 'Download');
  const closeBtn = h('button.btn', { type: 'button', onclick: () => close() }, icon('close'), 'Close');

  const card = h('div.lj-modal-card',
    h('div.lj-modal-head',
      h('div.lj-modal-title', headTitle, headStatus),
      h('div.st3-row-actions', downloadBtn, closeBtn),
    ),
    switcher,
    controlsBar,
    stage,
  );
  const overlay = h('div.lj-modal-overlay', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': `Live artifact preview: ${currentArt.name}`,
    onclick: (e) => { if (e.target === overlay) close(); },
  }, card);

  function renderSwitcher() {
    const previewable = (currentJob.artifacts ?? []).filter((a) => a.url && (a.kind === 'model' || a.kind === 'image'));
    if (previewable.length <= 1) {
      switcher.hidden = true;
      fill(switcher);
      return;
    }
    switcher.hidden = false;
    fill(switcher, previewable.map((a) => h('button.st3-pill' + (a.id === currentArt.id ? '.active' : ''), {
      type: 'button',
      onclick: () => {
        currentArt = a;
        lastLoadedStamp = '';
        void showCurrent({ resetCamera: true });
      },
    }, a.name)));
  }

  async function showCurrent({ resetCamera = false } = {}) {
    if (!currentArt?.url) return;
    headTitle.textContent = `${currentJob.label} — ${currentArt.name}`;
    headStatus.className = 'st3-badge ' + (currentJob.status === 'done' ? 'ok' : currentJob.status === 'failed' ? 'err' : 'warn');
    headStatus.textContent = STATUS_LABELS[currentJob.status] || currentJob.status;
    downloadBtn.href = currentArt.url;
    downloadBtn.download = currentArt.name;
    renderSwitcher();

    const stamp = `${currentArt.id}:${currentArt.updatedAt || currentJob.finishedAt || currentJob.progress || ''}`;
    if (stamp === lastLoadedStamp) return;
    lastLoadedStamp = stamp;
    const url = cacheBustUrl(currentArt.url, currentArt.updatedAt || Date.now());

    if (currentArt.kind === 'image') {
      if (viewer) { viewer.dispose(); viewer = null; }
      controlsBar.hidden = true;
      fill(controlsBar);
      fill(stage, h('img.lj-modal-img', { src: url, alt: currentArt.name }));
      return;
    }

    controlsBar.hidden = false;
    fill(controlsBar,
      h('div.st3-cam-pills', ...['iso', 'front', 'right', 'top'].map((v) =>
        h('button.st3-pill', { type: 'button', onclick: () => viewer?.frame(v) }, v.toUpperCase()),
      )),
      h('button.btn', {
        type: 'button',
        onclick: (e) => {
          wireframe = !wireframe;
          viewer?.setWireframe(wireframe);
          e.currentTarget.classList.toggle('primary', wireframe);
        },
      }, icon('wire'), 'Wireframe'),
      h('span.muted.small', 'Drag to orbit · Scroll to zoom · Auto-updates on rebuild'),
    );

    if (!viewer) {
      const canvas = h('canvas.st3-canvas');
      fill(stage, canvas);
      viewer = new MiniModelPreview(canvas);
    }
    try {
      await viewer.load(url, { resetCamera });
    } catch (err) {
      fill(stage, h('p.error-text', `Could not load 3D model: ${err?.message || err}`));
    }
  }

  const unsub = subscribeLiveJobs(({ snapshot: snap }) => {
    const updated = snap?.jobs?.find((j) => j.id === currentJob.id);
    if (!updated) return;
    currentJob = updated;
    const match = updated.artifacts?.find((a) => a.id === currentArt.id)
      || updated.artifacts?.find((a) => a.name === currentArt.name);
    if (match) currentArt = match;
    void showCurrent({ resetCamera: false });
  });

  const onKey = (e) => { if (e.key === 'Escape') close(); };
  window.addEventListener('keydown', onKey);
  document.body.append(overlay);
  void showCurrent({ resetCamera: true });

  function close() {
    window.removeEventListener('keydown', onKey);
    unsub();
    viewer?.dispose();
    viewer = null;
    overlay.remove();
    if (activeModalClose === close) activeModalClose = null;
  }
  activeModalClose = close;
}

// ---------- Reusable Live Build Jobs Board ----------

export function createLiveJobsBoard(opts = {}) {
  const compact = Boolean(opts.compact);
  const root = h('div.lj-board' + (compact ? '.compact' : ''));
  let filter = opts.defaultFilter || 'all'; // 'all' | 'active' | 'done' | 'failed'
  let latest = getLiveJobsState();
  let tickTimer = 0;

  function syncTicker() {
    const hasRunning = Boolean(latest.snapshot?.jobs?.some((j) => j.status === 'running'));
    if (hasRunning && !tickTimer) {
      tickTimer = setInterval(() => {
        for (const el of root.querySelectorAll('[data-live-start]')) {
          const started = Number(el.dataset.liveStart);
          if (Number.isFinite(started)) el.textContent = formatDuration(Date.now() - started);
        }
      }, 500);
    } else if (!hasRunning && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
  }

  function renderJobCard(job) {
    const isRunning = job.status === 'running';
    const isQueued = job.status === 'queued';
    const elapsed = liveElapsedMs(job);
    const startMs = isRunning && job.startedAt ? Date.parse(job.startedAt) : null;
    const statusCls = job.status === 'done' ? 'ok' : job.status === 'failed' ? 'err' : isRunning ? 'live' : 'warn';
    const hasProgressRatio = typeof job.progressTotal === 'number' && job.progressTotal > 0;
    const pct = hasProgressRatio
      ? Math.max(0, Math.min(100, Math.round(((job.progressDone ?? 0) / job.progressTotal) * 100)))
      : null;

    const previewImages = (job.artifacts ?? []).filter((a) => a.kind === 'image' && a.url);
    const previewModels = (job.artifacts ?? []).filter((a) => a.kind === 'model' && a.url);
    const otherFiles = (job.artifacts ?? []).filter((a) => a.kind === 'file' && a.url);

    // Prefer a combined GLB first when launching 3D preview
    const primaryModel = previewModels.find((m) => /combined|all|full/i.test(m.name)) || previewModels[0];

    return h('article.lj-job-card' + (isRunning ? '.is-running' : isQueued ? '.is-queued' : ''),
      { 'data-job-id': job.id, 'data-status': job.status },
      h('div.lj-job-head',
        h('div.lj-job-title-wrap',
          isRunning ? h('span.lj-dot.pulse', { 'aria-hidden': 'true' }) : null,
          h('strong.lj-job-label', job.label || job.kind),
          h('span.st3-tag', SOURCE_LABELS[job.source] || job.source || 'Job'),
          h('span.lj-meta-pill', job.device ? `${LANE_LABELS[job.lane] || job.lane} → ${job.device}` : (LANE_LABELS[job.lane] || job.lane)),
          !compact && job.estimatedMemMb ? h('span.lj-meta-pill', `${job.estimatedMemMb} MB`) : null,
        ),
        h('div.lj-job-actions',
          elapsed !== null
            ? h('span.lj-elapsed', startMs ? { 'data-live-start': String(startMs) } : null, formatDuration(elapsed))
            : null,
          h('span.st3-badge.' + statusCls, STATUS_LABELS[job.status] || job.status),
          job.cancellable && (isRunning || isQueued)
            ? h('button.btn.small', { type: 'button', onclick: () => void cancelLiveJob(job.id) }, 'Cancel')
            : null,
        ),
      ),

      (isRunning || isQueued)
        ? h('div.lj-progress-wrap',
            h('div.lj-progress-bar' + (pct === null && isRunning ? '.indeterminate' : ''),
              h('div.lj-progress-fill', { style: { width: pct !== null ? `${pct}%` : (isQueued ? '0%' : '38%') } }),
            ),
            h('div.lj-progress-text',
              job.waitReason
                ? job.waitReason
                : job.progress
                  ? job.progress
                  : isQueued
                    ? 'Queued — waiting for slot…'
                    : `Running ${job.kind}…`,
            ),
          )
        : null,

      !isRunning && !isQueued && (job.summary || job.progress)
        ? h('div.muted.small', job.summary || job.progress)
        : null,

      job.error ? h('p.error-text.small', { style: { margin: '0' } }, job.error) : null,

      // Multi-part build checklist (studio3d_build_parts)
      job.parts?.length
        ? h('div.lj-parts-grid', job.parts.map((part) => {
            const partArt = part.artifactId
              ? job.artifacts?.find((a) => a.id === part.artifactId && a.url)
              : null;
            const mark = part.status === 'built' ? '✓' : part.status === 'unchanged' ? '=' : part.status === 'failed' ? '✗' : '○';
            const cls = part.status === 'failed' ? 'err' : part.status === 'built' ? 'ok' : 'muted';
            const tris = typeof part.triangles === 'number' ? ` · ${part.triangles.toLocaleString()} tris` : '';
            const openWarn = part.closed === false ? ' ⚠' : '';
            const elTag = partArt ? 'button.lj-part-chip.' + cls : 'span.lj-part-chip.' + cls;
            return h(elTag, {
              ...(partArt ? { type: 'button', title: `Preview ${part.name} in 3D`, onclick: () => openLiveArtifactModal(job, partArt) } : {}),
              title: part.error || `${part.name}: ${part.status}${tris}`,
            }, `${mark} ${part.name}${tris}${openWarn}`);
          }))
        : null,

      // Output previews & actions
      (previewImages.length || previewModels.length || otherFiles.length)
        ? h('div.lj-artifacts',
            previewImages.slice(0, 4).map((img) =>
              h('button.lj-thumb-btn', {
                type: 'button',
                title: `View ${img.name}`,
                onclick: () => openLiveArtifactModal(job, img),
              }, h('img.lj-thumb', { src: cacheBustUrl(img.url, img.updatedAt || job.finishedAt), alt: img.name })),
            ),
            primaryModel
              ? h('button.btn.small.primary', {
                  type: 'button',
                  onclick: () => openLiveArtifactModal(job, primaryModel),
                }, icon('cube'), previewModels.length > 1 ? `Preview 3D (${previewModels.length})` : `Preview ${primaryModel.name}`)
              : null,
            ...otherFiles.slice(0, 3).map((f) =>
              h('a.btn.small', { href: f.url, download: f.name }, icon('download'), `${f.name}${f.bytes ? ` (${bytes(f.bytes)})` : ''}`),
            ),
          )
        : null,
    );
  }

  function render() {
    const snap = latest.snapshot;
    const allJobs = snap?.jobs ?? [];
    const activeCount = activeLiveCounts(snap);

    const sorted = [...allJobs].sort((a, b) => {
      const rank = (s) => (s === 'running' ? 0 : s === 'queued' ? 1 : 2);
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      return (b.createdAt || '').localeCompare(a.createdAt || '');
    });

    const filtered = sorted.filter((j) => {
      if (filter === 'active') return j.status === 'running' || j.status === 'queued';
      if (filter === 'done') return j.status === 'done';
      if (filter === 'failed') return j.status === 'failed' || j.status === 'cancelled';
      return true;
    });

    const mem = snap?.memory;
    const lim = snap?.limits;
    const act = snap?.active;
    const usedPct = mem ? Math.max(0, Math.min(100, Math.round(mem.usedPct || 0))) : 0;

    const header = h('div.lj-header',
      h('div.lj-header-left',
        h('span.lj-dot' + (activeCount.running > 0 ? '.pulse' : latest.connected ? '.ok' : '')),
        h('h2.lj-title', opts.title || 'Live Build Jobs'),
        activeCount.running > 0
          ? h('span.st3-badge.live', `${activeCount.running} building`)
          : h('span.st3-badge', latest.connected ? 'Live' : 'Connecting…'),
        activeCount.queued > 0 ? h('span.st3-badge.warn', `${activeCount.queued} queued`) : null,
      ),
      h('div.lj-header-right',
        !compact
          ? h('div.st3-cam-pills',
              ...[['all', `All (${allJobs.length})`], ['active', `Active (${activeCount.total})`], ['done', 'Done'], ['failed', 'Failed']].map(([id, label]) =>
                h('button.st3-pill' + (filter === id ? '.active' : ''), {
                  type: 'button',
                  onclick: () => { filter = id; render(); },
                }, label),
              ),
            )
          : null,
        opts.showHeaderLink
          ? h('a.btn.small', { href: '#/studio/compute' }, 'Open Compute & Link')
          : h('button.btn.small', { type: 'button', onclick: () => void refreshLiveJobs() }, icon('refresh'), 'Refresh'),
      ),
    );

    const resourceStrip = !compact && mem && lim && act
      ? h('div.lj-resources',
          h('div.lj-mem-box',
            h('div.lj-mem-head',
              h('span', `RAM: ${(mem.availableMb / 1024).toFixed(1)} GB free / ${(mem.totalMb / 1024).toFixed(1)} GB`),
              h('span.muted.small', `${usedPct}% used · ${act.committedLocalMb} MB reserved${snap.underMemoryPressure ? ' · Low RAM' : ''}`),
            ),
            h('div.lj-mem-bar',
              h('div.lj-mem-fill' + (snap.underMemoryPressure ? '.warn' : ''), { style: { width: `${usedPct}%` } }),
            ),
          ),
          h('div.lj-lanes',
            h('span.lj-lane-pill', `Heavy ${act.localHeavy}/${lim.maxLocalHeavy}`),
            h('span.lj-lane-pill', `Light ${act.localLight}/${lim.maxLocalLight}`),
            h('span.lj-lane-pill', `Offload ${act.offload}`),
            h('span.lj-lane-pill', `Queued ${snap.queued}`),
          ),
        )
      : null;

    const maxShown = compact ? 5 : 30;
    const shown = filtered.slice(0, maxShown);
    const listEl = shown.length
      ? h('div.lj-list', shown.map(renderJobCard))
      : h('p.muted.small.lj-empty',
          filter === 'active'
            ? 'No builds running right now. 3D Studio, Bob-Pipe, MCP, CLI, and offloaded jobs appear here live as they build.'
            : 'No live build jobs yet. Start a 3D build, render, parts batch, or MCP/CLI job and watch it stream here in real time.',
        );

    fill(root, header, resourceStrip, listEl);
    syncTicker();
  }

  const unsub = subscribeLiveJobs((next) => {
    latest = next;
    render();
  });

  return {
    el: root,
    destroy() {
      unsub();
      if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
    },
  };
}
