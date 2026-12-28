// Rubicon Broadcast Studio — Streamlined, intuitive live recording & streaming studio.
// Features a clean 3-column layout, reliable Window/Screen picker (native Electron desktopCapturer
// + browser getDisplayMedia fallback), direct canvas drag/resize, simple audio mixer, and Recordings vault.
import { api, bytes, clock, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';
import {
  computeSnappedBox,
  ObsAudioMixer,
  ObsCompositor,
  ObsOutputController,
} from './obs-engine.js';

const SIMPLE_SOURCES = [
  { type: 'screen', label: 'Window / Screen', icon: 'laptop' },
  { type: 'camera', label: 'Camera', icon: 'video' },
  { type: 'audio_input', label: 'Microphone', icon: 'mic' },
  { type: 'media', label: 'Video Clip', icon: 'film' },
  { type: 'image', label: 'Image / Logo', icon: 'image' },
  { type: 'text', label: 'Text Overlay', icon: 'edit' },
];

const STREAM_SERVICES = [
  { id: 'twitch', name: 'Twitch', defaultUrl: 'rtmp://live.twitch.tv/app' },
  { id: 'youtube', name: 'YouTube Live', defaultUrl: 'rtmp://a.rtmp.youtube.com/live2' },
  { id: 'kick', name: 'Kick', defaultUrl: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app' },
  { id: 'custom_rtmp', name: 'Custom RTMP', defaultUrl: 'rtmp://127.0.0.1:1935/live' },
];

function uid(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function clamp(n, lo, hi) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

function makeDefaultSource(type, canvasW, canvasH) {
  const id = uid('src');
  const label = SIMPLE_SOURCES.find((c) => c.type === type)?.label || type;
  const base = {
    id,
    name: label,
    type,
    visible: true,
    locked: false,
    muted: type !== 'audio_input' && type !== 'screen' && type !== 'media',
    solo: false,
    volume: 1,
    pan: 0,
    monitor: 'off',
    transform: {
      x: 0,
      y: 0,
      width: canvasW,
      height: canvasH,
      rotation: 0,
      opacity: 1,
      borderRadius: 0,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      cropLeft: 0,
      flipX: false,
      flipY: false,
      fitMode: 'contain',
    },
    filters: [],
    settings: {},
  };

  if (type === 'camera') {
    base.transform = {
      ...base.transform,
      x: Math.round(canvasW * 0.72),
      y: Math.round(canvasH * 0.62),
      width: Math.round(canvasW * 0.24),
      height: Math.round(canvasH * 0.32),
      borderRadius: 16,
      fitMode: 'cover',
    };
    base.settings = { borderColor: '#f2b544', borderWidth: 3 };
  } else if (type === 'audio_input') {
    base.transform = { ...base.transform, width: 0, height: 0 };
  } else if (type === 'text') {
    base.transform = {
      ...base.transform,
      x: Math.round(canvasW * 0.05),
      y: Math.round(canvasH * 0.8),
      width: Math.round(canvasW * 0.42),
      height: Math.round(canvasH * 0.12),
      borderRadius: 12,
    };
    base.settings = {
      text: 'LIVE TITLE',
      subtitle: 'Rubicon Broadcast',
      fontFamily: 'system-ui, sans-serif',
      fontSize: 42,
      color: '#ebe6da',
      accentColor: '#f2b544',
      bgColor: 'rgba(20,24,35,0.84)',
      align: 'left',
      shadow: true,
      lowerThird: true,
    };
  } else if (type === 'image') {
    base.transform = {
      ...base.transform,
      x: Math.round(canvasW * 0.1),
      y: Math.round(canvasH * 0.1),
      width: Math.round(canvasW * 0.35),
      height: Math.round(canvasH * 0.35),
      fitMode: 'contain',
    };
    base.settings = { url: '' };
  } else if (type === 'media') {
    base.settings = { url: '', loop: true, autoplay: true, speed: 1 };
  }
  return base;
}

export async function obsStudioView() {
  const audio = new ObsAudioMixer();
  const compositor = new ObsCompositor(audio);

  const st = {
    status: null,
    collections: [],
    collection: null,
    profiles: [],
    recordings: [],
    studioMode: false,
    rightTab: 'source', // 'source' | 'recordings'
    selectedSourceId: null,
    devices: { video: [], audio: [] },
    activeGuides: [],
    settingsOpen: false,
    windowPicker: null, // null | { sourceId, sources, loading, includeAudio }
    previewRecording: null,
    busyAction: false,
    includeSystemAudio: false,
  };

  let saveTimer = 0;
  let meterTimer = 0;
  let sse = null;

  const output = new ObsOutputController(compositor, audio, () => {
    renderHeader();
    renderFooter();
  });
  output.onBroadcastError = (msg) => toast(msg, 'error');

  compositor.onStreamChange = () => {
    renderLeft();
    renderStage();
    renderRight();
    renderAudioBar();
  };

  compositor.getModel = () => ({
    collection: st.collection,
    studioMode: st.studioMode,
    selectedSourceId: st.selectedSourceId,
    safeZones: false,
    snapGuides: true,
    activeGuides: st.activeGuides,
  });

  const topBar = h('div.obs-header');
  const stageHost = h('div.obs-center');
  const audioBar = h('div.obs-bottom');
  const centerWrap = h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1', minWidth: '0', minHeight: '0' } }, stageHost, audioBar);
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioObs',
    className: 'obs-body',
    left: { title: 'Scenes & Sources', iconName: 'list', className: 'obs-left' },
    center: centerWrap,
    right: { title: 'Properties', iconName: 'gear', className: 'obs-right' },
  });
  const leftDock = cols.left.body;
  const rightDock = cols.right.body;
  const footerBar = h('div.obs-footer');
  const modalHost = h('div.obs-modal-host');

  const assetUploadInput = h('input', {
    type: 'file',
    accept: 'image/*,video/*,audio/*',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) await uploadAssetForSelected(file);
    },
  });

  const root = h('section.studio-page.obs-root', assetUploadInput, topBar, cols.el, footerBar, modalHost);

  function activeProfile() {
    const id = st.status?.state?.activeProfileId;
    return st.profiles.find((p) => p.id === id) || st.profiles[0] || null;
  }

  function editableScene() {
    if (!st.collection?.scenes?.length) return null;
    const id = st.studioMode
      ? (st.collection.previewSceneId || st.collection.activeSceneId)
      : st.collection.activeSceneId;
    return st.collection.scenes.find((s) => s.id === id) || st.collection.scenes[0];
  }

  function selectedSource() {
    const scn = editableScene();
    if (!scn || !st.selectedSourceId) return null;
    return scn.sources.find((s) => s.id === st.selectedSourceId) || null;
  }

  function syncResolution() {
    const p = activeProfile();
    if (!p) return;
    compositor.setResolution(p.video.baseWidth, p.video.baseHeight, p.video.fps);
  }

  function scheduleSave() {
    if (!st.collection) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (!st.collection) return;
      try {
        const res = await api(`/api/studio/obs/collections/${encodeURIComponent(st.collection.id)}`, {
          method: 'PUT',
          body: st.collection,
        });
        st.collection = res.collection;
      } catch {}
    }, 350);
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      st.devices.video = list.filter((d) => d.kind === 'videoinput');
      st.devices.audio = list.filter((d) => d.kind === 'audioinput');
    } catch {}
  }

  async function refreshAll() {
    const [status, colsResp, profsResp, recsResp] = await Promise.all([
      api('/api/studio/obs/status'),
      api('/api/studio/obs/collections'),
      api('/api/studio/obs/profiles'),
      api('/api/studio/obs/recordings'),
    ]);
    st.status = status;
    st.collections = colsResp.collections || [];
    st.profiles = profsResp.profiles || [];
    st.recordings = recsResp.recordings || [];
    const targetId = status.activeCollectionId || st.collections[0]?.id;
    if (targetId && (!st.collection || st.collection.id !== targetId)) {
      const detail = await api(`/api/studio/obs/collections/${encodeURIComponent(targetId)}`);
      st.collection = detail.collection;
    }
    syncResolution();
    const scn = editableScene();
    if (scn && !st.selectedSourceId) {
      st.selectedSourceId = scn.sources.find((s) => s.type === 'screen')?.id || scn.sources[0]?.id || null;
    }
  }

  // ---------- Window / Screen Picker (Desktop IPC + Browser fallback) ----------

  async function startScreenCapture(src) {
    if (window.rubiconDesktop?.listCaptureSources) {
      st.windowPicker = { sourceId: src.id, sources: [], loading: true, includeAudio: st.includeSystemAudio };
      renderModals();
      try {
        const sources = await window.rubiconDesktop.listCaptureSources();
        if (st.windowPicker) {
          st.windowPicker.sources = sources;
          st.windowPicker.loading = false;
          renderModals();
        }
      } catch (err) {
        st.windowPicker = null;
        renderModals();
        toast(err.message || 'Could not list open windows', 'error');
      }
      return;
    }

    // Standard browser path (with audio fallback inside compositor.captureScreen)
    try {
      const label = await compositor.captureScreen(src.id, { audio: st.includeSystemAudio });
      src.name = label || src.name;
      src.visible = true;
      scheduleSave();
      renderAll();
      toast(`Capturing: ${label}`);
    } catch (err) {
      toast(err.message || 'Window/screen capture failed', 'error');
    }
  }

  async function pickDesktopSource(desktopSource) {
    const picker = st.windowPicker;
    if (!picker) return;
    const scn = editableScene();
    const src = scn?.sources.find((s) => s.id === picker.sourceId);
    const wantAudio = picker.includeAudio;
    st.includeSystemAudio = wantAudio;
    st.windowPicker = null;
    renderModals();
    if (!src) return;
    try {
      const label = await compositor.captureScreen(src.id, {
        audio: wantAudio,
        desktopSourceId: desktopSource.id,
      });
      src.name = desktopSource.name || label || src.name;
      src.visible = true;
      scheduleSave();
      renderAll();
      toast(`Capturing: ${src.name}`);
    } catch (err) {
      toast(err.message || 'Could not capture selected window', 'error');
    }
  }

  async function startCameraCapture(src) {
    try {
      const label = await compositor.captureCamera(src.id, src.settings?.deviceId || '');
      await refreshDevices();
      toast(`Camera connected: ${label}`);
      renderAll();
    } catch (err) {
      toast(err.message || 'Could not access camera', 'error');
    }
  }

  async function startMicCapture(src) {
    try {
      const label = await compositor.captureAudioInput(src.id, src.settings?.deviceId || '');
      await refreshDevices();
      toast(`Microphone connected: ${label}`);
      renderAll();
    } catch (err) {
      toast(err.message || 'Could not access microphone', 'error');
    }
  }

  async function uploadAssetForSelected(file) {
    const src = selectedSource();
    if (!src) return;
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(`/api/studio/obs/assets/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'rubicon', 'Content-Type': file.type || 'application/octet-stream' },
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      src.settings = { ...(src.settings || {}), url: data.asset.url };
      src.name = file.name.replace(/\.[^.]+$/, '') || src.name;
      scheduleSave();
      renderAll();
      toast(`Loaded "${file.name}"`);
    } catch (err) {
      toast(err.message || 'Upload failed', 'error');
    }
  }

  // ---------- Scene & Source Actions ----------

  function switchScene(sceneId) {
    if (!st.collection) return;
    const prev = st.collection.activeSceneId;
    if (st.studioMode) {
      st.collection.previewSceneId = sceneId;
    } else {
      if (prev !== sceneId) compositor.triggerTransition(prev, sceneId, 'fade', 250);
      st.collection.activeSceneId = sceneId;
    }
    const scn = editableScene();
    st.selectedSourceId = scn?.sources[0]?.id || null;
    scheduleSave();
    renderAll();
  }

  function transitionPreviewToProgram() {
    if (!st.collection) return;
    const fromId = st.collection.activeSceneId;
    const toId = st.collection.previewSceneId;
    if (!toId || fromId === toId) return;
    compositor.triggerTransition(fromId, toId, 'fade', 250);
    st.collection.activeSceneId = toId;
    st.collection.previewSceneId = fromId;
    scheduleSave();
    renderAll();
  }

  function addScene() {
    if (!st.collection) return;
    const p = activeProfile();
    const id = uid('scn');
    const idx = st.collection.scenes.length + 1;
    st.collection.scenes.push({
      id,
      name: `Scene ${idx}`,
      sources: [makeDefaultSource('screen', p?.video?.baseWidth || 1920, p?.video?.baseHeight || 1080)],
    });
    switchScene(id);
  }

  function deleteScene(sceneId) {
    if (!st.collection || st.collection.scenes.length <= 1) return;
    const scn = st.collection.scenes.find((s) => s.id === sceneId);
    for (const src of scn?.sources || []) compositor.releaseStream(src.id);
    st.collection.scenes = st.collection.scenes.filter((s) => s.id !== sceneId);
    if (st.collection.activeSceneId === sceneId) st.collection.activeSceneId = st.collection.scenes[0].id;
    if (st.collection.previewSceneId === sceneId) st.collection.previewSceneId = st.collection.scenes[0].id;
    scheduleSave();
    renderAll();
  }

  async function addSource(type) {
    const scn = editableScene();
    if (!scn) return;
    const p = activeProfile();
    const src = makeDefaultSource(type, p?.video?.baseWidth || 1920, p?.video?.baseHeight || 1080);
    scn.sources.push(src);
    st.selectedSourceId = src.id;
    st.rightTab = 'source';
    scheduleSave();
    renderAll();
    if (type === 'screen') await startScreenCapture(src);
    else if (type === 'camera') await startCameraCapture(src);
    else if (type === 'audio_input') await startMicCapture(src);
  }

  function deleteSource(sourceId) {
    const scn = editableScene();
    if (!scn) return;
    compositor.releaseStream(sourceId);
    scn.sources = scn.sources.filter((s) => s.id !== sourceId);
    if (st.selectedSourceId === sourceId) st.selectedSourceId = scn.sources[0]?.id || null;
    scheduleSave();
    renderAll();
  }

  function moveSource(sourceId, dir) {
    const scn = editableScene();
    if (!scn) return;
    const idx = scn.sources.findIndex((s) => s.id === sourceId);
    const next = idx + dir;
    if (idx < 0 || next < 0 || next >= scn.sources.length) return;
    const [item] = scn.sources.splice(idx, 1);
    scn.sources.splice(next, 0, item);
    scheduleSave();
    renderLeft();
  }

  // ---------- Recording & Live Broadcast ----------

  async function toggleRecord() {
    if (st.busyAction) return;
    st.busyAction = true;
    renderHeader();
    try {
      if (output.isRecording) {
        const saved = await output.stopRecording();
        if (saved) {
          toast(`Saved recording: ${saved.filename}`);
          const recs = await api('/api/studio/obs/recordings');
          st.recordings = recs.recordings || [];
          st.rightTab = 'recordings';
          renderRight();
        }
      } else {
        const p = activeProfile();
        output.startRecording({
          videoBitrateKbps: p?.output?.recordBitrateKbps || 8000,
          autoRemux: st.status?.local && p?.output?.recordFormat === 'mp4',
        });
        toast('Recording started');
      }
    } catch (err) {
      toast(err.message || 'Recording failed', 'error');
    } finally {
      st.busyAction = false;
      renderHeader();
      renderFooter();
    }
  }

  async function toggleStream() {
    if (st.busyAction) return;
    if (!st.status?.local) {
      toast('Live streaming must be started on the computer running Rubicon.', 'error');
      return;
    }
    st.busyAction = true;
    renderHeader();
    try {
      if (output.isStreaming) {
        await output.stopBroadcast();
        toast('Stream stopped');
      } else {
        const p = activeProfile();
        await output.startBroadcast({
          mode: 'stream',
          profileId: p?.id,
          localHls: true,
          videoBitrateKbps: p?.output?.videoBitrateKbps || 6000,
        });
        toast('You are live');
      }
    } catch (err) {
      toast(err.message || 'Could not start stream', 'error');
    } finally {
      st.busyAction = false;
      renderHeader();
      renderFooter();
    }
  }

  // ---------- Direct Canvas Drag & Resize ----------

  function attachCanvasInteraction(canvas) {
    let drag = null;

    function canvasPoint(e) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * compositor.width,
        y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * compositor.height,
      };
    }

    function hitHandle(src, pt) {
      const t = src.transform;
      const r = 24;
      const corners = [
        ['nw', t.x, t.y],
        ['ne', t.x + t.width, t.y],
        ['se', t.x + t.width, t.y + t.height],
        ['sw', t.x, t.y + t.height],
      ];
      for (const [k, hx, hy] of corners) {
        if (Math.hypot(pt.x - hx, pt.y - hy) <= r) return k;
      }
      return null;
    }

    canvas.addEventListener('pointerdown', (e) => {
      const scn = editableScene();
      if (!scn) return;
      const pt = canvasPoint(e);
      const cur = selectedSource();
      if (cur && !cur.locked && cur.type !== 'audio_input') {
        const handle = hitHandle(cur, pt);
        if (handle) {
          drag = { mode: handle, src: cur, start: pt, orig: { ...cur.transform } };
          canvas.setPointerCapture(e.pointerId);
          return;
        }
      }
      for (let i = scn.sources.length - 1; i >= 0; i--) {
        const s = scn.sources[i];
        if (!s.visible || s.locked || s.type === 'audio_input') continue;
        const t = s.transform;
        if (pt.x >= t.x && pt.x <= t.x + t.width && pt.y >= t.y && pt.y <= t.y + t.height) {
          st.selectedSourceId = s.id;
          drag = { mode: 'move', src: s, start: pt, orig: { ...t } };
          canvas.setPointerCapture(e.pointerId);
          renderLeft();
          renderRight();
          return;
        }
      }
      st.selectedSourceId = null;
      renderLeft();
      renderRight();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const pt = canvasPoint(e);
      const dx = pt.x - drag.start.x;
      const dy = pt.y - drag.start.y;
      const o = drag.orig;
      if (drag.mode === 'move') {
        const snapped = computeSnappedBox(
          { x: o.x + dx, y: o.y + dy, width: o.width, height: o.height },
          compositor.width,
          compositor.height,
        );
        drag.src.transform.x = Math.round(snapped.x);
        drag.src.transform.y = Math.round(snapped.y);
        st.activeGuides = snapped.guides;
      } else {
        let nx = o.x;
        let ny = o.y;
        let nw = o.width;
        let nh = o.height;
        if (drag.mode.includes('e')) nw = Math.max(40, o.width + dx);
        if (drag.mode.includes('s')) nh = Math.max(40, o.height + dy);
        if (drag.mode.includes('w')) { nw = Math.max(40, o.width - dx); nx = o.x + (o.width - nw); }
        if (drag.mode.includes('n')) { nh = Math.max(40, o.height - dy); ny = o.y + (o.height - nh); }
        drag.src.transform.x = Math.round(nx);
        drag.src.transform.y = Math.round(ny);
        drag.src.transform.width = Math.round(nw);
        drag.src.transform.height = Math.round(nh);
      }
    });

    const endDrag = () => {
      if (!drag) return;
      drag = null;
      st.activeGuides = [];
      scheduleSave();
      renderRight();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  // ---------- Renderers ----------

  function renderHeader() {
    const scenes = st.collection?.scenes || [];
    fill(topBar,
      h('div.st3-group',
        h('h1.st3-title', icon('broadcast'), 'Broadcast Studio'), cols.focusButton,
        scenes.length > 1
          ? h('div.obs-mode-pills',
              ...scenes.map((scn) =>
                h('button.st3-pill' + (scn.id === st.collection.activeSceneId ? '.active' : ''), {
                  type: 'button',
                  onclick: () => switchScene(scn.id),
                }, scn.name),
              ),
            )
          : null,
      ),
      h('div.st3-group',
        h('button.btn.small' + (st.studioMode ? '.primary' : ''), {
          type: 'button',
          onclick: () => { st.studioMode = !st.studioMode; renderAll(); },
        }, st.studioMode ? 'Studio Mode: On' : 'Studio Mode'),
        st.studioMode
          ? h('button.btn.small.primary', { type: 'button', onclick: transitionPreviewToProgram }, 'Transition →')
          : null,
        h('button.btn.small' + (output.isRecording ? '.danger' : '.primary'), {
          type: 'button',
          disabled: st.busyAction,
          onclick: toggleRecord,
        }, output.isRecording ? `Stop Rec (${clock(output.recordElapsedSec)})` : 'Record'),
        h('button.btn.small' + (output.isStreaming ? '.danger' : ''), {
          type: 'button',
          disabled: st.busyAction || !st.status?.local,
          onclick: toggleStream,
        }, output.isStreaming ? `Stop Live (${clock(output.streamElapsedSec)})` : 'Go Live'),
        h('button.btn.small', {
          type: 'button',
          onclick: () => { st.settingsOpen = true; renderModals(); },
        }, icon('gear'), 'Settings'),
      ),
    );
  }

  function renderLeft() {
    const scn = editableScene();
    const scenes = st.collection?.scenes || [];
    fill(leftDock,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-head',
          h('span.st3-section-label', 'Scenes'),
          h('button.btn.small', { type: 'button', onclick: addScene }, icon('plus'), 'New'),
        ),
        h('div.obs-list',
          ...scenes.map((s) => {
            const isLive = s.id === st.collection.activeSceneId;
            const isPreview = st.studioMode && s.id === st.collection.previewSceneId;
            return h('div.obs-row' + (isLive ? '.active' : isPreview ? '.preview' : ''),
              h('button.obs-row-name', {
                type: 'button', 'aria-pressed': String(st.studioMode ? isPreview : isLive), onclick: () => switchScene(s.id),
              }, s.name),
              isLive ? h('span.obs-tag.live', 'LIVE') : isPreview ? h('span.obs-tag', 'PVW') : null,
              scenes.length > 1
                ? h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Delete scene',
                    onclick: (e) => { e.stopPropagation(); deleteScene(s.id); },
                  }, '×')
                : null,
            );
          }),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Add Source'),
        h('div.obs-quick-add',
          ...SIMPLE_SOURCES.map((item) =>
            h('button.btn.small', {
              type: 'button',
              onclick: () => void addSource(item.type),
            }, icon(item.icon), item.label),
          ),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', `Sources (${scn?.sources?.length || 0})`),
        h('div.obs-list',
          ...(scn?.sources || []).slice().reverse().map((src) => {
            const active = src.id === st.selectedSourceId;
            const live = compositor.hasLiveStream(src.id);
            return h('div.obs-row' + (active ? '.active' : ''),
              h('button.obs-row-name', {
                type: 'button', 'aria-pressed': String(active),
                onclick: () => { st.selectedSourceId = src.id; st.rightTab = 'source'; renderLeft(); renderRight(); },
              }, src.name, live ? h('span.obs-tag.ok', 'ON') : null),
              h('button.st3-mini-btn', {
                type: 'button',
                title: src.visible ? 'Hide' : 'Show',
                onclick: (e) => { e.stopPropagation(); src.visible = !src.visible; scheduleSave(); renderLeft(); },
              }, src.visible ? '●' : '○'),
              h('button.st3-mini-btn', {
                type: 'button',
                title: 'Move up',
                onclick: (e) => { e.stopPropagation(); moveSource(src.id, 1); },
              }, '↑'),
              h('button.st3-mini-btn', {
                type: 'button',
                title: 'Move down',
                onclick: (e) => { e.stopPropagation(); moveSource(src.id, -1); },
              }, '↓'),
              h('button.st3-mini-btn', {
                type: 'button',
                title: 'Remove',
                onclick: (e) => { e.stopPropagation(); deleteSource(src.id); },
              }, '×'),
            );
          }),
          !(scn?.sources?.length)
            ? h('p.muted.small', { style: { margin: '4px 0' } }, 'Click Window / Screen above to start capturing.')
            : null,
        ),
      ),
    );
  }

  function renderStage() {
    const scn = editableScene();
    const emptyScreen = scn?.sources.find((s) => s.type === 'screen' && !compositor.hasLiveStream(s.id));
    const hasAnyCapture = scn?.sources.some((s) => compositor.hasLiveStream(s.id) || (s.type !== 'screen' && s.type !== 'camera' && s.type !== 'audio_input'));

    if (st.studioMode) {
      const pvw = h('canvas.obs-canvas');
      const pgm = h('canvas.obs-canvas');
      attachCanvasInteraction(pvw);
      compositor.displayPreview = pvw;
      compositor.displayProgram = pgm;
      fill(stageHost,
        h('div.obs-dual-stage',
          h('div.obs-monitor', h('div.obs-monitor-label', 'PREVIEW'), pvw),
          h('div.obs-monitor.program', h('div.obs-monitor-label', 'PROGRAM'), pgm),
        ),
      );
      return;
    }

    const pgm = h('canvas.obs-canvas');
    attachCanvasInteraction(pgm);
    compositor.displayPreview = null;
    compositor.displayProgram = pgm;

    const ctaOverlay = emptyScreen && !hasAnyCapture
      ? h('div.obs-stage-cta',
          h('button.btn.primary', {
            type: 'button',
            onclick: () => void startScreenCapture(emptyScreen),
          }, icon('laptop'), 'Pick Window or Screen'),
        )
      : null;

    fill(stageHost,
      h('div.obs-single-stage',
        h('div.obs-monitor.program', pgm, ctaOverlay),
      ),
    );
  }

  function renderAudioBar() {
    const scn = editableScene();
    const audioSources = (scn?.sources || []).filter((s) =>
      s.type === 'audio_input' || s.type === 'media' || (s.type === 'screen' && compositor.hasLiveStream(s.id)),
    );

    const makeChannel = (id, label, vol, muted, onVol, onMute) => {
      const meterBar = h('div.obs-meter-fill', { 'data-meter': id });
      return h('div.obs-mix-strip',
        h('span.obs-mix-name', label),
        h('div.obs-meter', meterBar),
        h('input.obs-mix-slider', {
          type: 'range',
          min: '0',
          max: '1.5',
          step: '0.02',
          value: String(vol),
          oninput: (e) => onVol(Number(e.target.value)),
        }),
        h('button.btn.small' + (muted ? '.danger' : ''), {
          type: 'button',
          onclick: onMute,
        }, muted ? 'Muted' : 'On'),
      );
    };

    fill(audioBar,
      h('div.obs-simple-mixer',
        makeChannel(
          '__master',
          'Master',
          audio.masterVolume,
          audio.masterMuted,
          (v) => audio.setMaster(v, audio.masterMuted),
          () => { audio.setMaster(audio.masterVolume, !audio.masterMuted); renderAudioBar(); },
        ),
        ...audioSources.map((src) =>
          makeChannel(
            src.id,
            src.name,
            src.volume ?? 1,
            Boolean(src.muted),
            (v) => { src.volume = v; scheduleSave(); },
            () => { src.muted = !src.muted; scheduleSave(); renderAudioBar(); },
          ),
        ),
      ),
    );
  }

  function renderRight() {
    const src = selectedSource();
    const tabs = h('div.st3-tabs',
      h('button.st3-pill' + (st.rightTab === 'source' ? '.active' : ''), {
        type: 'button',
        onclick: () => { st.rightTab = 'source'; renderRight(); },
      }, 'Source'),
      h('button.st3-pill' + (st.rightTab === 'recordings' ? '.active' : ''), {
        type: 'button',
        onclick: () => { st.rightTab = 'recordings'; renderRight(); },
      }, `Recordings (${st.recordings.length})`),
    );

    if (st.rightTab === 'recordings') {
      fill(rightDock,
        tabs,
        h('div.st3-section',
          st.recordings.length
            ? st.recordings.map((rec) => h('div.obs-rec-card',
                h('div.obs-rec-head',
                  h('strong', rec.filename),
                  h('span.muted.small', bytes(rec.bytes)),
                ),
                h('div.st3-row-actions',
                  h('button.btn.small', { type: 'button', onclick: () => { st.previewRecording = rec; renderModals(); } }, 'Play'),
                  h('a.btn.small', { href: `/api/studio/obs/recordings/${encodeURIComponent(rec.id)}/file?download=1`, download: rec.filename }, 'Download'),
                  st.status?.local && !rec.filename.endsWith('.mp4')
                    ? h('button.btn.small', {
                        type: 'button',
                        onclick: async () => {
                          try {
                            await api(`/api/studio/obs/recordings/${encodeURIComponent(rec.id)}/remux`, { method: 'POST', body: { format: 'mp4' } });
                            const r = await api('/api/studio/obs/recordings');
                            st.recordings = r.recordings || [];
                            renderRight();
                            toast('Converted to MP4');
                          } catch (err) {
                            toast(err.message, 'error');
                          }
                        },
                      }, 'To MP4')
                    : null,
                  h('button.btn.small.danger', {
                    type: 'button',
                    onclick: async () => {
                      await api(`/api/studio/obs/recordings/${encodeURIComponent(rec.id)}`, { method: 'DELETE' });
                      st.recordings = st.recordings.filter((r) => r.id !== rec.id);
                      renderRight();
                    },
                  }, 'Delete'),
                ),
              ))
            : h('p.muted.small', 'Recordings you capture appear here.'),
        ),
      );
      return;
    }

    if (!src) {
      fill(rightDock,
        tabs,
        h('div.st3-section', h('p.muted.small', 'Select a source on the left or click on the canvas to adjust it.')),
      );
      return;
    }

    const live = compositor.hasLiveStream(src.id);
    const hasChroma = (src.filters || []).some((f) => f.type === 'chroma_key' && f.enabled);
    const fitToCanvas = (mode) => {
      src.transform.x = 0;
      src.transform.y = 0;
      src.transform.width = compositor.width;
      src.transform.height = compositor.height;
      src.transform.fitMode = mode;
      scheduleSave();
    };

    fill(rightDock,
      tabs,
      h('div.st3-section',
        h('div.st3-section-label', src.name),
        src.type === 'screen'
          ? h('div', { style: { display: 'grid', gap: '8px' } },
              h('button.btn.primary', { type: 'button', onclick: () => void startScreenCapture(src) },
                icon('laptop'), live ? 'Change Window / Screen' : 'Pick Window or Screen',
              ),
              live
                ? h('button.btn.small', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderAll(); } }, 'Stop Capture')
                : null,
              h('label.st3-check',
                h('input', {
                  type: 'checkbox',
                  checked: st.includeSystemAudio,
                  onchange: (e) => { st.includeSystemAudio = e.target.checked; },
                }),
                'Include system audio (when supported)',
              ),
            )
          : null,
        src.type === 'camera'
          ? h('div', { style: { display: 'grid', gap: '8px' } },
              h('button.btn.primary', { type: 'button', onclick: () => void startCameraCapture(src) },
                icon('video'), live ? 'Reconnect Camera' : 'Start Camera',
              ),
              live
                ? h('button.btn.small', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderAll(); } }, 'Stop Camera')
                : null,
              h('label.st3-check',
                h('input', {
                  type: 'checkbox',
                  checked: hasChroma,
                  onchange: (e) => {
                    const existing = (src.filters || []).find((f) => f.type === 'chroma_key');
                    if (existing) existing.enabled = e.target.checked;
                    else if (e.target.checked) {
                      src.filters = [...(src.filters || []), { id: uid('flt'), type: 'chroma_key', name: 'Chroma Key', enabled: true, params: { color: '#00d43b', similarity: 85, smoothness: 35, spill: 0.5 } }];
                    }
                    scheduleSave();
                  },
                }),
                'Green screen (Chroma Key)',
              ),
            )
          : null,
        src.type === 'audio_input'
          ? h('div', { style: { display: 'grid', gap: '8px' } },
              h('button.btn.primary', { type: 'button', onclick: () => void startMicCapture(src) },
                icon('mic'), live ? 'Reconnect Microphone' : 'Start Microphone',
              ),
              live
                ? h('button.btn.small', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderAll(); } }, 'Stop Mic')
                : null,
            )
          : null,
        (src.type === 'image' || src.type === 'media')
          ? h('button.btn.primary', { type: 'button', onclick: () => assetUploadInput.click() },
              icon('image'), src.settings?.url ? 'Replace File…' : 'Choose File…',
            )
          : null,
        src.type === 'text'
          ? h('div', { style: { display: 'grid', gap: '8px' } },
              h('label.st3-field', h('span', 'Headline'), h('input.st3-text', {
                value: src.settings?.text || '',
                oninput: (e) => { src.settings.text = e.target.value; scheduleSave(); },
              })),
              h('label.st3-field', h('span', 'Subtitle'), h('input.st3-text', {
                value: src.settings?.subtitle || '',
                oninput: (e) => { src.settings.subtitle = e.target.value; scheduleSave(); },
              })),
            )
          : null,
      ),
      src.type !== 'audio_input'
        ? h('div.st3-section',
            h('div.st3-section-label', 'Layout'),
            h('div.st3-grid2',
              h('button.btn.small', { type: 'button', onclick: () => fitToCanvas('contain') }, 'Fit Canvas'),
              h('button.btn.small', { type: 'button', onclick: () => fitToCanvas('cover') }, 'Fill Canvas'),
              h('button.btn.small', { type: 'button', onclick: () => { src.transform.flipX = !src.transform.flipX; scheduleSave(); } }, 'Flip H'),
              h('button.btn.small', {
                type: 'button',
                onclick: () => {
                  src.transform.x = Math.round((compositor.width - src.transform.width) / 2);
                  src.transform.y = Math.round((compositor.height - src.transform.height) / 2);
                  scheduleSave();
                },
              }, 'Center'),
            ),
            h('label.stp-slider',
              h('div.stp-slider-head', h('span', 'Opacity'), h('span.stp-val', `${Math.round((src.transform.opacity ?? 1) * 100)}%`)),
              h('input.stp-range', {
                type: 'range',
                min: '0',
                max: '1',
                step: '0.02',
                value: String(src.transform.opacity ?? 1),
                oninput: (e) => { src.transform.opacity = Number(e.target.value); scheduleSave(); },
              }),
            ),
          )
        : null,
    );
  }

  function renderFooter() {
    const p = activeProfile();
    fill(footerBar,
      h('span.muted.small', `${compositor.width}×${compositor.height} · ${p?.video?.fps || 60} fps`),
      h('span.muted.small', output.isRecording ? `REC ${clock(output.recordElapsedSec)}` : output.isStreaming ? `LIVE ${clock(output.streamElapsedSec)}` : 'Ready'),
    );
  }

  function renderModals() {
    if (st.windowPicker) {
      const wp = st.windowPicker;
      const screens = wp.sources.filter((s) => s.kind === 'screen');
      const windows = wp.sources.filter((s) => s.kind === 'window');
      const renderGrid = (items) => h('div.obs-picker-grid',
        ...items.map((item) => h('button.obs-picker-card', {
          type: 'button',
          onclick: () => void pickDesktopSource(item),
        },
          item.thumbnail ? h('img.obs-picker-thumb', { src: item.thumbnail, alt: item.name }) : h('div.obs-picker-thumb'),
          h('span.obs-picker-name', item.name),
        )),
      );
      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.windowPicker = null; renderModals(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', 'Choose a Window or Screen'),
              h('button.btn.small', { type: 'button', onclick: () => { st.windowPicker = null; renderModals(); } }, 'Cancel'),
            ),
            h('label.st3-check', { style: { marginBottom: '12px' } },
              h('input', {
                type: 'checkbox',
                checked: wp.includeAudio,
                onchange: (e) => { wp.includeAudio = e.target.checked; },
              }),
              'Include system audio (Windows loopback)',
            ),
            wp.loading
              ? h('p.muted', 'Loading available screens and windows…')
              : h('div', { style: { display: 'grid', gap: '14px', maxHeight: '65vh', overflowY: 'auto' } },
                  screens.length ? h('div', h('div.st3-section-label', 'Screens'), renderGrid(screens)) : null,
                  windows.length ? h('div', h('div.st3-section-label', 'App Windows'), renderGrid(windows)) : null,
                  !screens.length && !windows.length ? h('p.muted', 'No screens or windows detected.') : null,
                ),
          ),
        ),
      );
      return;
    }

    if (st.previewRecording) {
      const rec = st.previewRecording;
      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.previewRecording = null; renderModals(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', rec.filename),
              h('button.btn.small', { type: 'button', onclick: () => { st.previewRecording = null; renderModals(); } }, 'Close'),
            ),
            h('video', {
              src: `/api/studio/obs/recordings/${encodeURIComponent(rec.id)}/file`,
              controls: true,
              autoplay: true,
              style: { width: '100%', maxHeight: '65vh', background: '#000', borderRadius: '8px' },
            }),
          ),
        ),
      );
      return;
    }

    if (st.settingsOpen) {
      const p = activeProfile();
      const dest = p?.streamDestinations?.[0] || { id: uid('dst'), name: 'Primary', service: 'twitch', url: STREAM_SERVICES[0].defaultUrl, streamKey: '', enabled: true };
      const resSel = h('select.st3-select',
        ...[
          ['1920x1080', '1080p (1920×1080)'],
          ['1280x720', '720p (1280×720)'],
          ['2560x1440', '1440p (2560×1440)'],
          ['1080x1920', 'Vertical 1080×1920'],
        ].map(([v, label]) => h('option', { value: v, selected: `${p?.video?.baseWidth}x${p?.video?.baseHeight}` === v }, label)),
      );
      const fpsSel = h('select.st3-select',
        ...[30, 60].map((f) => h('option', { value: String(f), selected: p?.video?.fps === f }, `${f} fps`)),
      );
      const svcSel = h('select.st3-select', {
        onchange: () => {
          const found = STREAM_SERVICES.find((s) => s.id === svcSel.value);
          if (found) urlInp.value = found.defaultUrl;
        },
      }, ...STREAM_SERVICES.map((s) => h('option', { value: s.id, selected: dest.service === s.id }, s.name)));
      const urlInp = h('input.st3-text', { value: dest.url || '', placeholder: 'rtmp://...' });
      const keyInp = h('input.st3-text', { type: 'password', value: dest.streamKey || '', placeholder: dest.hasStreamKey ? '•••• (saved)' : 'Stream key' });

      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.settingsOpen = false; renderModals(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', 'Broadcast Settings'),
              h('button.btn.small', { type: 'button', onclick: () => { st.settingsOpen = false; renderModals(); } }, 'Close'),
            ),
            h('div', { style: { display: 'grid', gap: '12px' } },
              h('div.st3-grid2',
                h('label.st3-field', h('span', 'Canvas Resolution'), resSel),
                h('label.st3-field', h('span', 'Frame Rate'), fpsSel),
              ),
              st.status?.local
                ? h('div', { style: { display: 'grid', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--line)' } },
                    h('div.st3-section-label', 'Stream Destination'),
                    h('label.st3-field', h('span', 'Service'), svcSel),
                    h('label.st3-field', h('span', 'Server URL'), urlInp),
                    h('label.st3-field', h('span', 'Stream Key'), keyInp),
                  )
                : null,
              h('div.st3-row-actions',
                h('button.btn.primary', {
                  type: 'button',
                  onclick: async () => {
                    if (!p) return;
                    const [bw, bh] = resSel.value.split('x').map(Number);
                    const patch = {
                      video: { ...p.video, baseWidth: bw, baseHeight: bh, outputWidth: bw, outputHeight: bh, fps: Number(fpsSel.value) || 60 },
                    };
                    if (st.status?.local && urlInp.value.trim()) {
                      patch.streamDestinations = [{
                        ...dest,
                        service: svcSel.value,
                        url: urlInp.value.trim(),
                        ...(keyInp.value.trim() ? { streamKey: keyInp.value.trim() } : {}),
                        enabled: true,
                      }];
                    }
                    try {
                      await api(`/api/studio/obs/profiles/${encodeURIComponent(p.id)}`, { method: 'PUT', body: patch });
                      await refreshAll();
                      st.settingsOpen = false;
                      renderAll();
                      toast('Settings saved');
                    } catch (err) {
                      toast(err.message || 'Could not save settings', 'error');
                    }
                  },
                }, 'Save'),
              ),
            ),
          ),
        ),
      );
      return;
    }

    fill(modalHost);
  }

  function renderAll() {
    renderHeader();
    renderLeft();
    renderStage();
    renderAudioBar();
    renderRight();
    renderFooter();
    renderModals();
  }

  await refreshAll();
  await refreshDevices();
  compositor.start();
  renderAll();

  meterTimer = setInterval(() => {
    const levels = audio.sampleLevels();
    for (const bar of audioBar.querySelectorAll('[data-meter]')) {
      const lv = levels[bar.dataset.meter];
      const pct = lv ? clamp(((lv.db + 60) / 60) * 100, 0, 100) : 0;
      bar.style.width = `${pct.toFixed(1)}%`;
    }
  }, 80);

  try {
    sse = new EventSource('/api/studio/obs/events');
    sse.onmessage = () => {};
  } catch {}

  return {
    el: root,
    title: 'Broadcast Studio',
    cleanup() {
      clearTimeout(saveTimer);
      clearInterval(meterTimer);
      sse?.close();
      output.dispose();
      compositor.dispose();
      audio.dispose();
    },
  };
}
