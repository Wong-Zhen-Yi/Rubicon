// Rubicon Broadcast Studio (OBS Suite) — Improved Modern Broadcast UI
// Unified workspace with Single / Studio Mode (Preview+Program+T-Bar) / Multiview / Stream Deck,
// direct canvas manipulation with magnetic snap guides, real-time Web Audio DSP mixer,
// live Chroma Key & Color Grading, Replay Buffer, FFmpeg RTMP/HLS streaming, and Recordings Vault.
import { api, bytes, clock, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';
import { go } from './nav.js';
import {
  computeSnappedBox,
  ObsAudioMixer,
  ObsCompositor,
  ObsOutputController,
} from './obs-engine.js';

const SOURCE_CATALOG = [
  { type: 'screen', label: 'Display / Window', desc: 'Capture screen, app window, or browser tab with system audio', icon: 'laptop' },
  { type: 'camera', label: 'Camera / Webcam', desc: 'Live webcam or capture card with PiP & Chroma Key support', icon: 'video' },
  { type: 'audio_input', label: 'Microphone', desc: 'Live mic input with High-Pass, 3-Band EQ, Compressor & Gate', icon: 'mic' },
  { type: 'media', label: 'Media / Video', desc: 'Play local clips or videos from your Rubicon Library', icon: 'film' },
  { type: 'image', label: 'Image / Overlay', desc: 'Logos, frames, alerts, or photos from Rubicon Photos', icon: 'image' },
  { type: 'text', label: 'Text / Lower Third', desc: 'Headlines, scrolling tickers, and broadcast nameplates', icon: 'edit' },
  { type: 'clock', label: 'Clock / Countdown', desc: 'Live clock, Starting Soon countdown, or stopwatch', icon: 'activity' },
  { type: 'browser', label: 'Stream Widget', desc: 'Goal progress bar, live news ticker, or overlay card', icon: 'spark' },
  { type: 'color', label: 'Color / Gradient', desc: 'Solid color or angled studio gradient backdrop', icon: 'palette' },
  { type: 'slideshow', label: 'Image Slideshow', desc: 'Rotating sequence of uploaded images or backdrops', icon: 'grid' },
];

const TRANSITION_LABELS = {
  cut: 'Cut',
  fade: 'Fade',
  slide_left: 'Slide Left',
  slide_right: 'Slide Right',
  slide_up: 'Slide Up',
  slide_down: 'Slide Down',
  wipe_left: 'Wipe Left',
  wipe_right: 'Wipe Right',
  zoom: 'Zoom',
  luma_dissolve: 'Luma Dissolve',
};

const LUT_PRESETS = ['none', 'cinematic', 'vivid', 'bw', 'warm', 'cool', 'neon'];

const STREAM_SERVICES = [
  { id: 'twitch', name: 'Twitch', defaultUrl: 'rtmp://live.twitch.tv/app' },
  { id: 'youtube', name: 'YouTube Live', defaultUrl: 'rtmp://a.rtmp.youtube.com/live2' },
  { id: 'kick', name: 'Kick', defaultUrl: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app' },
  { id: 'custom_rtmp', name: 'Custom RTMP / RTMPS', defaultUrl: 'rtmp://127.0.0.1:1935/live' },
  { id: 'srt', name: 'SRT Listener / Caller', defaultUrl: 'srt://127.0.0.1:9000?mode=caller' },
];

function uid(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function clamp(n, lo, hi) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

function makeDefaultSource(type, canvasW, canvasH) {
  const id = uid('src');
  const base = {
    id,
    name: SOURCE_CATALOG.find((c) => c.type === type)?.label || type,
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
    base.transform = { ...base.transform, x: Math.round(canvasW * 0.72), y: Math.round(canvasH * 0.62), width: Math.round(canvasW * 0.24), height: Math.round(canvasH * 0.32), borderRadius: 20, fitMode: 'cover' };
    base.settings = { borderColor: '#f2b544', borderWidth: 3 };
  } else if (type === 'audio_input') {
    base.transform = { ...base.transform, width: 0, height: 0 };
    base.filters = [
      { id: uid('flt'), type: 'highpass', name: 'High-Pass (80 Hz)', enabled: true, params: { frequency: 80 } },
      { id: uid('flt'), type: 'compressor', name: 'Voice Compressor', enabled: true, params: { threshold: -18, ratio: 4, attack: 0.005, release: 0.14 } },
    ];
  } else if (type === 'text') {
    base.transform = { ...base.transform, x: Math.round(canvasW * 0.05), y: Math.round(canvasH * 0.8), width: Math.round(canvasW * 0.42), height: Math.round(canvasH * 0.12), borderRadius: 12 };
    base.settings = { text: 'LIVE TITLE', subtitle: 'Rubicon Broadcast Studio', fontFamily: 'Bahnschrift, system-ui, sans-serif', fontSize: 42, color: '#ebe6da', accentColor: '#f2b544', bgColor: 'rgba(20,24,35,0.86)', align: 'left', shadow: true, lowerThird: true, marqueeSpeed: 0 };
  } else if (type === 'clock') {
    base.transform = { ...base.transform, x: Math.round(canvasW * 0.83), y: 36, width: 250, height: 68, borderRadius: 12 };
    base.settings = { mode: 'clock', countdownSec: 300, format24: true, showSeconds: true, label: 'LIVE', color: '#ebe6da', bgColor: 'rgba(20,24,35,0.85)', accentColor: '#f2b544', fontSize: 28 };
  } else if (type === 'browser') {
    base.transform = { ...base.transform, x: Math.round(canvasW * 0.04), y: 40, width: 520, height: 100, borderRadius: 14 };
    base.settings = { widgetKind: 'goal', title: 'STREAM GOAL', goalCurrent: 64, goalTarget: 100, accentColor: '#f2b544', bgColor: 'rgba(20,24,35,0.88)', url: '' };
  } else if (type === 'color') {
    base.settings = { color: '#141823', color2: '#232c44', gradient: true, angle: 135 };
  } else if (type === 'image' || type === 'slideshow') {
    base.transform = { ...base.transform, x: Math.round(canvasW * 0.1), y: Math.round(canvasH * 0.1), width: Math.round(canvasW * 0.4), height: Math.round(canvasH * 0.4), fitMode: 'contain' };
    base.settings = type === 'slideshow' ? { urls: [], intervalSec: 5 } : { url: '' };
  } else if (type === 'media') {
    base.settings = { url: '', loop: true, autoplay: true, speed: 1 };
  }
  return base;
}

function makeDefaultFilter(type) {
  const id = uid('flt');
  switch (type) {
    case 'chroma_key': return { id, type, name: 'Chroma Key', enabled: true, params: { color: '#00d43b', similarity: 85, smoothness: 35, spill: 0.5 } };
    case 'color_grade': return { id, type, name: 'Color Grade', enabled: true, params: { brightness: 100, contrast: 108, saturation: 108, hue: 0 } };
    case 'lut_preset': return { id, type, name: 'Color LUT', enabled: true, params: { preset: 'cinematic' } };
    case 'blur': return { id, type, name: 'Gaussian Blur', enabled: true, params: { radius: 4 } };
    case 'vignette': return { id, type, name: 'Vignette', enabled: true, params: { amount: 0.55 } };
    case 'scroll': return { id, type, name: 'Scroll', enabled: true, params: { speedX: 40, speedY: 0 } };
    case 'gain': return { id, type, name: 'Audio Gain', enabled: true, params: { db: 3 } };
    case 'noise_gate': return { id, type, name: 'Noise Gate', enabled: true, params: { threshold: -42 } };
    case 'compressor': return { id, type, name: 'Compressor', enabled: true, params: { threshold: -18, ratio: 4, attack: 0.005, release: 0.15 } };
    case 'eq_3band': return { id, type, name: '3-Band EQ', enabled: true, params: { low: 2, mid: 0, high: 2 } };
    case 'highpass': return { id, type, name: 'High-Pass Filter', enabled: true, params: { frequency: 80 } };
    default: return { id, type, name: type, enabled: true, params: {} };
  }
}

export async function obsStudioView() {
  const audio = new ObsAudioMixer();
  const compositor = new ObsCompositor(audio);

  const st = {
    status: null,
    collections: [],
    collection: null,
    canUndo: false,
    canRedo: false,
    profiles: [],
    recordings: [],
    assets: [],
    workspaceMode: 'single', // 'single' | 'studio' | 'multiview' | 'deck'
    inspectorTab: 'properties', // 'properties' | 'transform' | 'filters' | 'vault'
    bottomTab: 'mixer', // 'mixer' | 'soundboard' | 'lowerthirds'
    selectedSourceId: null,
    audioFxSourceId: null,
    devices: { video: [], audio: [] },
    activeGuides: [],
    encoders: null,
    settingsOpen: false,
    settingsTab: 'video', // 'video' | 'output' | 'stream' | 'hotkeys' | 'collections'
    addSourceOpen: false,
    libraryPicker: null, // null | { kind: 'video' | 'photo', sourceId }
    previewRecording: null,
    saving: false,
    busyAction: false,
    liveStats: null,
  };

  let saveTimer = 0;
  let meterTimer = 0;
  let statsTimer = 0;
  let sse = null;

  const output = new ObsOutputController(compositor, audio, () => {
    renderHeader();
    renderFooter();
  });
  output.onBroadcastError = (msg) => toast(msg, 'error');

  compositor.onStreamChange = () => {
    renderLeftDock();
    renderInspector();
    renderBottomDock();
  };

  compositor.getModel = () => ({
    collection: st.collection,
    studioMode: st.workspaceMode === 'studio',
    selectedSourceId: st.selectedSourceId,
    safeZones: Boolean(st.status?.state?.safeZones),
    snapGuides: st.status?.state?.snapGuides !== false,
    activeGuides: st.activeGuides,
  });

  // DOM skeleton — uniform compressible 3-column workspace
  const topBar = h('div.obs-header');
  const centerStage = h('div.obs-center');
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioObs',
    className: 'obs-body',
    left: { title: 'Scenes & Sources', iconName: 'list', className: 'obs-left' },
    center: centerStage,
    right: { title: 'Inspector', iconName: 'gear', className: 'obs-right' },
  });
  const leftDock = cols.left.body;
  const rightDock = cols.right.body;
  const workspaceBody = cols.el;
  const bottomDock = h('div.obs-bottom');
  const footerBar = h('div.obs-footer');
  const modalHost = h('div.obs-modal-host');

  const assetUploadInput = h('input', {
    type: 'file',
    accept: 'image/*,video/*,audio/*',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      await uploadAssetForCurrentSource(file);
    },
  });

  const obsImportInput = h('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const json = JSON.parse(text);
        const res = await api('/api/studio/obs/collections/import-obs', { method: 'POST', body: json });
        st.collection = res.collection;
        st.canUndo = res.canUndo;
        st.canRedo = res.canRedo;
        await api('/api/studio/obs/state', { method: 'PUT', body: { activeCollectionId: res.collection.id } });
        await refreshLists();
        renderAll();
        toast(`Imported OBS collection "${res.collection.name}"`);
      } catch (err) {
        toast(err.message || 'Could not import OBS Studio JSON', 'error');
      }
    },
  });

  const root = h('section.studio-page.obs-root', assetUploadInput, obsImportInput, topBar, workspaceBody, bottomDock, footerBar, modalHost);

  // ---------- Helpers ----------

  function activeProfile() {
    const id = st.status?.state?.activeProfileId;
    return st.profiles.find((p) => p.id === id) || st.profiles[0] || null;
  }

  function editableScene() {
    if (!st.collection?.scenes?.length) return null;
    const id = st.workspaceMode === 'studio'
      ? (st.collection.previewSceneId || st.collection.activeSceneId)
      : st.collection.activeSceneId;
    return st.collection.scenes.find((s) => s.id === id) || st.collection.scenes[0];
  }

  function programScene() {
    if (!st.collection?.scenes?.length) return null;
    return st.collection.scenes.find((s) => s.id === st.collection.activeSceneId) || st.collection.scenes[0];
  }

  function selectedSource() {
    const scn = editableScene();
    if (!scn || !st.selectedSourceId) return null;
    return scn.sources.find((s) => s.id === st.selectedSourceId) || null;
  }

  function syncProfileToCompositor() {
    const p = activeProfile();
    if (!p) return;
    compositor.setResolution(p.video.baseWidth, p.video.baseHeight, p.video.fps);
  }

  function scheduleSaveCollection() {
    if (!st.collection) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (!st.collection) return;
      try {
        st.saving = true;
        const res = await api(`/api/studio/obs/collections/${encodeURIComponent(st.collection.id)}`, {
          method: 'PUT',
          body: st.collection,
        });
        st.collection = res.collection;
        st.canUndo = res.canUndo;
        st.canRedo = res.canRedo;
      } catch (err) {
        toast(err.message || 'Failed to save scene collection', 'error');
      } finally {
        st.saving = false;
      }
    }, 320);
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      st.devices.video = list.filter((d) => d.kind === 'videoinput');
      st.devices.audio = list.filter((d) => d.kind === 'audioinput');
    } catch {}
  }

  async function refreshLists() {
    const [status, cols, profs, recs, assets] = await Promise.all([
      api('/api/studio/obs/status'),
      api('/api/studio/obs/collections'),
      api('/api/studio/obs/profiles'),
      api('/api/studio/obs/recordings'),
      api('/api/studio/obs/assets'),
    ]);
    st.status = status;
    st.collections = cols.collections || [];
    st.profiles = profs.profiles || [];
    st.recordings = recs.recordings || [];
    st.assets = assets.assets || [];
    st.liveStats = status.broadcast;
    if (status.state?.studioMode && st.workspaceMode === 'single') {
      st.workspaceMode = 'studio';
    }
    const targetColId = status.activeCollectionId || st.collections[0]?.id;
    if (targetColId && (!st.collection || st.collection.id !== targetColId)) {
      const detail = await api(`/api/studio/obs/collections/${encodeURIComponent(targetColId)}`);
      st.collection = detail.collection;
      st.canUndo = detail.canUndo;
      st.canRedo = detail.canRedo;
    }
    syncProfileToCompositor();
  }

  // ---------- Scene & Transition Actions ----------

  function switchScene(sceneId, { forceProgram = false } = {}) {
    if (!st.collection) return;
    const prevActive = st.collection.activeSceneId;
    if (st.workspaceMode === 'studio' && !forceProgram) {
      st.collection.previewSceneId = sceneId;
    } else {
      if (prevActive !== sceneId) {
        compositor.triggerTransition(
          prevActive,
          sceneId,
          st.collection.transition?.type || 'fade',
          st.collection.transition?.durationMs || 300,
        );
      }
      st.collection.activeSceneId = sceneId;
    }
    const scn = editableScene();
    if (scn && !scn.sources.some((s) => s.id === st.selectedSourceId)) {
      st.selectedSourceId = scn.sources.find((s) => !s.locked && s.type !== 'audio_input')?.id ?? null;
    }
    scheduleSaveCollection();
    renderAll();
  }

  function executeStudioTransition(overrideType = null) {
    if (!st.collection) return;
    const fromId = st.collection.activeSceneId;
    const toId = st.collection.previewSceneId;
    if (!toId || fromId === toId) {
      toast('Select a different scene in Preview first');
      return;
    }
    const type = overrideType || st.collection.transition?.type || 'fade';
    const dur = type === 'cut' ? 0 : (st.collection.transition?.durationMs || 300);
    compositor.tBarProgress = 0;
    compositor.triggerTransition(fromId, toId, type, dur);
    // Swap Preview and Program (authentic OBS Studio Mode workflow!)
    st.collection.activeSceneId = toId;
    st.collection.previewSceneId = fromId;
    scheduleSaveCollection();
    renderAll();
  }

  function addScene(templateName = 'blank') {
    if (!st.collection) return;
    const p = activeProfile();
    const cw = p?.video?.baseWidth || 1920;
    const ch = p?.video?.baseHeight || 1080;
    const idx = st.collection.scenes.length + 1;
    const id = uid('scn');
    const sources = [];
    if (templateName === 'pip') {
      sources.push(makeDefaultSource('color', cw, ch));
      sources.push(makeDefaultSource('screen', cw, ch));
      sources.push(makeDefaultSource('camera', cw, ch));
    } else if (templateName === 'slate') {
      sources.push(makeDefaultSource('color', cw, ch));
      const txt = makeDefaultSource('text', cw, ch);
      txt.transform = { ...txt.transform, x: Math.round(cw * 0.12), y: Math.round(ch * 0.36), width: Math.round(cw * 0.76), height: Math.round(ch * 0.24) };
      txt.settings = { ...txt.settings, text: 'INTERMISSION', subtitle: 'We will be right back', fontSize: 78, align: 'center', lowerThird: false, bgColor: 'transparent' };
      sources.push(txt);
    } else {
      sources.push(makeDefaultSource('color', cw, ch));
    }
    st.collection.scenes.push({
      id,
      name: templateName === 'pip' ? `Cam + Screen ${idx}` : templateName === 'slate' ? `Slate ${idx}` : `Scene ${idx}`,
      hotkey: idx <= 9 ? String(idx) : undefined,
      background: '#111622',
      sources,
    });
    switchScene(id);
  }

  function addSourceToEditableScene(type) {
    const scn = editableScene();
    if (!scn) return;
    const p = activeProfile();
    const src = makeDefaultSource(type, p?.video?.baseWidth || 1920, p?.video?.baseHeight || 1080);
    scn.sources.push(src);
    st.selectedSourceId = src.id;
    st.addSourceOpen = false;
    st.inspectorTab = 'properties';
    scheduleSaveCollection();
    renderAll();
    // Prompt live device capture immediately when adding screen/camera/mic
    if (type === 'screen') void bindLiveCapture(src, 'screen');
    else if (type === 'camera') void bindLiveCapture(src, 'camera');
    else if (type === 'audio_input') void bindLiveCapture(src, 'audio_input');
  }

  async function bindLiveCapture(src, kind, deviceId = '') {
    try {
      audio.ensureContext();
      let label = '';
      if (kind === 'screen') label = await compositor.captureScreen(src.id, { audio: src.settings?.audio !== false });
      else if (kind === 'camera') label = await compositor.captureCamera(src.id, deviceId);
      else if (kind === 'audio_input') label = await compositor.captureAudioInput(src.id, deviceId);
      await refreshDevices();
      toast(`Connected ${label || src.name}`);
      renderLeftDock();
      renderInspector();
      renderBottomDock();
    } catch (err) {
      toast(err.message || `Could not start ${kind} capture`, 'error');
    }
  }

  async function uploadAssetForCurrentSource(file) {
    try {
      toast(`Uploading ${file.name}…`);
      const res = await fetch(`/api/studio/obs/assets/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'rubicon', 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Upload failed.');
      st.assets = [data.asset, ...st.assets];
      const src = selectedSource();
      if (src) {
        if (src.type === 'slideshow') {
          src.settings.urls = [...(src.settings.urls || []), data.asset.url];
        } else {
          src.settings.url = data.asset.url;
        }
        scheduleSaveCollection();
      }
      renderInspector();
      toast(`Uploaded ${file.name}`);
    } catch (err) {
      toast(err.message || 'Upload failed', 'error');
    }
  }

  // ---------- Output Controls (Stream, Record, Replay, Undo/Redo) ----------

  async function toggleStream() {
    if (st.busyAction) return;
    if (output.live) {
      if (!confirm('End live broadcast?')) return;
      st.busyAction = true;
      renderHeader();
      try {
        const res = await output.stopLiveBroadcast();
        if (res?.recording) st.recordings = [res.recording, ...st.recordings];
        st.liveStats = res?.stats || null;
        toast('Broadcast ended cleanly');
      } catch (err) {
        toast(err.message || 'Error stopping broadcast', 'error');
      } finally {
        st.busyAction = false;
        renderAll();
      }
      return;
    }

    const prof = activeProfile();
    if (!st.status?.local) {
      toast('Live FFmpeg broadcasting can only be started from the host computer.', 'error');
      return;
    }
    st.busyAction = true;
    renderHeader();
    try {
      audio.ensureContext();
      const stats = await output.startLiveBroadcast(prof, {
        mode: 'stream',
        localHls: prof?.output?.localHlsEnabled !== false,
      });
      st.liveStats = stats;
      toast(`ON AIR (${stats.encoder}) — ${stats.targets.join(', ')}`);
    } catch (err) {
      toast(err.message || 'Could not start broadcast', 'error');
    } finally {
      st.busyAction = false;
      renderAll();
    }
  }

  async function toggleRecord() {
    if (st.busyAction) return;
    if (output.recording) {
      st.busyAction = true;
      renderHeader();
      try {
        toast('Finalizing recording…');
        const rec = await output.stopRecording();
        if (rec) {
          st.recordings = [rec, ...st.recordings];
          st.inspectorTab = 'vault';
          toast(`Saved ${rec.name} (${bytes(rec.bytes)})`);
        }
      } catch (err) {
        toast(err.message || 'Could not save recording', 'error');
      } finally {
        st.busyAction = false;
        renderAll();
      }
      return;
    }
    try {
      audio.ensureContext();
      output.startRecording(activeProfile());
      toast('Recording started');
      renderHeader();
      renderFooter();
    } catch (err) {
      toast(err.message || 'Could not start recording', 'error');
    }
  }

  async function handleReplayAction() {
    const prof = activeProfile();
    if (!output.replayActive) {
      try {
        audio.ensureContext();
        output.startReplayBuffer(prof);
        toast(`Replay Buffer armed (last ${prof?.output?.replayBufferSec || 30}s)`);
        renderHeader();
      } catch (err) {
        toast(err.message || 'Could not arm Replay Buffer', 'error');
      }
      return;
    }
    try {
      toast('Saving Instant Replay…');
      const rec = await output.saveReplay();
      st.recordings = [rec, ...st.recordings];
      st.inspectorTab = 'vault';
      renderInspector();
      toast(`Instant Replay saved (${bytes(rec.bytes)})`);
    } catch (err) {
      toast(err.message || 'Could not save replay', 'error');
    }
  }

  async function doUndoRedo(dir) {
    if (!st.collection) return;
    try {
      const res = await api(`/api/studio/obs/collections/${encodeURIComponent(st.collection.id)}/${dir}`, { method: 'POST' });
      st.collection = res.collection;
      st.canUndo = res.canUndo;
      st.canRedo = res.canRedo;
      renderAll();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------- Direct Canvas Pointer Manipulation ----------

  function bindCanvasInteractions(canvas) {
    let drag = null;

    const toCanvasPoint = (e) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * compositor.width,
        y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * compositor.height,
      };
    };

    const hitHandle = (src, pt) => {
      if (!src || src.locked) return null;
      const tr = src.transform;
      const cx = tr.x + tr.width / 2;
      const cy = tr.y + tr.height / 2;
      const rad = -((tr.rotation || 0) * Math.PI) / 180;
      const dx = pt.x - cx;
      const dy = pt.y - cy;
      const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
      const hw = tr.width / 2;
      const hh = tr.height / 2;
      const tol = 24;

      if (Math.hypot(lx, ly + hh + 38) <= tol) return 'rot';
      const corners = [
        ['nw', -hw, -hh], ['n', 0, -hh], ['ne', hw, -hh],
        ['e', hw, 0], ['se', hw, hh], ['s', 0, hh],
        ['sw', -hw, hh], ['w', -hw, 0],
      ];
      for (const [name, hx, hy] of corners) {
        if (Math.abs(lx - hx) <= tol && Math.abs(ly - hy) <= tol) return name;
      }
      if (lx >= -hw && lx <= hw && ly >= -hh && ly <= hh) return 'move';
      return null;
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const scn = editableScene();
      if (!scn) return;
      const pt = toCanvasPoint(e);

      // First check currently selected source handles
      const cur = selectedSource();
      if (cur && cur.visible && cur.type !== 'audio_input') {
        const hHit = hitHandle(cur, pt);
        if (hHit) {
          canvas.setPointerCapture(e.pointerId);
          drag = {
            mode: hHit,
            source: cur,
            startPt: pt,
            orig: { ...cur.transform },
            aspect: cur.transform.width / Math.max(1, cur.transform.height),
          };
          return;
        }
      }

      // Otherwise hit-test topmost visible unlocked source
      let picked = null;
      for (let i = scn.sources.length - 1; i >= 0; i--) {
        const s = scn.sources[i];
        if (!s.visible || s.type === 'audio_input') continue;
        if (hitHandle(s, pt) === 'move') {
          picked = s;
          break;
        }
      }
      st.selectedSourceId = picked?.id ?? null;
      renderLeftDock();
      renderStageToolbar();
      renderInspector();
      if (picked && !picked.locked) {
        canvas.setPointerCapture(e.pointerId);
        drag = {
          mode: 'move',
          source: picked,
          startPt: pt,
          orig: { ...picked.transform },
          aspect: picked.transform.width / Math.max(1, picked.transform.height),
        };
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const pt = toCanvasPoint(e);
      const dx = pt.x - drag.startPt.x;
      const dy = pt.y - drag.startPt.y;
      const tr = drag.source.transform;
      const scn = editableScene();
      const others = (scn?.sources || []).filter((s) => s.id !== drag.source.id);

      if (drag.mode === 'move') {
        const rawX = Math.round(drag.orig.x + dx);
        const rawY = Math.round(drag.orig.y + dy);
        if (st.status?.state?.snapGuides !== false && !e.altKey) {
          const snapped = computeSnappedBox(
            { x: rawX, y: rawY, width: tr.width, height: tr.height },
            compositor.width,
            compositor.height,
            others,
          );
          tr.x = snapped.x;
          tr.y = snapped.y;
          st.activeGuides = snapped.guides;
        } else {
          tr.x = rawX;
          tr.y = rawY;
          st.activeGuides = [];
        }
      } else if (drag.mode === 'rot') {
        const cx = drag.orig.x + drag.orig.width / 2;
        const cy = drag.orig.y + drag.orig.height / 2;
        let deg = (Math.atan2(pt.y - cy, pt.x - cx) * 180) / Math.PI + 90;
        if (e.shiftKey) deg = Math.round(deg / 15) * 15;
        tr.rotation = Math.round(((deg % 360) + 360) % 360);
      } else {
        // Resize handles
        let { x, y, width, height } = drag.orig;
        if (drag.mode.includes('e')) width = Math.max(32, drag.orig.width + dx);
        if (drag.mode.includes('s')) height = Math.max(32, drag.orig.height + dy);
        if (drag.mode.includes('w')) {
          const nw = Math.max(32, drag.orig.width - dx);
          x = drag.orig.x + (drag.orig.width - nw);
          width = nw;
        }
        if (drag.mode.includes('n')) {
          const nh = Math.max(32, drag.orig.height - dy);
          y = drag.orig.y + (drag.orig.height - nh);
          height = nh;
        }
        if (e.shiftKey && drag.mode.length === 2) {
          height = Math.max(32, Math.round(width / drag.aspect));
        }
        tr.x = Math.round(x);
        tr.y = Math.round(y);
        tr.width = Math.round(width);
        tr.height = Math.round(height);
      }
    });

    const endDrag = () => {
      if (!drag) return;
      drag = null;
      st.activeGuides = [];
      scheduleSaveCollection();
      renderInspector();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  // ---------- Quick Transform Helpers ----------

  function applyQuickTransform(action) {
    const src = selectedSource();
    if (!src || src.locked) return;
    const cw = compositor.width;
    const ch = compositor.height;
    const tr = src.transform;
    if (action === 'fit') { tr.x = 0; tr.y = 0; tr.width = cw; tr.height = ch; tr.rotation = 0; }
    else if (action === 'center') { tr.x = Math.round((cw - tr.width) / 2); tr.y = Math.round((ch - tr.height) / 2); }
    else if (action === 'flipX') { tr.flipX = !tr.flipX; }
    else if (action === 'circle') {
      const size = Math.min(tr.width, tr.height);
      tr.width = size; tr.height = size;
      tr.borderRadius = tr.borderRadius >= size / 2 - 2 ? 0 : Math.round(size / 2);
    } else if (action === 'reset') {
      tr.rotation = 0; tr.opacity = 1; tr.borderRadius = 0; tr.flipX = false; tr.flipY = false;
      tr.cropTop = 0; tr.cropRight = 0; tr.cropBottom = 0; tr.cropLeft = 0;
    }
    scheduleSaveCollection();
    renderInspector();
    renderStageToolbar();
  }

  // ---------- Rendering: Command Header ----------

  function renderHeader() {
    const prof = activeProfile();
    const livePill = output.live
      ? h('span.obs-pill.on-air', h('span.obs-dot'), `ON AIR · ${clock(output.getLiveElapsedSec())}`)
      : output.recording
        ? h('span.obs-pill.rec', h('span.obs-dot'), `${output.paused ? 'PAUSED' : 'REC'} · ${clock(output.getRecordElapsedSec())}`)
        : h('span.obs-pill.idle', 'STANDBY');

    const colSelect = h('select.st3-select', {
      title: 'Scene Collection',
      onchange: async (e) => {
        const id = e.target.value;
        await api('/api/studio/obs/state', { method: 'PUT', body: { activeCollectionId: id } });
        const detail = await api(`/api/studio/obs/collections/${encodeURIComponent(id)}`);
        st.collection = detail.collection;
        st.canUndo = detail.canUndo;
        st.canRedo = detail.canRedo;
        st.selectedSourceId = null;
        renderAll();
      },
    }, ...st.collections.map((c) => h('option', { value: c.id, selected: c.id === st.collection?.id }, c.name)));

    const profSelect = h('select.st3-select', {
      title: 'Broadcast Profile',
      onchange: async (e) => {
        const id = e.target.value;
        const res = await api('/api/studio/obs/state', { method: 'PUT', body: { activeProfileId: id } });
        if (st.status) st.status.state = res.state;
        syncProfileToCompositor();
        renderAll();
        toast(`Switched profile to ${activeProfile()?.name || ''}`);
      },
    }, ...st.profiles.map((p) => h('option', { value: p.id, selected: p.id === prof?.id }, `${p.name}`)));

    const modes = [
      ['single', 'Single'],
      ['studio', 'Studio Mode'],
      ['multiview', 'Multiview'],
      ['deck', 'Stream Deck'],
    ];
    const modePills = h('div.st3-cam-pills', ...modes.map(([id, label]) =>
      h('button.st3-pill', {
        type: 'button',
        class: st.workspaceMode === id ? 'active' : undefined,
        onclick: () => {
          st.workspaceMode = id;
          if (id === 'studio' || id === 'single') {
            api('/api/studio/obs/state', { method: 'PUT', body: { studioMode: id === 'studio' } }).catch(() => {});
          }
          renderAll();
        },
      }, label),
    ));

    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('broadcast'), 'Broadcast Studio'),
        livePill,
        colSelect,
        profSelect,
      ),
      h('div.st3-group', modePills),
      h('div.st3-group',
        h('button.btn.obs-btn-sm', {
          type: 'button',
          disabled: !st.canUndo,
          title: 'Undo (Ctrl+Z)',
          onclick: () => doUndoRedo('undo'),
        }, icon('undo')),
        h('button.btn.obs-btn-sm', {
          type: 'button',
          class: output.replayActive ? 'obs-btn-replay-on' : undefined,
          title: output.replayActive ? 'Save Instant Replay clip' : 'Arm Rolling Replay Buffer',
          onclick: handleReplayAction,
        }, output.replayActive ? 'Save Replay' : 'Replay Buf'),
        output.recording
          ? h('button.btn.obs-btn-sm', {
              type: 'button',
              onclick: () => output.togglePauseRecording(),
            }, output.paused ? 'Resume' : 'Pause')
          : null,
        h('button.btn.obs-btn-sm', {
          type: 'button',
          disabled: st.busyAction,
          class: output.recording ? 'obs-btn-danger' : undefined,
          onclick: toggleRecord,
        }, output.recording ? 'Stop Rec' : 'Record'),
        h('button.btn.obs-btn-sm', {
          type: 'button',
          disabled: st.busyAction,
          class: output.live ? 'obs-btn-live-on' : 'primary',
          onclick: toggleStream,
        }, output.live ? 'End Stream' : 'Go Live'),
        h('button.btn.obs-btn-sm', {
          type: 'button',
          title: 'Pop-out clean Program Projector window',
          onclick: () => {
            try { compositor.openProjector(); } catch (err) { toast(err.message, 'error'); }
          },
        }, icon('expand')),
        h('button.btn.obs-btn-sm', {
          type: 'button',
          title: 'Broadcast Settings & OBS Import/Export',
          onclick: () => { st.settingsOpen = true; renderModal(); },
        }, icon('gear')),
      ),
    );
  }

  // ---------- Rendering: Left Dock (Scenes + Sources Layer Stack) ----------

  function renderLeftDock() {
    const col = st.collection;
    if (!col) return;
    const scn = editableScene();
    const sourcesTopDown = [...(scn?.sources || [])].reverse();

    const sceneRows = col.scenes.map((s, idx) => {
      const isPgm = s.id === col.activeSceneId;
      const isPvw = st.workspaceMode === 'studio' && s.id === col.previewSceneId;
      return h('div.st3-out-row.obs-scene-row', {
        class: (isPgm || isPvw) ? 'active' : undefined,
        onclick: () => switchScene(s.id),
      },
        s.hotkey ? h('span.obs-hotkey-chip', s.hotkey) : null,
        h('span.st3-out-name', s.name),
        isPgm ? h('span.obs-tag.pgm', 'PGM') : null,
        isPvw ? h('span.obs-tag.pvw', 'PVW') : null,
        h('span.obs-row-tools',
          idx > 0 ? h('button.st3-mini-btn', {
            type: 'button', title: 'Move scene up',
            onclick: (e) => {
              e.stopPropagation();
              [col.scenes[idx - 1], col.scenes[idx]] = [col.scenes[idx], col.scenes[idx - 1]];
              scheduleSaveCollection(); renderLeftDock();
            },
          }, '↑') : null,
          h('button.st3-mini-btn', {
            type: 'button', title: 'Duplicate scene',
            onclick: (e) => {
              e.stopPropagation();
              const copy = structuredClone(s);
              copy.id = uid('scn');
              copy.name = `${s.name} Copy`;
              copy.sources = copy.sources.map((src) => ({ ...src, id: uid('src') }));
              col.scenes.splice(idx + 1, 0, copy);
              scheduleSaveCollection(); renderLeftDock();
            },
          }, icon('copy')),
          col.scenes.length > 1 ? h('button.st3-mini-btn.danger', {
            type: 'button', title: 'Delete scene',
            onclick: (e) => {
              e.stopPropagation();
              col.scenes.splice(idx, 1);
              if (col.activeSceneId === s.id) col.activeSceneId = col.scenes[0].id;
              if (col.previewSceneId === s.id) col.previewSceneId = col.scenes[0].id;
              scheduleSaveCollection(); renderAll();
            },
          }, icon('close')) : null,
        ),
      );
    });

    const sourceRows = sourcesTopDown.map((s, revIdx) => {
      const realIdx = (scn.sources.length - 1) - revIdx;
      const liveConnected = compositor.hasLiveStream(s.id);
      const meta = SOURCE_CATALOG.find((c) => c.type === s.type);
      return h('div.st3-out-row.obs-source-row', {
        class: s.id === st.selectedSourceId ? 'active' : undefined,
        onclick: () => {
          st.selectedSourceId = s.id;
          renderLeftDock();
          renderStageToolbar();
          renderInspector();
        },
      },
        liveConnected ? h('span.obs-live-dot', { title: 'Live capture active' }) : null,
        h('span.obs-src-ico', icon(meta?.icon === 'video' ? 'tv' : meta?.icon === 'mic' ? 'audio' : (meta?.icon || 'cube'))),
        h('span.st3-out-name', { style: !s.visible ? { opacity: '0.45' } : undefined }, s.name),
        h('span.obs-row-tools',
          realIdx < scn.sources.length - 1 ? h('button.st3-mini-btn', {
            type: 'button', title: 'Bring forward',
            onclick: (e) => {
              e.stopPropagation();
              [scn.sources[realIdx], scn.sources[realIdx + 1]] = [scn.sources[realIdx + 1], scn.sources[realIdx]];
              scheduleSaveCollection(); renderLeftDock();
            },
          }, '↑') : null,
          realIdx > 0 ? h('button.st3-mini-btn', {
            type: 'button', title: 'Send backward',
            onclick: (e) => {
              e.stopPropagation();
              [scn.sources[realIdx], scn.sources[realIdx - 1]] = [scn.sources[realIdx - 1], scn.sources[realIdx]];
              scheduleSaveCollection(); renderLeftDock();
            },
          }, '↓') : null,
          h('button.st3-mini-btn', {
            type: 'button', title: s.visible ? 'Hide layer' : 'Show layer',
            onclick: (e) => {
              e.stopPropagation();
              s.visible = !s.visible;
              scheduleSaveCollection(); renderLeftDock();
            },
          }, icon(s.visible ? 'eye' : 'eyeOff')),
          h('button.st3-mini-btn', {
            type: 'button', title: s.locked ? 'Unlock layer' : 'Lock layer',
            onclick: (e) => {
              e.stopPropagation();
              s.locked = !s.locked;
              scheduleSaveCollection(); renderLeftDock(); renderStageToolbar();
            },
          }, icon(s.locked ? 'lock' : 'unlock')),
          h('button.st3-mini-btn.danger', {
            type: 'button', title: 'Remove source',
            onclick: (e) => {
              e.stopPropagation();
              compositor.releaseStream(s.id);
              scn.sources.splice(realIdx, 1);
              if (st.selectedSourceId === s.id) st.selectedSourceId = null;
              scheduleSaveCollection(); renderAll();
            },
          }, icon('close')),
        ),
      );
    });

    fill(leftDock,
      h('div.obs-panel-head-row',
        h('span.st3-panel-head', 'Scenes'),
        h('div.obs-mini-group',
          h('button.st3-mini-btn', { type: 'button', title: 'Add Blank Scene', onclick: () => addScene('blank') }, '+ Blank'),
          h('button.st3-mini-btn', { type: 'button', title: 'Add Cam + Screen Scene', onclick: () => addScene('pip') }, '+ PiP'),
        ),
      ),
      h('div.st3-out-list.obs-scroll-list', ...sceneRows),

      h('div.st3-section',
        h('div.obs-panel-head-row',
          h('span.st3-section-label', `Layers · ${scn?.name || ''}`),
          h('button.btn.obs-btn-xs.primary', {
            type: 'button',
            onclick: () => { st.addSourceOpen = true; renderModal(); },
          }, '+ Source'),
        ),
        h('div.st3-out-list.obs-scroll-list',
          sourceRows.length ? sourceRows : h('p.muted.small', 'No sources yet. Click + Source to add screen, camera, mic, or overlays.'),
        ),
      ),

      h('div.st3-section',
        h('span.st3-section-label', 'Scene Transition'),
        h('div.st3-grid2',
          h('select.st3-select.full', {
            onchange: (e) => {
              col.transition.type = e.target.value;
              scheduleSaveCollection();
            },
          }, ...Object.entries(TRANSITION_LABELS).map(([k, v]) =>
            h('option', { value: k, selected: col.transition?.type === k }, v),
          )),
          h('input.st3-num', {
            type: 'number', min: 50, max: 3000, step: 50,
            value: col.transition?.durationMs ?? 300,
            title: 'Transition duration (ms)',
            onchange: (e) => {
              col.transition.durationMs = clamp(Number(e.target.value), 50, 3000);
              scheduleSaveCollection();
            },
          }),
        ),
      ),
    );
  }

  // ---------- Rendering: Center Stage (Single / Studio / Multiview / Stream Deck) ----------

  const stageToolbar = h('div.obs-stage-bar');
  const stageViewport = h('div.obs-stage-view');

  function renderStageToolbar() {
    const src = selectedSource();
    const safeOn = Boolean(st.status?.state?.safeZones);
    const snapOn = st.status?.state?.snapGuides !== false;

    fill(stageToolbar,
      h('div.st3-group',
        h('button.st3-pill', {
          type: 'button', class: safeOn ? 'active' : undefined,
          onclick: async () => {
            const res = await api('/api/studio/obs/state', { method: 'PUT', body: { safeZones: !safeOn } });
            if (st.status) st.status.state = res.state;
            renderStageToolbar();
          },
        }, 'Safe Zones'),
        h('button.st3-pill', {
          type: 'button', class: snapOn ? 'active' : undefined,
          onclick: async () => {
            const res = await api('/api/studio/obs/state', { method: 'PUT', body: { snapGuides: !snapOn } });
            if (st.status) st.status.state = res.state;
            renderStageToolbar();
          },
        }, 'Snap Guides'),
        h('span.obs-dim-chip', `${compositor.width}×${compositor.height} · ${compositor.fps}fps`),
      ),
      src && src.type !== 'audio_input'
        ? h('div.st3-group',
            h('span.obs-sel-chip', src.name),
            (src.type === 'screen' || src.type === 'camera')
              ? h('button.btn.obs-btn-xs.primary', {
                  type: 'button',
                  onclick: () => bindLiveCapture(src, src.type),
                }, compositor.hasLiveStream(src.id) ? 'Change Input' : `Capture ${src.type === 'screen' ? 'Screen' : 'Camera'}`)
              : null,
            h('button.st3-pill', { type: 'button', disabled: src.locked, onclick: () => applyQuickTransform('fit') }, 'Fit'),
            h('button.st3-pill', { type: 'button', disabled: src.locked, onclick: () => applyQuickTransform('center') }, 'Center'),
            h('button.st3-pill', { type: 'button', disabled: src.locked, onclick: () => applyQuickTransform('circle') }, 'Circle'),
            h('button.st3-pill', { type: 'button', disabled: src.locked, onclick: () => applyQuickTransform('flipX') }, 'Flip H'),
          )
        : h('div.st3-group',
            h('button.btn.obs-btn-xs', { type: 'button', onclick: () => { st.addSourceOpen = true; renderModal(); } }, '+ Add Source'),
          ),
    );
  }

  function renderCenterStage() {
    compositor.multiviewCanvases.clear();
    compositor.displayProgram = null;
    compositor.displayPreview = null;

    if (st.workspaceMode === 'multiview') {
      const col = st.collection;
      const cards = (col?.scenes || []).map((scn) => {
        const cv = h('canvas.obs-mv-canvas', { width: 480, height: 270 });
        compositor.multiviewCanvases.set(scn.id, cv);
        const isPgm = scn.id === col.activeSceneId;
        const isPvw = scn.id === col.previewSceneId;
        return h('div.obs-mv-tile', {
          class: isPgm ? 'pgm' : isPvw ? 'pvw' : undefined,
          onclick: () => switchScene(scn.id, { forceProgram: true }),
          oncontextmenu: (e) => {
            e.preventDefault();
            col.previewSceneId = scn.id;
            renderCenterStage();
            renderLeftDock();
          },
        },
          cv,
          h('div.obs-mv-label',
            scn.hotkey ? h('span.obs-hotkey-chip', scn.hotkey) : null,
            h('span', scn.name),
            isPgm ? h('span.obs-tag.pgm', 'LIVE') : isPvw ? h('span.obs-tag.pvw', 'PVW') : null,
          ),
        );
      });
      fill(stageViewport, h('div.obs-multiview-grid', ...cards));
    } else if (st.workspaceMode === 'deck') {
      renderStreamDeckStage();
    } else if (st.workspaceMode === 'studio') {
      const pvwCanvas = h('canvas.obs-canvas');
      const pgmCanvas = h('canvas.obs-canvas');
      bindCanvasInteractions(pvwCanvas);
      compositor.displayPreview = pvwCanvas;
      compositor.displayProgram = pgmCanvas;

      const tbar = h('input.obs-tbar', {
        type: 'range', min: 0, max: 100, value: Math.round(compositor.tBarProgress * 100),
        oninput: (e) => {
          compositor.tBarProgress = Number(e.target.value) / 100;
          if (compositor.tBarProgress >= 0.99) {
            compositor.tBarProgress = 0;
            executeStudioTransition('cut');
          }
        },
      });

      const col = st.collection;
      const pvwName = col?.scenes.find((s) => s.id === col.previewSceneId)?.name || 'Preview';
      const pgmName = col?.scenes.find((s) => s.id === col.activeSceneId)?.name || 'Program';

      fill(stageViewport,
        h('div.obs-studio-split',
          h('div.obs-monitor-pane.pvw',
            h('div.obs-monitor-head', h('span.obs-tag.pvw', 'PREVIEW'), h('span', pvwName)),
            h('div.obs-canvas-box', pvwCanvas),
          ),
          h('div.obs-tbar-column',
            h('button.btn.primary.obs-btn-sm', { type: 'button', onclick: () => executeStudioTransition() }, 'Transition'),
            h('button.btn.obs-btn-xs', { type: 'button', onclick: () => executeStudioTransition('cut') }, 'Cut'),
            h('button.btn.obs-btn-xs', { type: 'button', onclick: () => executeStudioTransition('fade') }, 'Fade'),
            h('div.obs-tbar-wrap',
              h('span.small.muted', 'T-Bar'),
              tbar,
            ),
          ),
          h('div.obs-monitor-pane.pgm',
            h('div.obs-monitor-head', h('span.obs-tag.pgm', 'PROGRAM'), h('span', pgmName)),
            h('div.obs-canvas-box', pgmCanvas),
          ),
        ),
      );
    } else {
      const pgmCanvas = h('canvas.obs-canvas');
      bindCanvasInteractions(pgmCanvas);
      compositor.displayProgram = pgmCanvas;
      fill(stageViewport,
        h('div.obs-single-stage',
          h('div.obs-canvas-box', pgmCanvas),
        ),
      );
    }

    fill(centerStage, stageToolbar, stageViewport);
    renderStageToolbar();
  }

  function renderStreamDeckStage() {
    const col = st.collection;
    const state = st.status?.state;
    const pgm = programScene();
    const audioSources = (pgm?.sources || []).filter((s) => s.type === 'audio_input' || s.type === 'screen' || s.type === 'media');

    const pad = (title, sub, cls, onclick) =>
      h('button.obs-deck-pad', { type: 'button', class: cls, onclick },
        h('span.obs-deck-title', title),
        sub ? h('span.obs-deck-sub', sub) : null,
      );

    fill(stageViewport,
      h('div.obs-deck-wrap',
        h('div.obs-deck-group',
          h('div.st3-section-label', 'Scenes'),
          h('div.obs-deck-grid', ...(col?.scenes || []).map((s) =>
            pad(s.name, s.id === col.activeSceneId ? 'ON AIR' : `Key ${s.hotkey || '—'}`, s.id === col.activeSceneId ? 'active-pgm' : '', () => switchScene(s.id, { forceProgram: true })),
          )),
        ),
        h('div.obs-deck-group',
          h('div.st3-section-label', 'Production & Replay'),
          h('div.obs-deck-grid',
            pad(output.live ? 'End Stream' : 'Go Live', output.live ? clock(output.getLiveElapsedSec()) : 'FFmpeg Output', output.live ? 'active-pgm' : 'accent', toggleStream),
            pad(output.recording ? 'Stop Record' : 'Start Record', output.recording ? clock(output.getRecordElapsedSec()) : 'Local Vault', output.recording ? 'active-rec' : '', toggleRecord),
            pad(output.replayActive ? 'Save Replay' : 'Arm Replay', `${activeProfile()?.output?.replayBufferSec || 30}s Ring`, output.replayActive ? 'active-ok' : '', handleReplayAction),
            ...audioSources.map((s) =>
              pad(s.muted ? `Unmute ${s.name}` : `Mute ${s.name}`, s.muted ? 'MUTED' : `${Math.round((s.volume ?? 1) * 100)}%`, s.muted ? 'active-rec' : '', () => {
                s.muted = !s.muted;
                scheduleSaveCollection();
                renderCenterStage();
                renderBottomDock();
              }),
            ),
          ),
        ),
        h('div.obs-deck-group',
          h('div.st3-section-label', 'Lower Thirds'),
          h('div.obs-deck-grid',
            ...(state?.lowerThirds || []).map((lt) =>
              pad(lt.title, lt.subtitle, '', () => {
                compositor.showLowerThird(lt);
                toast(`Displayed lower third: ${lt.title}`);
              }),
            ),
            pad('Clear Overlay', 'Hide active banner', '', () => compositor.showLowerThird(null)),
          ),
        ),
        h('div.obs-deck-group',
          h('div.st3-section-label', 'Soundboard'),
          h('div.obs-deck-grid',
            ...(state?.soundboard || []).map((sfx) =>
              pad(sfx.name, sfx.kind === 'synth' ? 'Studio SFX' : 'Audio', 'sfx', () => {
                if (sfx.kind === 'asset' && sfx.assetName) audio.playAudioUrl(`/api/studio/obs/assets/${encodeURIComponent(sfx.assetName)}`, sfx.volume);
                else audio.playSynth(sfx.synthPreset || 'chime', sfx.volume);
              }),
            ),
          ),
        ),
      ),
    );
  }

  // ---------- Rendering: Right Contextual Inspector ----------

  function renderInspector() {
    const tabs = [
      ['properties', 'Properties'],
      ['transform', 'Transform'],
      ['filters', 'Filters'],
      ['vault', `Vault (${st.recordings.length})`],
    ];
    const tabBar = h('div.obs-tab-row', ...tabs.map(([id, label]) =>
      h('button.st3-pill', {
        type: 'button',
        class: st.inspectorTab === id ? 'active' : undefined,
        onclick: () => { st.inspectorTab = id; renderInspector(); },
      }, label),
    ));

    const body = h('div.obs-inspector-body');
    if (st.inspectorTab === 'vault') renderVaultTab(body);
    else if (st.inspectorTab === 'transform') renderTransformTab(body);
    else if (st.inspectorTab === 'filters') renderFiltersTab(body);
    else renderPropertiesTab(body);

    fill(rightDock, tabBar, body);
  }

  function sliderField(label, value, min, max, step, suffix, onChange) {
    const valEl = h('span.stp-val', `${value}${suffix}`);
    return h('label.stp-slider',
      h('div.stp-slider-head', h('span', label), valEl),
      h('input.stp-range', {
        type: 'range', min, max, step, value,
        oninput: (e) => {
          const v = Number(e.target.value);
          valEl.textContent = `${v}${suffix}`;
          onChange(v);
        },
        onchange: () => scheduleSaveCollection(),
      }),
    );
  }

  function renderPropertiesTab(body) {
    const src = selectedSource();
    if (!src) {
      const scn = editableScene();
      fill(body,
        h('div.st3-section-label', 'Scene Settings'),
        scn ? h('label.st3-field', 'Scene Name',
          h('input.st3-text', {
            value: scn.name,
            oninput: (e) => { scn.name = e.target.value; scheduleSaveCollection(); renderLeftDock(); },
          }),
        ) : null,
        scn ? h('label.st3-field', 'Canvas Background',
          h('input.st3-color', {
            type: 'color', value: scn.background || '#111622',
            oninput: (e) => { scn.background = e.target.value; scheduleSaveCollection(); },
          }),
        ) : null,
        h('p.muted.small', 'Click any layer on the canvas or in the Layers list to edit its properties, transforms, or live filters.'),
      );
      return;
    }

    const s = src.settings || (src.settings = {});
    const fields = [
      h('label.st3-field', 'Source Name',
        h('input.st3-text', {
          value: src.name,
          oninput: (e) => { src.name = e.target.value; scheduleSaveCollection(); renderLeftDock(); },
        }),
      ),
    ];

    if (src.type === 'screen') {
      const live = compositor.hasLiveStream(src.id);
      fields.push(
        h('div.st3-grid2',
          h('button.btn.primary.obs-btn-sm', { type: 'button', onclick: () => bindLiveCapture(src, 'screen') }, live ? 'Switch Window' : 'Pick Screen / Window'),
          live ? h('button.btn.obs-btn-sm', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderInspector(); renderLeftDock(); } }, 'Disconnect') : null,
        ),
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: s.audio !== false, onchange: (e) => { s.audio = e.target.checked; scheduleSaveCollection(); } }),
          'Capture system / tab audio',
        ),
      );
    } else if (src.type === 'camera') {
      const live = compositor.hasLiveStream(src.id);
      fields.push(
        h('label.st3-field', 'Camera Device',
          h('select.st3-select.full', {
            onchange: (e) => { s.deviceId = e.target.value; scheduleSaveCollection(); void bindLiveCapture(src, 'camera', e.target.value); },
          },
            h('option', { value: '' }, 'Default Camera'),
            ...st.devices.video.map((d, i) => h('option', { value: d.deviceId, selected: s.deviceId === d.deviceId }, d.label || `Camera ${i + 1}`)),
          ),
        ),
        h('div.st3-grid2',
          h('button.btn.primary.obs-btn-sm', { type: 'button', onclick: () => bindLiveCapture(src, 'camera', s.deviceId || '') }, live ? 'Reconnect' : 'Start Camera'),
          live ? h('button.btn.obs-btn-sm', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderInspector(); renderLeftDock(); } }, 'Stop Camera') : null,
        ),
        h('div.st3-grid2',
          h('label.st3-field', 'Frame Border (px)',
            h('input.st3-num', { type: 'number', min: 0, max: 24, value: s.borderWidth || 0, oninput: (e) => { s.borderWidth = Number(e.target.value) || 0; scheduleSaveCollection(); } }),
          ),
          h('label.st3-field', 'Frame Color',
            h('input.st3-color', { type: 'color', value: s.borderColor || '#f2b544', oninput: (e) => { s.borderColor = e.target.value; scheduleSaveCollection(); } }),
          ),
        ),
      );
    } else if (src.type === 'audio_input') {
      const live = compositor.hasLiveStream(src.id);
      fields.push(
        h('label.st3-field', 'Microphone Device',
          h('select.st3-select.full', {
            onchange: (e) => { s.deviceId = e.target.value; scheduleSaveCollection(); void bindLiveCapture(src, 'audio_input', e.target.value); },
          },
            h('option', { value: '' }, 'Default Microphone'),
            ...st.devices.audio.map((d, i) => h('option', { value: d.deviceId, selected: s.deviceId === d.deviceId }, d.label || `Microphone ${i + 1}`)),
          ),
        ),
        h('div.st3-grid2',
          h('button.btn.primary.obs-btn-sm', { type: 'button', onclick: () => bindLiveCapture(src, 'audio_input', s.deviceId || '') }, live ? 'Reconnect Mic' : 'Enable Mic'),
          live ? h('button.btn.obs-btn-sm', { type: 'button', onclick: () => { compositor.releaseStream(src.id); renderInspector(); renderBottomDock(); } }, 'Disconnect') : null,
        ),
      );
    } else if (src.type === 'text') {
      fields.push(
        h('label.st3-field', 'Headline Text',
          h('input.st3-text', { value: s.text || '', oninput: (e) => { s.text = e.target.value; scheduleSaveCollection(); } }),
        ),
        h('label.st3-field', 'Subtitle / Secondary Line',
          h('input.st3-text', { value: s.subtitle || '', oninput: (e) => { s.subtitle = e.target.value; scheduleSaveCollection(); } }),
        ),
        sliderField('Font Size', s.fontSize || 48, 16, 160, 2, 'px', (v) => { s.fontSize = v; }),
        h('div.st3-grid2',
          h('label.st3-field', 'Text Color', h('input.st3-color', { type: 'color', value: s.color || '#ebe6da', oninput: (e) => { s.color = e.target.value; scheduleSaveCollection(); } })),
          h('label.st3-field', 'Accent Color', h('input.st3-color', { type: 'color', value: s.accentColor || '#f2b544', oninput: (e) => { s.accentColor = e.target.value; scheduleSaveCollection(); } })),
        ),
        h('div.st3-grid2',
          h('label.st3-field', 'Align',
            h('select.st3-select.full', { onchange: (e) => { s.align = e.target.value; scheduleSaveCollection(); } },
              ...['left', 'center', 'right'].map((a) => h('option', { value: a, selected: (s.align || 'left') === a }, a)),
            ),
          ),
          h('label.st3-field', 'Card Background',
            h('select.st3-select.full', { onchange: (e) => { s.bgColor = e.target.value; scheduleSaveCollection(); } },
              h('option', { value: 'transparent', selected: s.bgColor === 'transparent' }, 'Transparent'),
              h('option', { value: 'rgba(20,24,35,0.86)', selected: s.bgColor === 'rgba(20,24,35,0.86)' }, 'Dark Glass'),
              h('option', { value: 'rgba(10,12,18,0.95)', selected: s.bgColor === 'rgba(10,12,18,0.95)' }, 'Solid Cinema'),
            ),
          ),
        ),
        sliderField('Scroll Ticker Speed', s.marqueeSpeed || 0, 0, 220, 10, ' px/s', (v) => { s.marqueeSpeed = v; }),
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: Boolean(s.lowerThird), onchange: (e) => { s.lowerThird = e.target.checked; scheduleSaveCollection(); } }),
          'Lower-third accent bar style',
        ),
      );
    } else if (src.type === 'color') {
      fields.push(
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: Boolean(s.gradient), onchange: (e) => { s.gradient = e.target.checked; scheduleSaveCollection(); renderInspector(); } }),
          'Two-tone Studio Gradient',
        ),
        h('div.st3-grid2',
          h('label.st3-field', 'Color 1', h('input.st3-color', { type: 'color', value: s.color || '#141823', oninput: (e) => { s.color = e.target.value; scheduleSaveCollection(); } })),
          s.gradient ? h('label.st3-field', 'Color 2', h('input.st3-color', { type: 'color', value: s.color2 || '#232c44', oninput: (e) => { s.color2 = e.target.value; scheduleSaveCollection(); } })) : null,
        ),
        s.gradient ? sliderField('Gradient Angle', s.angle ?? 135, 0, 360, 5, '°', (v) => { s.angle = v; }) : null,
      );
    } else if (src.type === 'clock') {
      fields.push(
        h('label.st3-field', 'Mode',
          h('select.st3-select.full', { onchange: (e) => { s.mode = e.target.value; compositor.resetClock(src.id, s.countdownSec || 300); scheduleSaveCollection(); renderInspector(); } },
            h('option', { value: 'clock', selected: (s.mode || 'clock') === 'clock' }, 'Live Clock'),
            h('option', { value: 'countdown', selected: s.mode === 'countdown' }, 'Countdown Timer'),
            h('option', { value: 'stopwatch', selected: s.mode === 'stopwatch' }, 'Stopwatch'),
          ),
        ),
        h('label.st3-field', 'Badge Label', h('input.st3-text', { value: s.label || '', oninput: (e) => { s.label = e.target.value; scheduleSaveCollection(); } })),
        s.mode === 'countdown'
          ? h('label.st3-field', 'Countdown Seconds',
              h('input.st3-num', { type: 'number', min: 10, max: 7200, value: s.countdownSec || 300, onchange: (e) => { s.countdownSec = Number(e.target.value) || 300; compositor.resetClock(src.id, s.countdownSec); scheduleSaveCollection(); } }),
            )
          : null,
        (s.mode === 'countdown' || s.mode === 'stopwatch')
          ? h('div.st3-grid2',
              h('button.btn.obs-btn-sm', { type: 'button', onclick: () => compositor.toggleClock(src.id, s.countdownSec || 300) }, 'Play / Pause'),
              h('button.btn.obs-btn-sm', { type: 'button', onclick: () => compositor.resetClock(src.id, s.mode === 'countdown' ? (s.countdownSec || 300) : 0) }, 'Reset'),
            )
          : null,
        sliderField('Font Size', s.fontSize || 32, 16, 120, 2, 'px', (v) => { s.fontSize = v; }),
      );
    } else if (src.type === 'image' || src.type === 'media' || src.type === 'slideshow') {
      const isMedia = src.type === 'media';
      fields.push(
        h('div.st3-grid2',
          h('button.btn.primary.obs-btn-sm', { type: 'button', onclick: () => assetUploadInput.click() }, 'Upload File'),
          h('button.btn.obs-btn-sm', {
            type: 'button',
            onclick: () => openLibraryPicker(isMedia ? 'video' : 'photo', src.id),
          }, isMedia ? 'Rubicon Video' : 'Rubicon Photo'),
        ),
        h('label.st3-field', isMedia ? 'Video URL' : 'Image URL',
          h('input.st3-text', {
            value: s.url || '',
            placeholder: '/api/studio/obs/assets/...',
            onchange: (e) => { s.url = e.target.value.trim(); scheduleSaveCollection(); },
          }),
        ),
        isMedia ? h('div.st3-grid2',
          h('button.btn.obs-btn-xs', {
            type: 'button',
            onclick: () => {
              const vid = compositor.mediaEls.get(src.id)?.video;
              if (vid) { if (vid.paused) vid.play().catch(() => {}); else vid.pause(); }
            },
          }, 'Play / Pause'),
          h('button.btn.obs-btn-xs', {
            type: 'button',
            onclick: () => {
              const vid = compositor.mediaEls.get(src.id)?.video;
              if (vid) { vid.currentTime = 0; vid.play().catch(() => {}); }
            },
          }, 'Restart'),
        ) : null,
        isMedia ? h('label.st3-check',
          h('input', { type: 'checkbox', checked: s.loop !== false, onchange: (e) => { s.loop = e.target.checked; scheduleSaveCollection(); } }),
          'Loop playback',
        ) : null,
        st.assets.length ? h('div.st3-section',
          h('span.st3-section-label', 'Uploaded Studio Assets'),
          h('div.obs-asset-pills', ...st.assets.filter((a) => isMedia ? a.kind === 'video' : a.kind === 'image').slice(0, 8).map((a) =>
            h('button.st3-pill', {
              type: 'button',
              onclick: () => {
                if (src.type === 'slideshow') s.urls = [...(s.urls || []), a.url];
                else s.url = a.url;
                scheduleSaveCollection();
                renderInspector();
              },
            }, a.originalName.slice(0, 22)),
          )),
        ) : null,
      );
    } else if (src.type === 'browser') {
      fields.push(
        h('label.st3-field', 'Widget Type',
          h('select.st3-select.full', { onchange: (e) => { s.widgetKind = e.target.value; scheduleSaveCollection(); renderInspector(); } },
            h('option', { value: 'goal', selected: (s.widgetKind || 'goal') === 'goal' }, 'Stream Goal Bar'),
            h('option', { value: 'ticker', selected: s.widgetKind === 'ticker' }, 'Scrolling News Ticker'),
            h('option', { value: 'card', selected: s.widgetKind === 'card' }, 'Info / Social Card'),
          ),
        ),
        h('label.st3-field', 'Title / Message', h('input.st3-text', { value: s.title || '', oninput: (e) => { s.title = e.target.value; scheduleSaveCollection(); } })),
        (s.widgetKind || 'goal') === 'goal' ? h('div.st3-grid2',
          h('label.st3-field', 'Current', h('input.st3-num', { type: 'number', value: s.goalCurrent ?? 64, oninput: (e) => { s.goalCurrent = Number(e.target.value) || 0; scheduleSaveCollection(); } })),
          h('label.st3-field', 'Target', h('input.st3-num', { type: 'number', min: 1, value: s.goalTarget ?? 100, oninput: (e) => { s.goalTarget = Math.max(1, Number(e.target.value) || 100); scheduleSaveCollection(); } })),
        ) : null,
        h('label.st3-field', 'Accent Color', h('input.st3-color', { type: 'color', value: s.accentColor || '#f2b544', oninput: (e) => { s.accentColor = e.target.value; scheduleSaveCollection(); } })),
      );
    }

    fill(body, ...fields);
  }

  function renderTransformTab(body) {
    const src = selectedSource();
    if (!src || src.type === 'audio_input') {
      fill(body, h('p.muted.small', 'Select a visual layer to adjust position, size, rotation, cropping, and 9-point alignment.'));
      return;
    }
    const tr = src.transform;
    const cw = compositor.width;
    const ch = compositor.height;

    const anchorPts = [
      ['TL', 0, 0], ['TC', 0.5, 0], ['TR', 1, 0],
      ['ML', 0, 0.5], ['C', 0.5, 0.5], ['MR', 1, 0.5],
      ['BL', 0, 1], ['BC', 0.5, 1], ['BR', 1, 1],
    ];
    const alignGrid = h('div.obs-align-grid', ...anchorPts.map(([lbl, ax, ay]) =>
      h('button.st3-pill', {
        type: 'button',
        onclick: () => {
          tr.x = Math.round((cw - tr.width) * ax);
          tr.y = Math.round((ch - tr.height) * ay);
          scheduleSaveCollection();
          renderInspector();
        },
      }, lbl),
    ));

    const num = (label, key) => h('label.st3-field', label,
      h('input.st3-num', {
        type: 'number', value: Math.round(tr[key] || 0),
        oninput: (e) => { tr[key] = Number(e.target.value) || 0; scheduleSaveCollection(); },
      }),
    );

    fill(body,
      h('span.st3-section-label', '9-Point Smart Alignment'),
      alignGrid,
      h('div.st3-grid2', num('X', 'x'), num('Y', 'y')),
      h('div.st3-grid2', num('Width', 'width'), num('Height', 'height')),
      sliderField('Rotation', Math.round(tr.rotation || 0), 0, 360, 1, '°', (v) => { tr.rotation = v; }),
      sliderField('Opacity', Math.round((tr.opacity ?? 1) * 100), 5, 100, 1, '%', (v) => { tr.opacity = v / 100; }),
      sliderField('Corner Radius', Math.round(tr.borderRadius || 0), 0, 300, 2, 'px', (v) => { tr.borderRadius = v; }),
      h('label.st3-field', 'Fit Mode',
        h('select.st3-select.full', { onchange: (e) => { tr.fitMode = e.target.value; scheduleSaveCollection(); } },
          ...['contain', 'cover', 'stretch'].map((m) => h('option', { value: m, selected: (tr.fitMode || 'contain') === m }, m)),
        ),
      ),
      h('div.st3-section',
        h('span.st3-section-label', 'Crop Margins (px)'),
        h('div.st3-grid2', num('Top', 'cropTop'), num('Bottom', 'cropBottom')),
        h('div.st3-grid2', num('Left', 'cropLeft'), num('Right', 'cropRight')),
      ),
      h('div.st3-grid2',
        h('button.btn.obs-btn-xs', { type: 'button', onclick: () => applyQuickTransform('fit') }, 'Fit Canvas'),
        h('button.btn.obs-btn-xs', { type: 'button', onclick: () => applyQuickTransform('reset') }, 'Reset'),
      ),
    );
  }

  function renderFiltersTab(body) {
    const src = selectedSource();
    if (!src) {
      fill(body, h('p.muted.small', 'Select any visual or audio source to stack live Chroma Key, LUTs, Color Grading, or Web Audio DSP filters.'));
      return;
    }
    const isAudioOnly = src.type === 'audio_input';
    const availableFilters = isAudioOnly
      ? [['highpass', 'High-Pass'], ['eq_3band', '3-Band EQ'], ['compressor', 'Compressor'], ['noise_gate', 'Noise Gate'], ['gain', 'Gain']]
      : [['chroma_key', 'Chroma Key'], ['color_grade', 'Color Grade'], ['lut_preset', 'Color LUT'], ['blur', 'Blur'], ['vignette', 'Vignette'], ['scroll', 'Scroll'], ['compressor', 'Audio Comp'], ['eq_3band', 'Audio EQ']];

    const addBar = h('div.obs-filter-chips', ...availableFilters.map(([type, label]) =>
      h('button.st3-pill', {
        type: 'button',
        onclick: () => {
          src.filters = [...(src.filters || []), makeDefaultFilter(type)];
          scheduleSaveCollection();
          renderInspector();
        },
      }, `+ ${label}`),
    ));

    const cards = (src.filters || []).map((flt, idx) => {
      const p = flt.params || (flt.params = {});
      const controls = [];
      if (flt.type === 'chroma_key') {
        controls.push(
          h('label.st3-field', 'Key Color (Green/Blue Screen)',
            h('input.st3-color', { type: 'color', value: p.color || '#00d43b', oninput: (e) => { p.color = e.target.value; scheduleSaveCollection(); } }),
          ),
          sliderField('Similarity', p.similarity ?? 85, 10, 200, 2, '', (v) => { p.similarity = v; }),
          sliderField('Smoothness', p.smoothness ?? 35, 1, 120, 2, '', (v) => { p.smoothness = v; }),
          sliderField('Spill Suppression', Math.round((p.spill ?? 0.5) * 100), 0, 100, 5, '%', (v) => { p.spill = v / 100; }),
        );
      } else if (flt.type === 'color_grade') {
        controls.push(
          sliderField('Brightness', p.brightness ?? 100, 30, 200, 2, '%', (v) => { p.brightness = v; }),
          sliderField('Contrast', p.contrast ?? 100, 30, 200, 2, '%', (v) => { p.contrast = v; }),
          sliderField('Saturation', p.saturation ?? 100, 0, 250, 2, '%', (v) => { p.saturation = v; }),
          sliderField('Hue Rotate', p.hue ?? 0, -180, 180, 5, '°', (v) => { p.hue = v; }),
        );
      } else if (flt.type === 'lut_preset') {
        controls.push(
          h('div.stp-presets', ...LUT_PRESETS.map((preset) =>
            h('button.st3-pill', {
              type: 'button', class: (p.preset || 'none') === preset ? 'active' : undefined,
              onclick: () => { p.preset = preset; scheduleSaveCollection(); renderInspector(); },
            }, preset),
          )),
        );
      } else if (flt.type === 'blur') {
        controls.push(sliderField('Radius', p.radius ?? 4, 0, 30, 1, 'px', (v) => { p.radius = v; }));
      } else if (flt.type === 'vignette') {
        controls.push(sliderField('Amount', Math.round((p.amount ?? 0.55) * 100), 10, 100, 5, '%', (v) => { p.amount = v / 100; }));
      } else if (flt.type === 'scroll') {
        controls.push(
          sliderField('Speed X', p.speedX ?? 40, -200, 200, 5, ' px/s', (v) => { p.speedX = v; }),
          sliderField('Speed Y', p.speedY ?? 0, -200, 200, 5, ' px/s', (v) => { p.speedY = v; }),
        );
      } else if (flt.type === 'gain') {
        controls.push(sliderField('Gain Boost', p.db ?? 0, -24, 24, 1, ' dB', (v) => { p.db = v; }));
      } else if (flt.type === 'highpass') {
        controls.push(sliderField('Cutoff Frequency', p.frequency ?? 80, 20, 300, 5, ' Hz', (v) => { p.frequency = v; }));
      } else if (flt.type === 'noise_gate') {
        controls.push(sliderField('Open Threshold', p.threshold ?? -42, -60, -10, 1, ' dB', (v) => { p.threshold = v; }));
      } else if (flt.type === 'compressor') {
        controls.push(
          sliderField('Threshold', p.threshold ?? -18, -50, 0, 1, ' dB', (v) => { p.threshold = v; }),
          sliderField('Ratio', p.ratio ?? 4, 1, 16, 0.5, ':1', (v) => { p.ratio = v; }),
        );
      } else if (flt.type === 'eq_3band') {
        controls.push(
          sliderField('Low (120Hz)', p.low ?? 0, -15, 15, 1, ' dB', (v) => { p.low = v; }),
          sliderField('Mid (1kHz)', p.mid ?? 0, -15, 15, 1, ' dB', (v) => { p.mid = v; }),
          sliderField('High (6kHz)', p.high ?? 0, -15, 15, 1, ' dB', (v) => { p.high = v; }),
        );
      }

      return h('div.st3-mod-card',
        h('div.st3-mod-head',
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: flt.enabled !== false, onchange: (e) => { flt.enabled = e.target.checked; scheduleSaveCollection(); } }),
            h('strong', flt.name),
          ),
          h('button.st3-mini-btn.danger', {
            type: 'button',
            onclick: () => { src.filters.splice(idx, 1); scheduleSaveCollection(); renderInspector(); },
          }, icon('close')),
        ),
        ...controls,
      );
    });

    fill(body,
      h('span.st3-section-label', `Add Live Filter · ${src.name}`),
      addBar,
      cards.length ? cards : h('p.muted.small', 'No filters active on this source yet.'),
    );
  }

  function renderVaultTab(body) {
    if (!st.recordings.length) {
      fill(body,
        h('div.obs-empty-vault',
          icon('film'),
          h('p', 'No recordings or replays yet'),
          h('p.muted.small', 'Click Record or arm Replay Buffer in the top bar. Saved clips appear here with 1-click MP4 remux and preview.'),
        ),
      );
      return;
    }

    const cards = st.recordings.map((rec) =>
      h('div.obs-rec-card',
        rec.thumbUrl
          ? h('img.obs-rec-thumb', { src: rec.thumbUrl, alt: rec.name, onclick: () => { st.previewRecording = rec; renderModal(); } })
          : h('div.obs-rec-thumb.placeholder', { onclick: () => { st.previewRecording = rec; renderModal(); } }, icon('play')),
        h('div.obs-rec-info',
          h('div.obs-rec-name', rec.name),
          h('div.obs-rec-meta',
            h('span.st3-tag', rec.kind.toUpperCase()),
            h('span', `${rec.format.toUpperCase()} · ${bytes(rec.bytes)}`),
            rec.durationSec ? h('span', ` · ${clock(rec.durationSec)}`) : null,
          ),
          h('div.obs-rec-actions',
            h('button.st3-pill', { type: 'button', onclick: () => { st.previewRecording = rec; renderModal(); } }, 'Play'),
            st.status?.local && rec.format !== 'mp4'
              ? h('button.st3-pill', {
                  type: 'button',
                  onclick: async () => {
                    toast('Remuxing to MP4 via FFmpeg…');
                    try {
                      const out = await api(`/api/studio/obs/recordings/${encodeURIComponent(rec.id)}/remux`, { method: 'POST', body: { format: 'mp4' } });
                      st.recordings = [out.recording, ...st.recordings];
                      renderInspector();
                      toast(`Created ${out.recording.name}`);
                    } catch (err) { toast(err.message, 'error'); }
                  },
                }, '→ MP4')
              : null,
            st.status?.local && rec.format !== 'gif'
              ? h('button.st3-pill', {
                  type: 'button',
                  onclick: async () => {
                    toast('Creating GIF clip…');
                    try {
                      const out = await api(`/api/studio/obs/recordings/${encodeURIComponent(rec.id)}/remux`, { method: 'POST', body: { format: 'gif' } });
                      st.recordings = [out.recording, ...st.recordings];
                      renderInspector();
                      toast(`Created ${out.recording.name}`);
                    } catch (err) { toast(err.message, 'error'); }
                  },
                }, '→ GIF')
              : null,
            h('a.st3-pill', { href: `${rec.url}?download=1`, download: rec.filename }, 'Save'),
            h('button.st3-mini-btn.danger', {
              type: 'button',
              title: 'Delete recording',
              onclick: async () => {
                await api(`/api/studio/obs/recordings/${encodeURIComponent(rec.id)}`, { method: 'DELETE' });
                st.recordings = st.recordings.filter((r) => r.id !== rec.id);
                renderInspector();
              },
            }, icon('close')),
          ),
        ),
      ),
    );
    fill(body, h('div.obs-vault-list', ...cards));
  }

  // ---------- Rendering: Bottom Pro Audio Mixer + Soundboard + Lower Thirds ----------

  const meterEls = new Map(); // channelId -> { fillEl, peakEl, dbEl }

  function renderBottomDock() {
    meterEls.clear();
    const tabs = [
      ['mixer', 'Pro Audio Mixer'],
      ['soundboard', 'Soundboard SFX'],
      ['lowerthirds', 'Lower Thirds'],
    ];
    const head = h('div.obs-bottom-head',
      h('div.st3-cam-pills', ...tabs.map(([id, label]) =>
        h('button.st3-pill', {
          type: 'button', class: st.bottomTab === id ? 'active' : undefined,
          onclick: () => { st.bottomTab = id; renderBottomDock(); },
        }, label),
      )),
      st.bottomTab === 'mixer'
        ? h('button.btn.obs-btn-xs', {
            type: 'button',
            onclick: () => addSourceToEditableScene('audio_input'),
          }, '+ Add Mic')
        : null,
    );

    const content = h('div.obs-bottom-content');

    if (st.bottomTab === 'soundboard') {
      const pads = (st.status?.state?.soundboard || []).map((sfx) =>
        h('button.obs-sfx-pad', {
          type: 'button',
          style: { borderColor: sfx.color },
          onclick: () => {
            if (sfx.kind === 'asset' && sfx.assetName) audio.playAudioUrl(`/api/studio/obs/assets/${encodeURIComponent(sfx.assetName)}`, sfx.volume);
            else audio.playSynth(sfx.synthPreset || 'chime', sfx.volume);
          },
        },
          h('span.obs-sfx-dot', { style: { background: sfx.color } }),
          h('span', sfx.name),
        ),
      );
      fill(content, h('div.obs-sfx-strip', ...pads));
    } else if (st.bottomTab === 'lowerthirds') {
      const items = st.status?.state?.lowerThirds || [];
      fill(content,
        h('div.obs-lt-strip',
          ...items.map((lt) =>
            h('div.obs-lt-card',
              h('div.obs-lt-accent', { style: { background: lt.accent } }),
              h('div.obs-lt-text', h('strong', lt.title), h('span.muted.small', lt.subtitle)),
              h('button.btn.obs-btn-xs.primary', {
                type: 'button',
                onclick: () => { compositor.showLowerThird(lt); toast(`Showing "${lt.title}"`); },
              }, 'Show'),
            ),
          ),
          h('button.btn.obs-btn-xs', {
            type: 'button',
            onclick: () => { compositor.showLowerThird(null); toast('Cleared Lower Third'); },
          }, 'Hide Active'),
        ),
      );
    } else {
      const scn = programScene();
      const channels = (scn?.sources || []).filter((s) => s.type === 'audio_input' || s.type === 'screen' || s.type === 'media');

      const buildMeterBar = (id) => {
        const fillEl = h('div.obs-vu-fill');
        const peakEl = h('div.obs-vu-peak');
        const dbEl = h('span.obs-vu-db', '-∞ dB');
        meterEls.set(id, { fillEl, peakEl, dbEl });
        return { bar: h('div.obs-vu-track', fillEl, peakEl), dbEl };
      };

      const strips = [];

      // Master Output Channel
      const masterMeter = buildMeterBar('__master');
      strips.push(
        h('div.obs-ch-strip.master',
          h('div.obs-ch-top',
            h('strong', 'Master Bus'),
            masterMeter.dbEl,
          ),
          masterMeter.bar,
          h('div.obs-ch-controls',
            h('input.stp-range', {
              type: 'range', min: 0, max: 150, value: Math.round(audio.masterVolume * 100),
              oninput: (e) => audio.setMaster(Number(e.target.value) / 100, audio.masterMuted),
            }),
            h('button.obs-ch-btn', {
              type: 'button', class: audio.masterMuted ? 'muted' : undefined,
              onclick: () => { audio.setMaster(audio.masterVolume, !audio.masterMuted); renderBottomDock(); },
            }, audio.masterMuted ? 'MUTED' : 'M'),
          ),
        ),
      );

      // Source Audio Channels
      for (const s of channels) {
        const m = buildMeterBar(s.id);
        const live = compositor.hasLiveStream(s.id) || (s.type === 'media' && Boolean(s.settings?.url));
        strips.push(
          h('div.obs-ch-strip',
            h('div.obs-ch-top',
              h('span.obs-ch-name',
                live ? h('span.obs-live-dot') : null,
                s.name,
              ),
              m.dbEl,
            ),
            m.bar,
            h('div.obs-ch-controls',
              h('input.stp-range', {
                type: 'range', min: 0, max: 200, value: Math.round((s.volume ?? 1) * 100),
                oninput: (e) => { s.volume = Number(e.target.value) / 100; },
                onchange: () => scheduleSaveCollection(),
              }),
              h('button.obs-ch-btn', {
                type: 'button', title: 'Mute',
                class: s.muted ? 'muted' : undefined,
                onclick: () => { s.muted = !s.muted; scheduleSaveCollection(); renderBottomDock(); },
              }, 'M'),
              h('button.obs-ch-btn', {
                type: 'button', title: 'Solo',
                class: s.solo ? 'solo' : undefined,
                onclick: () => { s.solo = !s.solo; scheduleSaveCollection(); renderBottomDock(); },
              }, 'S'),
              h('button.obs-ch-btn', {
                type: 'button', title: `Monitor: ${s.monitor || 'off'}`,
                class: s.monitor && s.monitor !== 'off' ? 'mon' : undefined,
                onclick: () => {
                  const order = ['off', 'monitor_and_output', 'monitor_only'];
                  s.monitor = order[(order.indexOf(s.monitor || 'off') + 1) % order.length];
                  scheduleSaveCollection(); renderBottomDock();
                },
              }, s.monitor === 'monitor_only' ? 'MON' : s.monitor === 'monitor_and_output' ? 'M+O' : 'OFF'),
              h('button.obs-ch-btn', {
                type: 'button', title: 'Open Audio DSP Filters (EQ / Compressor / Noise Gate)',
                onclick: () => {
                  st.selectedSourceId = s.id;
                  st.inspectorTab = 'filters';
                  renderInspector();
                  renderLeftDock();
                },
              }, 'FX'),
              !live && s.type === 'audio_input'
                ? h('button.obs-ch-btn.connect', { type: 'button', onclick: () => bindLiveCapture(s, 'audio_input') }, 'Connect')
                : null,
            ),
          ),
        );
      }

      fill(content, h('div.obs-mixer-grid', ...strips));
    }

    fill(bottomDock, head, content);
  }

  // ---------- Rendering: Live Telemetry Health Footer ----------

  const sparkCanvas = h('canvas.obs-sparkline', { width: 92, height: 18 });

  function renderFooter() {
    const prof = activeProfile();
    const b = st.liveStats;
    const liveHlsUrl = b?.active && b?.localHlsUrl ? `${location.origin}${b.localHlsUrl}` : null;

    fill(footerBar,
      h('div.obs-foot-group',
        h('span.obs-foot-metric', `FPS: `, h('strong', { 'data-obs-fps': '' }, String(compositor.measuredFps || compositor.fps))),
        sparkCanvas,
        h('span.obs-foot-metric', `Encoder: `, h('strong', b?.encoder || prof?.output?.encoder || 'auto')),
        h('span.obs-foot-metric', `Bitrate: `, h('strong', b?.bitrateKbps ? `${b.bitrateKbps} kbps` : `${prof?.output?.videoBitrateKbps || 6000} kbps`)),
        h('span.obs-foot-metric', `Dropped: `, h('strong', String(b?.droppedFrames ?? 0))),
        output.recording ? h('span.obs-foot-metric', `Rec Size: `, h('strong', bytes(output.recordBytes))) : null,
      ),
      h('div.obs-foot-group',
        liveHlsUrl
          ? h('button.st3-pill.active', {
              type: 'button',
              onclick: async () => {
                await navigator.clipboard?.writeText(liveHlsUrl).catch(() => {});
                toast(`Copied Local Live HLS URL: ${liveHlsUrl}`);
              },
            }, 'Copy Live HLS URL')
          : null,
        h('button.st3-pill', { type: 'button', onclick: () => go('/studio/video') }, 'Open Video Studio'),
        h('span.muted.small', 'Space: Transition · 1–5: Scenes · Arrows: Nudge'),
      ),
    );
  }

  // ---------- Modals (Add Source Picker, Rubicon Library Picker, Settings Drawer, Video Preview) ----------

  async function openLibraryPicker(kind, sourceId) {
    st.libraryPicker = { kind, sourceId, loading: true, items: [] };
    renderModal();
    try {
      const libs = await api('/api/libraries');
      const matching = libs.filter((l) => kind === 'photo' ? l.type === 'photos' : (l.type === 'movies' || l.type === 'shows'));
      const collected = [];
      for (const lib of matching.slice(0, 4)) {
        if (kind === 'photo') {
          const page = await api(`/api/libraries/${lib.id}/photos?limit=24`);
          for (const ph of page.photos || []) {
            collected.push({ id: ph.id, name: ph.name, thumb: ph.thumb, url: ph.full });
          }
        } else {
          const browse = await api(`/api/libraries/${lib.id}`);
          for (const it of (browse.items || []).slice(0, 24)) {
            collected.push({ id: it.id, name: it.title || it.name, thumb: `/api/items/${it.id}/image`, url: `/api/items/${it.id}/direct` });
          }
        }
      }
      if (st.libraryPicker) {
        st.libraryPicker.loading = false;
        st.libraryPicker.items = collected;
        renderModal();
      }
    } catch (err) {
      if (st.libraryPicker) {
        st.libraryPicker.loading = false;
        st.libraryPicker.error = err.message;
        renderModal();
      }
    }
  }

  function renderModal() {
    if (st.addSourceOpen) {
      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.addSourceOpen = false; renderModal(); } } },
          h('div.obs-modal-card',
            h('div.st3-render-head',
              h('h2', 'Add Broadcast Source'),
              h('button.st3-mini-btn', { type: 'button', onclick: () => { st.addSourceOpen = false; renderModal(); } }, icon('close')),
            ),
            h('div.obs-source-picker-grid', ...SOURCE_CATALOG.map((item) =>
              h('button.obs-source-tile', {
                type: 'button',
                onclick: () => addSourceToEditableScene(item.type),
              },
                h('div.obs-source-tile-head',
                  icon(item.icon === 'video' ? 'tv' : item.icon === 'mic' ? 'audio' : item.icon),
                  h('strong', item.label),
                ),
                h('span.muted.small', item.desc),
              ),
            )),
          ),
        ),
      );
      return;
    }

    if (st.libraryPicker) {
      const lp = st.libraryPicker;
      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.libraryPicker = null; renderModal(); } } },
          h('div.obs-modal-card',
            h('div.st3-render-head',
              h('h2', lp.kind === 'photo' ? 'Pick Photo from Rubicon Library' : 'Pick Video from Rubicon Library'),
              h('button.st3-mini-btn', { type: 'button', onclick: () => { st.libraryPicker = null; renderModal(); } }, icon('close')),
            ),
            lp.loading
              ? h('p.muted', 'Loading unlocked Rubicon libraries…')
              : lp.error
                ? h('p.error-text', lp.error)
                : lp.items.length
                  ? h('div.obs-lib-grid', ...lp.items.map((it) =>
                      h('button.obs-lib-tile', {
                        type: 'button',
                        onclick: () => {
                          const scn = editableScene();
                          const src = scn?.sources.find((s) => s.id === lp.sourceId);
                          if (src) {
                            if (src.type === 'slideshow') src.settings.urls = [...(src.settings.urls || []), it.url];
                            else src.settings.url = it.url;
                            scheduleSaveCollection();
                          }
                          st.libraryPicker = null;
                          renderModal();
                          renderInspector();
                          toast(`Selected "${it.name}"`);
                        },
                      },
                        h('img', { src: it.thumb, alt: it.name }),
                        h('span', it.name),
                      ),
                    ))
                  : h('p.muted', 'No unlocked items found in your Rubicon libraries. You can upload local files anytime.'),
          ),
        ),
      );
      return;
    }

    if (st.previewRecording) {
      const rec = st.previewRecording;
      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.previewRecording = null; renderModal(); } } },
          h('div.obs-modal-card.wide',
            h('div.st3-render-head',
              h('h2', rec.name),
              h('div.st3-group',
                h('a.btn.obs-btn-xs', { href: `${rec.url}?download=1`, download: rec.filename }, 'Download'),
                h('button.st3-mini-btn', { type: 'button', onclick: () => { st.previewRecording = null; renderModal(); } }, icon('close')),
              ),
            ),
            rec.format === 'gif'
              ? h('img.obs-preview-media', { src: rec.url, alt: rec.name })
              : h('video.obs-preview-media', { src: rec.url, controls: true, autoplay: true }),
          ),
        ),
      );
      return;
    }

    if (st.settingsOpen) {
      renderSettingsModal();
      return;
    }

    fill(modalHost);
  }

  function renderSettingsModal() {
    const prof = activeProfile();
    if (!prof) return;
    const tabs = [
      ['video', 'Video & Canvas'],
      ['output', 'Output & Replay'],
      ['stream', 'Stream Targets'],
      ['collections', 'Collections & OBS JSON'],
    ];
    const body = h('div.obs-settings-body');

    const saveProfile = async (patch) => {
      try {
        const res = await api(`/api/studio/obs/profiles/${encodeURIComponent(prof.id)}`, { method: 'PUT', body: patch });
        st.profiles = st.profiles.map((p) => p.id === prof.id ? res.profile : p);
        syncProfileToCompositor();
        renderAll();
        renderSettingsModal();
        toast('Profile saved');
      } catch (err) {
        toast(err.message || 'Could not save profile', 'error');
      }
    };

    if (st.settingsTab === 'video') {
      const presets = [
        ['1920x1080', 1920, 1080],
        ['1280x720', 1280, 720],
        ['2560x1440', 2560, 1440],
        ['3840x2160', 3840, 2160],
        ['1080x1920 (Vertical)', 1080, 1920],
      ];
      let bw = prof.video.baseWidth;
      let bh = prof.video.baseHeight;
      let fps = prof.video.fps;
      fill(body,
        h('div.st3-section-label', 'Canvas & Output Resolution'),
        h('div.stp-presets', ...presets.map(([label, w, ht]) =>
          h('button.st3-pill', {
            type: 'button', class: (bw === w && bh === ht) ? 'active' : undefined,
            onclick: () => saveProfile({ video: { baseWidth: w, baseHeight: ht, outputWidth: w, outputHeight: ht, fps } }),
          }, label),
        )),
        h('div.st3-grid2',
          h('label.st3-field', 'Frame Rate (FPS)',
            h('select.st3-select.full', { onchange: (e) => saveProfile({ video: { ...prof.video, fps: Number(e.target.value) } }) },
              ...[24, 30, 48, 60].map((f) => h('option', { value: f, selected: fps === f }, `${f} fps`)),
            ),
          ),
          h('label.st3-field', 'Audio Bitrate',
            h('select.st3-select.full', { onchange: (e) => saveProfile({ audio: { ...prof.audio, bitrateKbps: Number(e.target.value) } }) },
              ...[128, 160, 192, 256, 320].map((b) => h('option', { value: b, selected: prof.audio.bitrateKbps === b }, `${b} kbps`)),
            ),
          ),
        ),
      );
    } else if (st.settingsTab === 'output') {
      fill(body,
        h('div.st3-section-label', 'Encoder & Bitrate'),
        h('div.st3-grid2',
          h('label.st3-field', 'Hardware / Software Encoder',
            h('select.st3-select.full', { onchange: (e) => saveProfile({ output: { ...prof.output, encoder: e.target.value } }) },
              ...['auto', 'nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox', 'none'].map((enc) =>
                h('option', { value: enc, selected: prof.output.encoder === enc }, enc === 'none' ? 'x264 (CPU Software)' : enc.toUpperCase()),
              ),
            ),
          ),
          h('label.st3-field', 'Video Bitrate (kbps)',
            h('input.st3-num', { type: 'number', min: 1000, max: 35000, step: 500, value: prof.output.videoBitrateKbps, onchange: (e) => saveProfile({ output: { ...prof.output, videoBitrateKbps: Number(e.target.value) || 6000 } }) }),
          ),
        ),
        st.status?.local ? h('div.st3-group',
          h('button.btn.obs-btn-xs', {
            type: 'button',
            onclick: async () => {
              toast('Probing local GPU encoders…');
              try {
                st.encoders = await api('/api/studio/obs/encoders');
                renderSettingsModal();
              } catch (err) { toast(err.message, 'error'); }
            },
          }, 'Detect GPU Encoders'),
          st.encoders ? h('span.st3-badge.ok', `Detected: ${st.encoders.available.join(', ')} (Best: ${st.encoders.recommended})`) : null,
        ) : null,
        h('div.st3-section',
          h('span.st3-section-label', 'Recording & Instant Replay'),
          h('div.st3-grid2',
            h('label.st3-field', 'Replay Buffer Length (sec)',
              h('input.st3-num', { type: 'number', min: 5, max: 300, value: prof.output.replayBufferSec, onchange: (e) => saveProfile({ output: { ...prof.output, replayBufferSec: Number(e.target.value) || 30 } }) }),
            ),
            h('label.st3-field', 'Record Container',
              h('select.st3-select.full', { onchange: (e) => saveProfile({ output: { ...prof.output, recordFormat: e.target.value } }) },
                ...['mp4', 'mkv', 'webm'].map((f) => h('option', { value: f, selected: prof.output.recordFormat === f }, f.toUpperCase())),
              ),
            ),
          ),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: Boolean(prof.output.autoRemuxToMp4), onchange: (e) => saveProfile({ output: { ...prof.output, autoRemuxToMp4: e.target.checked } }) }),
            'Automatically remux browser WebM recordings to MP4 via FFmpeg',
          ),
        ),
      );
    } else if (st.settingsTab === 'stream') {
      let newService = 'twitch';
      let newName = 'Twitch Main';
      let newUrl = STREAM_SERVICES[0].defaultUrl;
      let newKey = '';
      const urlInput = h('input.st3-text', { value: newUrl, oninput: (e) => { newUrl = e.target.value; } });
      const nameInput = h('input.st3-text', { value: newName, oninput: (e) => { newName = e.target.value; } });
      const keyInput = h('input.st3-text', { type: 'password', placeholder: 'Stream key (stored locally, masked in API)', oninput: (e) => { newKey = e.target.value; } });

      fill(body,
        h('label.st3-check',
          h('input', {
            type: 'checkbox', checked: prof.output.localHlsEnabled !== false,
            onchange: (e) => saveProfile({ output: { ...prof.output, localHlsEnabled: e.target.checked } }),
          }),
          'Enable Local Rubicon Live HLS (watch live broadcast from any paired phone/TV on your network)',
        ),
        h('div.st3-section',
          h('span.st3-section-label', 'Multi-Stream RTMP / RTMPS / SRT Destinations'),
          ...(prof.streamDestinations || []).map((d) =>
            h('div.stc-peer-row',
              h('div.stc-peer-info',
                h('strong', `${d.name} (${d.service.toUpperCase()})`),
                h('span.muted.small', `${d.url} ${d.hasKey ? `· Key ${d.keyHint}` : '· No key'}`),
              ),
              h('div.st3-group',
                h('button.st3-pill', {
                  type: 'button', class: d.enabled ? 'active' : undefined,
                  onclick: () => saveProfile({
                    streamDestinations: prof.streamDestinations.map((x) => x.id === d.id ? { ...x, enabled: !x.enabled } : x),
                  }),
                }, d.enabled ? 'Enabled' : 'Disabled'),
                h('button.st3-mini-btn.danger', {
                  type: 'button',
                  onclick: () => saveProfile({
                    streamDestinations: prof.streamDestinations.filter((x) => x.id !== d.id),
                  }),
                }, icon('close')),
              ),
            ),
          ),
          st.status?.local ? h('div.st3-mod-card',
            h('div.st3-grid2',
              h('label.st3-field', 'Service',
                h('select.st3-select.full', {
                  onchange: (e) => {
                    newService = e.target.value;
                    const match = STREAM_SERVICES.find((x) => x.id === newService);
                    if (match) {
                      newUrl = match.defaultUrl;
                      newName = match.name;
                      urlInput.value = newUrl;
                      nameInput.value = newName;
                    }
                  },
                }, ...STREAM_SERVICES.map((sv) => h('option', { value: sv.id }, sv.name))),
              ),
              h('label.st3-field', 'Label', nameInput),
            ),
            h('label.st3-field', 'Ingest Server URL', urlInput),
            h('label.st3-field', 'Stream Key', keyInput),
            h('button.btn.primary.obs-btn-sm', {
              type: 'button',
              onclick: () => saveProfile({
                streamDestinations: [
                  ...(prof.streamDestinations || []),
                  { name: newName, service: newService, url: newUrl, key: newKey, enabled: true },
                ],
              }),
            }, '+ Add Stream Destination'),
          ) : h('p.muted.small', 'Open Broadcast Studio on the host computer to add or edit stream keys.'),
        ),
      );
    } else {
      let newColName = '';
      let newColTpl = 'default';
      fill(body,
        h('div.st3-section-label', 'Create New Scene Collection'),
        h('div.st3-grid2',
          h('input.st3-text', { placeholder: 'Collection name…', oninput: (e) => { newColName = e.target.value; } }),
          h('select.st3-select.full', { onchange: (e) => { newColTpl = e.target.value; } },
            h('option', { value: 'default' }, 'Broadcast Suite (5 Scenes)'),
            h('option', { value: 'podcast' }, 'Dual-Cam Podcast'),
            h('option', { value: 'gaming' }, 'Gaming / Screen + PiP'),
            h('option', { value: 'minimal' }, 'Minimal Single Scene'),
          ),
        ),
        h('button.btn.primary.obs-btn-sm', {
          type: 'button',
          onclick: async () => {
            const res = await api('/api/studio/obs/collections', { method: 'POST', body: { name: newColName || 'New Broadcast', template: newColTpl } });
            await api('/api/studio/obs/state', { method: 'PUT', body: { activeCollectionId: res.collection.id } });
            st.collection = res.collection;
            await refreshLists();
            st.settingsOpen = false;
            renderAll();
            toast(`Created collection "${res.collection.name}"`);
          },
        }, '+ Create Collection'),
        h('div.st3-section',
          h('span.st3-section-label', 'OBS Studio Compatibility (Import / Export JSON)'),
          h('p.muted.small', 'Import an existing OBS Studio scene collection (.json) or export your Rubicon scenes for OBS Studio.'),
          h('div.st3-group',
            h('button.btn.obs-btn-sm', { type: 'button', onclick: () => obsImportInput.click() }, 'Import OBS Studio JSON'),
            st.collection
              ? h('a.btn.obs-btn-sm', { href: `/api/studio/obs/collections/${encodeURIComponent(st.collection.id)}/export-obs`, download: `${st.collection.name}.json` }, 'Export OBS Studio JSON')
              : null,
          ),
        ),
      );
    }

    fill(modalHost,
      h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.settingsOpen = false; renderModal(); } } },
        h('div.obs-modal-card.wide',
          h('div.st3-render-head',
            h('h2', `Broadcast Settings · ${prof.name}`),
            h('button.st3-mini-btn', { type: 'button', onclick: () => { st.settingsOpen = false; renderModal(); } }, icon('close')),
          ),
          h('div.st3-cam-pills', ...tabs.map(([id, label]) =>
            h('button.st3-pill', {
              type: 'button', class: st.settingsTab === id ? 'active' : undefined,
              onclick: () => { st.settingsTab = id; renderSettingsModal(); },
            }, label),
          )),
          body,
        ),
      ),
    );
  }

  function renderAll() {
    renderHeader();
    renderLeftDock();
    renderCenterStage();
    renderInspector();
    renderBottomDock();
    renderFooter();
    renderModal();
  }

  // ---------- Real-Time Meters, Timers & Sparkline Loop ----------

  function tickMeters() {
    const levels = audio.sampleLevels();
    for (const [id, els] of meterEls) {
      const lv = levels[id] || { db: -60, peakDb: -60, clipped: false };
      const pct = clamp(((lv.db + 60) / 60) * 100, 0, 100);
      const peakPct = clamp(((lv.peakDb + 60) / 60) * 100, 0, 100);
      els.fillEl.style.width = `${pct.toFixed(1)}%`;
      els.peakEl.style.left = `${peakPct.toFixed(1)}%`;
      els.dbEl.textContent = lv.db <= -59.5 ? '-∞ dB' : `${lv.db.toFixed(1)} dB`;
      els.dbEl.classList.toggle('clip', lv.clipped);
    }
    const fpsEl = footerBar.querySelector('[data-obs-fps]');
    if (fpsEl) fpsEl.textContent = String(compositor.measuredFps || compositor.fps);

    // Draw frame-time sparkline
    const sCtx = sparkCanvas.getContext('2d');
    if (sCtx && compositor.frameTimes.length > 2) {
      const w = sparkCanvas.width;
      const ht = sparkCanvas.height;
      sCtx.clearRect(0, 0, w, ht);
      sCtx.strokeStyle = '#8fd6a8';
      sCtx.lineWidth = 1.5;
      sCtx.beginPath();
      const times = compositor.frameTimes;
      for (let i = 0; i < times.length; i++) {
        const x = (i / Math.max(1, times.length - 1)) * w;
        const y = ht - clamp((times[i] / 50) * ht, 2, ht - 2);
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.stroke();
    }
  }

  // ---------- Keyboard Shortcuts ----------

  const onKeyDown = (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      void doUndoRedo(e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (e.code === 'Space' && st.workspaceMode === 'studio') {
      e.preventDefault();
      executeStudioTransition();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[1-9]$/.test(e.key) && st.collection) {
      const target = st.collection.scenes.find((s) => s.hotkey === e.key) || st.collection.scenes[Number(e.key) - 1];
      if (target) {
        e.preventDefault();
        switchScene(target.id);
      }
      return;
    }
    const src = selectedSource();
    if (src && !src.locked && src.type !== 'audio_input') {
      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') { e.preventDefault(); src.transform.x -= step; scheduleSaveCollection(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); src.transform.x += step; scheduleSaveCollection(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); src.transform.y -= step; scheduleSaveCollection(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); src.transform.y += step; scheduleSaveCollection(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        const scn = editableScene();
        if (scn) {
          e.preventDefault();
          compositor.releaseStream(src.id);
          scn.sources = scn.sources.filter((x) => x.id !== src.id);
          st.selectedSourceId = null;
          scheduleSaveCollection();
          renderAll();
        }
      }
    }
  };

  // ---------- SSE Live Remote Sync ----------

  function connectSse() {
    if (sse) return;
    try {
      sse = new EventSource('/api/studio/obs/events');
      sse.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'broadcast' && msg.payload?.stats) {
            st.liveStats = msg.payload.stats;
            renderHeader();
            renderFooter();
          } else if (msg.type === 'command' && msg.payload?.command) {
            const cmd = msg.payload.command;
            if (cmd.action === 'switch_scene' && cmd.sceneId) switchScene(cmd.sceneId, { forceProgram: true });
            else if (cmd.action === 'transition') executeStudioTransition(cmd.transitionType || null);
            else if (cmd.action === 'save_replay') void handleReplayAction();
            else if (cmd.action === 'toggle_record') void toggleRecord();
            else if (cmd.action === 'trigger_lower_third' && cmd.lowerThirdId) {
              const lt = (st.status?.state?.lowerThirds || []).find((x) => x.id === cmd.lowerThirdId);
              if (lt) compositor.showLowerThird(lt);
            } else if (cmd.action === 'clear_lower_third') {
              compositor.showLowerThird(null);
            }
          }
        } catch {}
      };
    } catch {}
  }

  return {
    el: root,
    title: 'Broadcast Studio (OBS Suite)',
    async onShown() {
      await refreshLists();
      await refreshDevices();
      renderAll();
      compositor.start();
      connectSse();
      window.addEventListener('keydown', onKeyDown);
      meterTimer = setInterval(tickMeters, 55);
      statsTimer = setInterval(async () => {
        if (output.recording || output.live) renderHeader();
        if (output.live) {
          try {
            const s = await api('/api/studio/obs/status', { background: true });
            st.liveStats = s.broadcast;
            renderFooter();
          } catch {}
        }
      }, 1000);
    },
    cleanup() {
      clearTimeout(saveTimer);
      clearInterval(meterTimer);
      clearInterval(statsTimer);
      window.removeEventListener('keydown', onKeyDown);
      if (sse) { sse.close(); sse = null; }
      output.dispose();
      compositor.dispose();
      audio.dispose();
    },
  };
}
