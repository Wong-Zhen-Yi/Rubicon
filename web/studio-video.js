// Rubicon Video Studio — Native NLE rebuilt completely inside Rubicon (OpenCutStudio feature parity, zero bundler).
// Features: Multi-project workspaces + .ocut save/open, 7 aspect ratios, multi-track drag/trim/snap/waveform timeline,
// real-time layered canvas preview, live Web Audio dBFS meter, 5-tab clip inspector (Basic/Color/Audio/Text/Transitions),
// LUFS audio loudness analysis & leveling, non-destructive audio editor, SRT/VTT caption import, and FFmpeg GPU/CPU export.
import { api, bytes, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';

const ASPECT_RATIOS = [
  ['16:9', '16:9 Widescreen'],
  ['9:16', '9:16 Portrait'],
  ['1:1', '1:1 Square'],
  ['21:9', '21:9 Cinematic'],
  ['4:5', '4:5 Social'],
  ['2:3', '2:3 Vertical'],
  ['4:3', '4:3 Classic'],
];

const COLOR_PRESETS = [
  { id: 'original', label: 'Original', brightness: 0, contrast: 1, saturation: 1 },
  { id: 'bw', label: 'B&W', brightness: 0, contrast: 1.15, saturation: 0 },
  { id: 'vivid', label: 'Vivid', brightness: 0.04, contrast: 1.16, saturation: 1.45 },
  { id: 'soft', label: 'Soft', brightness: 0.06, contrast: 0.9, saturation: 0.85 },
  { id: 'dramatic', label: 'Dramatic', brightness: -0.05, contrast: 1.35, saturation: 0.78 },
];

const TRANSITION_EFFECTS = [
  'crossfade', 'cross-blur', 'fade-black', 'fade-white',
  'push-left', 'push-right', 'push-up', 'push-down',
  'wipe-left', 'wipe-right', 'wipe-up', 'wipe-down',
  'zoom-in', 'zoom-out', 'spin', 'glitch', 'blinds', 'burn', 'pixelate', 'bloom',
];

const EXPORT_PRESETS = [
  ['mp4', 'MP4 Compatibility (H.264 / AAC)'],
  ['hevc', 'MP4 Smaller Files (HEVC / AAC)'],
  ['webm', 'WebM (VP9 / Opus)'],
  ['mov', 'MOV Editing Master (ProRes 422 / PCM)'],
  ['wav', 'WAV Audio Only (PCM)'],
];

function fmtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const hPart = Math.floor(s / 3600);
  const mPart = Math.floor((s % 3600) / 60);
  const sPart = Math.floor(s % 60);
  const cs = Math.floor((s % 1) * 100);
  const pad = (n) => String(n).padStart(2, '0');
  return hPart > 0
    ? `${pad(hPart)}:${pad(mPart)}:${pad(sPart)}.${pad(cs)}`
    : `${pad(mPart)}:${pad(sPart)}.${pad(cs)}`;
}

function parseSrtVtt(text) {
  const cues = [];
  const blocks = String(text || '').replace(/\r/g, '').split(/\n{2,}/);
  const toSec = (ts) => {
    const m = /(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/.exec(ts.trim());
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]) + (Number(m[4]) / 1000);
  };
  for (const blk of blocks) {
    const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean);
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx < 0) continue;
    const [a, b] = lines[tsIdx].split('-->');
    const start = toSec(a);
    const end = toSec(b);
    const body = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (start !== null && end !== null && end > start && body) {
      cues.push({ start, duration: Number((end - start).toFixed(3)), text: body });
    }
  }
  return cues;
}

export async function videoStudioView(ctx) {
  const itemIdParam = Number(ctx?.query?.get('itemId') || 0);

  const st = {
    status: null,
    projects: [],
    project: null,
    canUndo: false,
    canRedo: false,
    jobs: [],
    playhead: 0,
    playing: false,
    monitorMuted: false,
    pxPerSec: 64,
    snap: true,
    inspectorTab: 'basic', // 'basic' | 'color' | 'audio' | 'text' | 'transitions'
    modal: null, // null | 'export' | 'lufs' | 'audioEdit'
    lufsData: null,
    lufsTarget: -14,
    lufsBusy: false,
    audioEditMedia: null,
    audioEditBusy: false,
    exportForm: { preset: 'mp4', resolution: 'project', fps: '60', quality: 'high', useGpu: true, useRange: false },
    peakDb: -60,
    clipped: false,
    importedItemId: null,
  };

  // Playback & Preview Engine
  const previewCanvas = h('canvas.vs-preview-canvas');
  const previewCtx = previewCanvas.getContext('2d');
  const mediaEls = new Map(); // mediaId -> HTMLVideoElement | HTMLAudioElement | HTMLImageElement
  let audioCtx = null;
  let masterGain = null;
  let analyser = null;
  let timeData = new Float32Array(512);
  let rafId = 0;
  let lastTick = 0;
  let sse = null;

  function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
      masterGain = audioCtx.createGain();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      masterGain.connect(analyser);
      analyser.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function mediaUrl(file) {
    return `/api/studio/video/projects/${encodeURIComponent(st.project.id)}/media/${encodeURIComponent(file)}`;
  }

  function thumbUrl(file) {
    return `/api/studio/video/projects/${encodeURIComponent(st.project.id)}/thumbs/${encodeURIComponent(file)}`;
  }

  function getMediaElement(media) {
    const key = `${st.project.id}:${media.id}`;
    if (mediaEls.has(key)) return mediaEls.get(key);
    if (media.kind === 'image') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = mediaUrl(media.file);
      mediaEls.set(key, img);
      return img;
    }
    const el = document.createElement(media.kind === 'audio' ? 'audio' : 'video');
    el.crossOrigin = 'anonymous';
    el.src = mediaUrl(media.file);
    el.preload = 'auto';
    el.playsInline = true;
    mediaEls.set(key, el);
    return el;
  }

  function attachAudioNode(el) {
    const ac = ensureAudio();
    if (!ac || el.__vsNode) return;
    try {
      const node = ac.createMediaElementSource(el);
      const gain = ac.createGain();
      node.connect(gain);
      gain.connect(masterGain);
      el.__vsNode = node;
      el.__vsGain = gain;
    } catch {}
  }

  function totalDuration() {
    if (!st.project) return 0;
    let max = 0;
    for (const c of st.project.clips) max = Math.max(max, c.start + c.duration);
    return max;
  }

  function selectedClip() {
    if (!st.project?.selectedId) return null;
    return st.project.clips.find((c) => c.id === st.project.selectedId) || null;
  }

  function targetClip() {
    const sel = selectedClip();
    if (sel) return sel;
    if (!st.project) return null;
    for (const track of st.project.tracks) {
      const hit = st.project.clips.find((c) => c.trackId === track.id && st.playhead >= c.start && st.playhead < c.start + c.duration);
      if (hit) return hit;
    }
    return null;
  }

  // ---------- DOM Layout ----------

  const uploadInput = h('input', {
    type: 'file',
    accept: 'video/*,audio/*,image/*',
    multiple: true,
    hidden: true,
    onchange: async (e) => {
      const files = [...(e.target.files || [])];
      e.target.value = '';
      for (const f of files) await uploadMediaFile(f);
    },
  });

  const ocutInput = h('input', {
    type: 'file',
    accept: '.ocut,.json,application/json',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      try {
        const json = JSON.parse(await f.text());
        const res = await api('/api/studio/video/projects/import-ocut', { method: 'POST', body: json });
        await refreshProjects();
        await loadProject(res.project.id);
        toast(`Opened "${res.project.name}"`);
      } catch (err) {
        toast(err.message || 'Could not import .ocut file', 'error');
      }
    },
  });

  const captionInput = h('input', {
    type: 'file',
    accept: '.srt,.vtt,text/plain',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f || !st.project) return;
      const cues = parseSrtVtt(await f.text());
      if (!cues.length) return toast('No valid SRT/VTT caption cues found', 'error');
      await runOp({ type: 'importCaptions', cues });
      toast(`Imported ${cues.length} caption cues`);
    },
  });

  const topBar = h('div.st3-toolbar');
  const previewArea = h('div.vs-preview-area');
  const transportBar = h('div.vs-transport');
  const timelineArea = h('div.vs-timeline-wrap');
  const centerStage = h('div.vs-center', previewArea, transportBar, timelineArea);
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioVideo',
    className: 'stv-body',
    left: { title: 'Media & Titles', iconName: 'film', className: 'stv-left' },
    center: centerStage,
    right: { title: 'Inspector', iconName: 'gear', className: 'stv-right' },
  });
  const leftPanel = cols.left.body;
  const rightPanel = cols.right.body;
  const modalHost = h('div.obs-modal-host');
  const timecodeEl = h('span.vs-timecode', '00:00.00');
  const meterFillEl = h('div.vs-meter-fill');
  const meterPeakEl = h('span.vs-meter-db', '-60 dB');
  const clipBadgeEl = h('span.vs-clip-badge', { hidden: true }, 'CLIP');

  const root = h('section.studio-page.stv-root.vs-root', uploadInput, ocutInput, captionInput, topBar, cols.el, modalHost);

  // ---------- API Actions ----------

  async function refreshProjects() {
    const [status, list] = await Promise.all([
      api('/api/studio/video/status'),
      api('/api/studio/video/projects'),
    ]);
    st.status = status;
    st.projects = list.projects || [];
    if (!st.projects.length) {
      const created = await api('/api/studio/video/projects', { method: 'POST', body: { name: 'My Video Project' } });
      st.projects = [{ id: created.project.id, name: created.project.name }];
    }
  }

  async function loadProject(id) {
    pause();
    for (const el of mediaEls.values()) {
      if ('pause' in el) el.pause();
    }
    mediaEls.clear();
    const res = await api(`/api/studio/video/projects/${encodeURIComponent(id)}`);
    st.project = res.project;
    st.canUndo = Boolean(res.canUndo);
    st.canRedo = Boolean(res.canRedo);
    st.jobs = res.jobs || [];
    st.playhead = 0;
    st.lufsData = null;
    syncCanvasSize();
    renderAll();
    renderPreviewFrame();
  }

  async function runOp(op) {
    if (!st.project) return;
    try {
      const res = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/ops`, {
        method: 'POST',
        body: { op },
      });
      st.project = res.project;
      st.canUndo = Boolean(res.canUndo);
      st.canRedo = Boolean(res.canRedo);
      syncCanvasSize();
      renderAll();
      renderPreviewFrame();
    } catch (err) {
      toast(err.message || 'Edit failed', 'error');
    }
  }

  async function doUndo() {
    if (!st.project || !st.canUndo) return;
    const res = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/undo`, { method: 'POST' });
    st.project = res.project;
    st.canUndo = Boolean(res.canUndo);
    st.canRedo = Boolean(res.canRedo);
    syncCanvasSize();
    renderAll();
    renderPreviewFrame();
  }

  async function doRedo() {
    if (!st.project || !st.canRedo) return;
    const res = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/redo`, { method: 'POST' });
    st.project = res.project;
    st.canUndo = Boolean(res.canUndo);
    st.canRedo = Boolean(res.canRedo);
    syncCanvasSize();
    renderAll();
    renderPreviewFrame();
  }

  async function uploadMediaFile(file) {
    if (!st.project) return;
    toast(`Importing "${file.name}"…`);
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(
        `/api/studio/video/projects/${encodeURIComponent(st.project.id)}/media/upload?name=${encodeURIComponent(file.name)}`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-Requested-With': 'rubicon', 'Content-Type': file.type || 'application/octet-stream' },
          body: buf,
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Import failed.');
      st.project = data.project;
      renderAll();
      toast(`Imported "${data.media.name}" (${fmtTime(data.media.duration)})`);
    } catch (err) {
      toast(err.message || 'Could not import media', 'error');
    }
  }

  async function importLibraryItem(itemId) {
    if (!st.project) return;
    st.importedItemId = itemId;
    toast('Importing video from Rubicon library…');
    try {
      const res = await api('/api/studio/video/import-item', {
        method: 'POST',
        body: { itemId, projectId: st.project.id },
      });
      st.project = res.project;
      renderAll();
      toast(`Imported "${res.media.name}" into Video Studio`);
    } catch (err) {
      toast(err.message || 'Could not import library item', 'error');
    }
  }

  // ---------- Preview & Playback Engine ----------

  function syncCanvasSize() {
    if (!st.project) return;
    const w = st.project.settings?.width || 1920;
    const h = st.project.settings?.height || 1080;
    if (previewCanvas.width !== w || previewCanvas.height !== h) {
      previewCanvas.width = w;
      previewCanvas.height = h;
    }
  }

  function syncMediaElements(t, isPlaying) {
    if (!st.project) return;
    const soloTracks = st.project.tracks.filter((tr) => tr.solo);
    const activeMediaKeys = new Set();

    for (const clip of st.project.clips) {
      if (clip.kind !== 'video' && clip.kind !== 'audio') continue;
      const track = st.project.tracks.find((tr) => tr.id === clip.trackId);
      if (!track || track.muted) continue;
      if (soloTracks.length && !track.solo && clip.kind === 'audio') continue;
      const media = st.project.media.find((m) => m.id === clip.mediaId);
      if (!media) continue;
      const inside = t >= clip.start && t < clip.start + clip.duration;
      if (!inside) continue;

      const el = getMediaElement(media);
      const key = `${st.project.id}:${media.id}`;
      activeMediaKeys.add(key);

      const srcTime = clip.freezeFrame ? clip.in : clip.in + (t - clip.start) * (clip.speed || 1);
      if (Math.abs((el.currentTime || 0) - srcTime) > (isPlaying ? 0.25 : 0.04)) {
        try { el.currentTime = Math.max(0, srcTime); } catch {}
      }
      el.playbackRate = clip.speed || 1;
      const audible = media.hasAudio && !clip.muted && !st.monitorMuted && !clip.freezeFrame;
      let vol = audible ? Math.max(0, Math.min(2, clip.volume ?? 1)) : 0;
      const localT = t - clip.start;
      if (clip.fadeIn > 0 && localT < clip.fadeIn) vol *= localT / clip.fadeIn;
      if (clip.fadeOut > 0 && clip.duration - localT < clip.fadeOut) vol *= (clip.duration - localT) / clip.fadeOut;

      if (isPlaying) {
        attachAudioNode(el);
        if (el.__vsGain && audioCtx) {
          el.__vsGain.gain.setTargetAtTime(vol, audioCtx.currentTime, 0.015);
          el.muted = false;
        } else {
          el.muted = !audible;
          el.volume = Math.min(1, vol);
        }
        if (el.paused && !clip.freezeFrame) el.play().catch(() => {});
      } else {
        if (!el.paused) el.pause();
      }
    }

    for (const [key, el] of mediaEls) {
      if (!activeMediaKeys.has(key) && 'pause' in el && !el.paused) el.pause();
    }
  }

  function renderPreviewFrame() {
    if (!st.project) return;
    const w = previewCanvas.width;
    const h = previewCanvas.height;
    const t = st.playhead;
    previewCtx.save();
    previewCtx.fillStyle = '#000000';
    previewCtx.fillRect(0, 0, w, h);

    // Draw tracks bottom-to-top
    const tracks = [...st.project.tracks].reverse();
    for (const track of tracks) {
      if (track.muted || track.kind === 'audio') continue;
      const clips = st.project.clips
        .filter((c) => c.trackId === track.id && t >= c.start && t < c.start + c.duration)
        .sort((a, b) => a.start - b.start);

      for (const clip of clips) {
        const localT = t - clip.start;
        let alpha = clip.opacity ?? 1;
        if ((clip.transition === 'fade' || clip.transition === 'dissolve') && clip.transitionDuration > 0 && localT < clip.transitionDuration) {
          alpha *= localT / clip.transitionDuration;
        }
        if (clip.transitionOut === 'fade' && clip.transitionOutDuration > 0 && clip.duration - localT < clip.transitionOutDuration) {
          alpha *= (clip.duration - localT) / clip.transitionOutDuration;
        }

        previewCtx.save();
        previewCtx.globalAlpha = Math.max(0, Math.min(1, alpha));
        if (clip.blendMode && clip.blendMode !== 'normal') previewCtx.globalCompositeOperation = clip.blendMode;

        if (clip.kind === 'text') {
          const tx = (clip.x / 100) * w;
          const ty = (clip.y / 100) * h;
          const style = clip.textStyle || {};
          const size = Math.round((clip.fontSize || 64) * (h / 1080));
          const weight = style.weight || 700;
          const italic = style.italic ? 'italic ' : '';
          previewCtx.font = `${italic}${weight} ${size}px ${clip.font || 'system-ui'}, sans-serif`;
          previewCtx.textAlign = style.align || 'center';
          previewCtx.textBaseline = 'middle';
          let drawText = clip.text || '';
          if (clip.textAnimation?.entrance === 'typewriter' && localT < (clip.textAnimation.duration || 0.6)) {
            const frac = localT / Math.max(0.05, clip.textAnimation.duration || 0.6);
            drawText = drawText.slice(0, Math.max(1, Math.round(drawText.length * frac)));
          }
          if (style.background) {
            const m = previewCtx.measureText(drawText);
            const pad = 16;
            previewCtx.fillStyle = style.background;
            previewCtx.fillRect(tx - m.width / 2 - pad, ty - size * 0.65, m.width + pad * 2, size * 1.3);
          }
          if (style.shadow !== false) {
            previewCtx.shadowColor = 'rgba(0,0,0,0.75)';
            previewCtx.shadowBlur = 8;
            previewCtx.shadowOffsetY = 3;
          }
          if (style.outline > 0) {
            previewCtx.strokeStyle = style.outlineColor || '#000000';
            previewCtx.lineWidth = style.outline * 2;
            previewCtx.strokeText(drawText, tx, ty);
          }
          previewCtx.fillStyle = clip.color || '#ffffff';
          previewCtx.fillText(drawText, tx, ty);
          previewCtx.restore();
          continue;
        }

        const media = clip.mediaId ? st.project.media.find((m) => m.id === clip.mediaId) : null;
        if (!media) { previewCtx.restore(); continue; }
        const el = getMediaElement(media);
        const ready = media.kind === 'image' ? (el.complete && el.naturalWidth > 0) : el.readyState >= 2;
        if (!ready) { previewCtx.restore(); continue; }

        const nw = media.kind === 'image' ? el.naturalWidth : el.videoWidth || w;
        const nh = media.kind === 'image' ? el.naturalHeight : el.videoHeight || h;
        const cl = (clip.cropLeft || 0) / 100;
        const cr = (clip.cropRight || 0) / 100;
        const ct = (clip.cropTop || 0) / 100;
        const cb = (clip.cropBottom || 0) / 100;
        const sx = nw * cl;
        const sy = nh * ct;
        const sw = Math.max(2, nw * (1 - cl - cr));
        const sh = Math.max(2, nh * (1 - ct - cb));

        const fit = Math.min(w / sw, h / sh) * ((clip.scale || 100) / 100);
        const dw = sw * fit;
        const dh = sh * fit;
        const dx = (clip.x / 100) * w;
        const dy = (clip.y / 100) * h;

        const filters = [];
        const br = 1 + (clip.brightness || 0) + (clip.exposure || 0) * 0.4;
        if (Math.abs(br - 1) > 0.01) filters.push(`brightness(${br.toFixed(2)})`);
        if (Math.abs((clip.contrast ?? 1) - 1) > 0.01) filters.push(`contrast(${clip.contrast.toFixed(2)})`);
        if (Math.abs((clip.saturation ?? 1) - 1) > 0.01) filters.push(`saturate(${clip.saturation.toFixed(2)})`);
        if ((clip.blur || 0) > 0.1) filters.push(`blur(${clip.blur.toFixed(1)}px)`);
        if (filters.length) previewCtx.filter = filters.join(' ');

        previewCtx.translate(dx, dy);
        if (clip.rotation) previewCtx.rotate((clip.rotation * Math.PI) / 180);
        previewCtx.drawImage(el, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
        previewCtx.restore();
      }
    }
    previewCtx.restore();
    timecodeEl.textContent = `${fmtTime(st.playhead)} / ${fmtTime(totalDuration())}`;
    updatePlayheadCursor();
  }

  function updateAudioMeter() {
    if (!analyser || !st.playing) {
      meterFillEl.style.width = '0%';
      return;
    }
    analyser.getFloatTimeDomainData(timeData);
    let peak = 0;
    for (let i = 0; i < timeData.length; i++) {
      const a = Math.abs(timeData[i]);
      if (a > peak) peak = a;
    }
    const db = peak <= 0.0001 ? -60 : Math.max(-60, Math.min(6, 20 * Math.log10(peak)));
    if (db > st.peakDb) st.peakDb = db;
    if (db >= -0.3) st.clipped = true;
    const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
    meterFillEl.style.width = `${pct.toFixed(1)}%`;
    meterPeakEl.textContent = `${st.peakDb.toFixed(1)} dB`;
    clipBadgeEl.hidden = !st.clipped;
  }

  function play() {
    if (st.playing) return;
    ensureAudio();
    const dur = totalDuration();
    if (dur <= 0) return;
    if (st.playhead >= dur - 0.05) st.playhead = 0;
    st.playing = true;
    lastTick = performance.now();
    renderTransport();
    const loop = (now) => {
      if (!st.playing) return;
      const dt = Math.min(0.1, (now - lastTick) / 1000);
      lastTick = now;
      st.playhead += dt;
      const maxD = totalDuration();
      if (st.playhead >= maxD) {
        st.playhead = maxD;
        pause();
        renderPreviewFrame();
        return;
      }
      syncMediaElements(st.playhead, true);
      renderPreviewFrame();
      updateAudioMeter();
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
  }

  function pause() {
    st.playing = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    for (const el of mediaEls.values()) {
      if ('pause' in el && !el.paused) el.pause();
    }
    renderTransport();
  }

  function seekTo(sec) {
    st.playhead = Math.max(0, Math.min(Math.max(10, totalDuration() + 5), sec));
    syncMediaElements(st.playhead, st.playing);
    renderPreviewFrame();
  }

  function updatePlayheadCursor() {
    const cur = timelineArea.querySelector('.vs-playhead');
    if (cur) cur.style.left = `${148 + st.playhead * st.pxPerSec}px`;
  }

  // ---------- Renderers ----------

  function renderTopBar() {
    const p = st.project;
    fill(topBar,
      h('div.st3-group',
        h('h1.st3-title', icon('scissors'), 'Video Studio'), cols.focusButton,
        p
          ? h('select.st3-select', {
              'aria-label': 'Project',
              onchange: (e) => void loadProject(e.target.value),
            }, ...st.projects.map((pr) => h('option', { value: pr.id, selected: pr.id === p.id }, pr.name)))
          : null,
        h('button.btn.small', {
          type: 'button',
          onclick: async () => {
            const name = prompt('New project name:', `Project ${st.projects.length + 1}`);
            if (!name?.trim()) return;
            const res = await api('/api/studio/video/projects', { method: 'POST', body: { name: name.trim() } });
            await refreshProjects();
            await loadProject(res.project.id);
          },
        }, '+ New'),
        p
          ? h('select.st3-select', {
              'aria-label': 'Aspect ratio',
              onchange: (e) => void runOp({ type: 'setAspectRatio', ratio: e.target.value }),
            }, ...ASPECT_RATIOS.map(([k, lbl]) => h('option', { value: k, selected: p.settings?.aspectRatio === k }, lbl)))
          : null,
      ),
      h('div.st3-group',
        h('button.btn.small', { type: 'button', disabled: !st.canUndo, onclick: doUndo }, 'Undo'),
        h('button.btn.small', { type: 'button', disabled: !st.canRedo, onclick: doRedo }, 'Redo'),
        p
          ? h('a.btn.small', { href: `/api/studio/video/projects/${encodeURIComponent(p.id)}/ocut`, download: `${p.name}.ocut` }, 'Save .ocut')
          : null,
        h('button.btn.small', { type: 'button', onclick: () => ocutInput.click() }, 'Open .ocut'),
        h('button.btn.small', {
          type: 'button',
          onclick: () => { st.modal = 'lufs'; renderModal(); },
        }, 'Audio Levels'),
        h('button.btn.small.primary', {
          type: 'button',
          onclick: () => { st.modal = 'export'; renderModal(); },
        }, 'Export Video'),
      ),
    );
  }

  function renderLeft() {
    const p = st.project;
    if (!p) return;
    fill(leftPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Import Media'),
        h('div.st3-grid2',
          h('button.btn.small.primary', { type: 'button', onclick: () => uploadInput.click() }, '+ Import Files'),
          h('button.btn.small', { type: 'button', onclick: () => captionInput.click() }, 'Import SRT/VTT'),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', `Media Library (${p.media.length})`),
        p.media.length
          ? h('div.vs-media-list',
              ...p.media.map((m) => h('div.vs-media-card', {
                ondblclick: () => void runOp({ type: 'addClip', mediaId: m.id, start: st.playhead }),
              },
                m.thumbnail
                  ? h('img.vs-media-thumb', { src: thumbUrl(m.thumbnail), alt: m.name })
                  : h('div.vs-media-thumb.placeholder', icon(m.kind === 'audio' ? 'mic' : 'film')),
                h('div.vs-media-meta',
                  h('strong.vs-media-name', m.name),
                  h('span.muted.small', `${m.kind} · ${fmtTime(m.duration)}`),
                ),
                h('div.vs-media-actions',
                  h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Add to timeline at playhead',
                    onclick: () => void runOp({ type: 'addClip', mediaId: m.id, start: st.playhead }),
                  }, '+'),
                  m.hasAudio
                    ? h('button.st3-mini-btn', {
                        type: 'button',
                        title: 'Edit Audio (Trim / Gain / Noise Reduction)',
                        onclick: () => { st.audioEditMedia = m; st.modal = 'audioEdit'; renderModal(); },
                      }, '✎')
                    : null,
                  h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Remove from project',
                    onclick: () => void runOp({ type: 'removeMedia', mediaId: m.id }),
                  }, '×'),
                ),
              )),
            )
          : h('button.vs-drop-hint', {
              type: 'button', onclick: () => uploadInput.click(),
              ondragover: (e) => e.preventDefault(),
              ondrop: (e) => {
                e.preventDefault();
                for (const f of e.dataTransfer?.files || []) void uploadMediaFile(f);
              },
            }, icon('plus'), 'Drop or choose video, images or audio'),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Add Title'),
        h('div.stp-presets',
          ...[
            ['Headline Title', 'HEADLINE'],
            ['Lower Third', 'Speaker Name'],
            ['Subtitle', 'Subtitle caption'],
            ['End Card', 'Thanks for watching'],
          ].map(([label, text]) =>
            h('button.st3-pill', {
              type: 'button',
              onclick: () => void runOp({ type: 'addText', start: st.playhead, text, duration: 4 }),
            }, `+ ${label}`),
          ),
        ),
      ),
    );
  }

  function renderPreviewArea() {
    fill(previewArea,
      h('div.vs-preview-frame', previewCanvas),
    );
  }

  function renderTransport() {
    const fps = Number(st.project?.settings?.fps || 30);
    fill(transportBar,
      h('div.st3-group',
        h('button.btn.small', { type: 'button', 'aria-label': 'Jump to start', onclick: () => seekTo(0) }, '⏮'),
        h('button.btn.small', { type: 'button', 'aria-label': 'Previous frame', onclick: () => seekTo(st.playhead - 1 / fps) }, '◀'),
        h('button.btn.small.primary', { type: 'button', onclick: () => (st.playing ? pause() : play()) }, st.playing ? 'Pause' : 'Play'),
        h('button.btn.small', { type: 'button', 'aria-label': 'Next frame', onclick: () => seekTo(st.playhead + 1 / fps) }, '▶'),
        timecodeEl,
      ),
      h('div.vs-meter-box',
        h('span.muted.small', 'dBFS'),
        h('div.vs-meter-track', meterFillEl),
        meterPeakEl,
        clipBadgeEl,
        h('button.st3-mini-btn', {
          type: 'button',
          title: 'Reset peak meter',
          onclick: () => { st.peakDb = -60; st.clipped = false; meterPeakEl.textContent = '-60 dB'; clipBadgeEl.hidden = true; },
        }, '↺'),
        h('button.btn.small', {
          type: 'button',
          onclick: () => { st.monitorMuted = !st.monitorMuted; renderTransport(); },
        }, st.monitorMuted ? 'Muted' : 'Audio On'),
      ),
    );
  }

  function renderTimeline() {
    const p = st.project;
    if (!p) return;
    const dur = Math.max(20, totalDuration() + 8);
    const trackW = Math.ceil(dur * st.pxPerSec);
    const clip = targetClip();

    const tlBar = h('div.vs-tl-toolbar',
      h('div.st3-group',
        h('button.btn.small', {
          type: 'button',
          disabled: !clip,
          title: 'Split clip at playhead (S)',
          onclick: () => clip && void runOp({ type: 'splitClip', clipId: clip.id, time: st.playhead }),
        }, 'Split'),
        h('button.btn.small', {
          type: 'button',
          disabled: !clip,
          onclick: () => clip && void runOp({ type: 'duplicateClip', clipId: clip.id }),
        }, 'Duplicate'),
        h('button.btn.small', {
          type: 'button',
          disabled: !clip,
          onclick: () => clip && void runOp({ type: 'rippleDelete', clipId: clip.id }),
        }, 'Ripple Del'),
        h('button.btn.small.danger', {
          type: 'button',
          disabled: !clip,
          onclick: () => clip && void runOp({ type: 'deleteClip', clipId: clip.id }),
        }, 'Delete'),
        h('button.btn.small', {
          type: 'button',
          disabled: !clip || clip.kind !== 'video',
          onclick: () => clip && void runOp({ type: 'detachAudio', clipId: clip.id }),
        }, 'Detach Audio'),
        h('button.btn.small', {
          type: 'button',
          disabled: !clip || clip.kind !== 'video',
          onclick: () => clip && void runOp({ type: 'insertFreezeFrame', clipId: clip.id, time: st.playhead, duration: 2 }),
        }, 'Freeze'),
      ),
      h('div.st3-group',
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'setRange', inPoint: st.playhead }) }, 'In'),
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'setRange', outPoint: st.playhead }) }, 'Out'),
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'addMarker', time: st.playhead, label: `M@${fmtTime(st.playhead)}` }) }, '+ Marker'),
        h('button.btn.small' + (st.snap ? '.primary' : ''), {
          type: 'button',
          onclick: () => { st.snap = !st.snap; renderTimeline(); },
        }, st.snap ? 'Snap: On' : 'Snap: Off'),
        h('input.stp-range', {
          type: 'range',
          min: '20',
          max: '180',
          value: String(st.pxPerSec),
          style: { width: '90px' },
          oninput: (e) => { st.pxPerSec = Number(e.target.value); renderTimeline(); },
        }),
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'addTrack', kind: 'video' }) }, '+ V'),
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'addTrack', kind: 'audio' }) }, '+ A'),
        h('button.btn.small', { type: 'button', onclick: () => void runOp({ type: 'addTrack', kind: 'title' }) }, '+ T'),
      ),
    );

    // Ruler
    const rulerTicks = [];
    const tickEvery = st.pxPerSec < 36 ? 5 : st.pxPerSec < 75 ? 2 : 1;
    for (let s = 0; s <= dur; s += tickEvery) {
      rulerTicks.push(h('span.vs-tick', { style: { left: `${s * st.pxPerSec}px` } }, fmtTime(s).slice(0, 5)));
    }
    const ruler = h('div.vs-ruler-row',
      h('div.vs-track-head.ruler', 'Timeline'),
      h('div.vs-ruler-track', {
        style: { width: `${trackW}px` },
        onpointerdown: (e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const move = (ev) => seekTo((ev.clientX - rect.left) / st.pxPerSec);
          move(e);
          const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', up);
        },
      },
        ...rulerTicks,
        ...(p.markers || []).map((mk) =>
          h('span.vs-marker', {
            title: `${mk.label} (click to jump, right-click to remove)`,
            style: { left: `${mk.time * st.pxPerSec}px`, background: mk.color || '#f2b544' },
            onclick: (e) => { e.stopPropagation(); seekTo(mk.time); },
            oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); void runOp({ type: 'deleteMarker', markerId: mk.id }); },
          }),
        ),
        p.inPoint !== null && p.outPoint !== null
          ? h('div.vs-range-bar', {
              style: { left: `${p.inPoint * st.pxPerSec}px`, width: `${Math.max(4, (p.outPoint - p.inPoint) * st.pxPerSec)}px` },
            })
          : null,
      ),
    );

    // Snap helper
    const snapTime = (raw, ignoreClipId) => {
      if (!st.snap) return Math.max(0, raw);
      const pts = [0, st.playhead];
      for (const c of p.clips) {
        if (c.id === ignoreClipId) continue;
        pts.push(c.start, c.start + c.duration);
      }
      const thresh = 10 / st.pxPerSec;
      for (const pt of pts) {
        if (Math.abs(raw - pt) <= thresh) return pt;
      }
      return Math.max(0, raw);
    };

    const trackRows = p.tracks.map((track) => {
      const clips = p.clips.filter((c) => c.trackId === track.id).sort((a, b) => a.start - b.start);

      // Compute gaps between consecutive clips so user can close gaps in 1 click
      const gapButtons = [];
      let prevEnd = 0;
      for (const c of clips) {
        if (c.start - prevEnd > 0.25 && !track.locked) {
          const gStart = prevEnd;
          const gDur = c.start - prevEnd;
          gapButtons.push(h('button.vs-gap-btn', {
            type: 'button',
            title: `Close ${gDur.toFixed(1)}s gap`,
            style: { left: `${gStart * st.pxPerSec}px`, width: `${Math.max(18, gDur * st.pxPerSec)}px` },
            onclick: () => void runOp({ type: 'deleteGap', trackId: track.id, start: gStart, duration: gDur }),
          }, '⤺'));
        }
        prevEnd = Math.max(prevEnd, c.start + c.duration);
      }

      const clipEls = clips.map((c) => {
        const media = c.mediaId ? p.media.find((m) => m.id === c.mediaId) : null;
        const selected = c.id === p.selectedId;
        const el = h('div.vs-clip.' + c.kind + (selected ? '.selected' : ''), {
          style: { left: `${c.start * st.pxPerSec}px`, width: `${Math.max(18, c.duration * st.pxPerSec)}px` },
          onpointerdown: (e) => {
            if (e.target.classList.contains('vs-trim')) return;
            e.stopPropagation();
            if (p.selectedId !== c.id) {
              p.selectedId = c.id;
              renderRight();
              timelineArea.querySelectorAll('.vs-clip.selected').forEach((n) => n.classList.remove('selected'));
              el.classList.add('selected');
            }
            if (track.locked) return;
            const startX = e.clientX;
            const origStart = c.start;
            let nextStart = origStart;
            const move = (ev) => {
              nextStart = snapTime(origStart + (ev.clientX - startX) / st.pxPerSec, c.id);
              el.style.left = `${nextStart * st.pxPerSec}px`;
            };
            const up = () => {
              window.removeEventListener('pointermove', move);
              window.removeEventListener('pointerup', up);
              if (Math.abs(nextStart - origStart) > 0.01) {
                void runOp({ type: 'updateClip', clipId: c.id, patch: { start: nextStart } });
              }
            };
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
          },
        },
          h('div.vs-trim.left', {
            onpointerdown: (e) => {
              e.stopPropagation();
              if (track.locked) return;
              const startX = e.clientX;
              const oStart = c.start;
              const oDur = c.duration;
              const oIn = c.in;
              let delta = 0;
              const move = (ev) => {
                delta = Math.max(-oStart, Math.min(oDur - 0.1, (ev.clientX - startX) / st.pxPerSec));
                el.style.left = `${(oStart + delta) * st.pxPerSec}px`;
                el.style.width = `${Math.max(18, (oDur - delta) * st.pxPerSec)}px`;
              };
              const up = () => {
                window.removeEventListener('pointermove', move);
                window.removeEventListener('pointerup', up);
                if (Math.abs(delta) > 0.02) {
                  void runOp({
                    type: 'updateClip',
                    clipId: c.id,
                    patch: {
                      start: Math.max(0, oStart + delta),
                      duration: Math.max(0.1, oDur - delta),
                      in: c.kind === 'image' || c.kind === 'text' ? oIn : Math.max(0, oIn + delta * (c.speed || 1)),
                    },
                  });
                }
              };
              window.addEventListener('pointermove', move);
              window.addEventListener('pointerup', up);
            },
          }),
          h('div.vs-clip-label',
            h('span', c.name),
            c.speed !== 1 ? h('span.vs-speed-tag', `${c.speed}×`) : null,
          ),
          media?.waveform?.length
            ? h('div.vs-wave',
                ...media.waveform.slice(0, 60).map((pk) =>
                  h('span.vs-wave-bar', { style: { height: `${Math.max(10, Math.round(pk * 100))}%` } }),
                ),
              )
            : null,
          h('div.vs-trim.right', {
            onpointerdown: (e) => {
              e.stopPropagation();
              if (track.locked) return;
              const startX = e.clientX;
              const oDur = c.duration;
              let nextDur = oDur;
              const move = (ev) => {
                nextDur = Math.max(0.1, oDur + (ev.clientX - startX) / st.pxPerSec);
                el.style.width = `${Math.max(18, nextDur * st.pxPerSec)}px`;
              };
              const up = () => {
                window.removeEventListener('pointermove', move);
                window.removeEventListener('pointerup', up);
                if (Math.abs(nextDur - oDur) > 0.02) {
                  void runOp({ type: 'updateClip', clipId: c.id, patch: { duration: nextDur } });
                }
              };
              window.addEventListener('pointermove', move);
              window.addEventListener('pointerup', up);
            },
          }),
        );
        return el;
      });

      return h('div.vs-track-row' + (track.locked ? '.locked' : ''),
        h('div.vs-track-head',
          h('span.vs-track-name', track.name),
          h('div.vs-track-btns',
            h('button.st3-mini-btn' + (track.muted ? '.danger' : ''), {
              type: 'button',
              title: 'Mute track',
              onclick: () => void runOp({ type: 'updateTrack', trackId: track.id, patch: { muted: !track.muted } }),
            }, 'M'),
            h('button.st3-mini-btn' + (track.solo ? '.active' : ''), {
              type: 'button',
              title: 'Solo track',
              onclick: () => void runOp({ type: 'updateTrack', trackId: track.id, patch: { solo: !track.solo } }),
            }, 'S'),
            h('button.st3-mini-btn' + (track.locked ? '.active' : ''), {
              type: 'button',
              title: 'Lock track',
              onclick: () => void runOp({ type: 'updateTrack', trackId: track.id, patch: { locked: !track.locked } }),
            }, track.locked ? '🔒' : '🔓'),
            p.tracks.length > 1
              ? h('button.st3-mini-btn', {
                  type: 'button',
                  title: 'Delete track',
                  onclick: () => void runOp({ type: 'deleteTrack', trackId: track.id }),
                }, '×')
              : null,
          ),
        ),
        h('div.vs-track-lane', { style: { width: `${trackW}px` } }, ...gapButtons, ...clipEls),
      );
    });

    const playheadLine = h('div.vs-playhead', { style: { left: `${148 + st.playhead * st.pxPerSec}px` } });

    fill(timelineArea,
      tlBar,
      h('div.vs-tracks-scroll',
        h('div.vs-tracks-inner', ruler, ...trackRows, playheadLine),
      ),
    );
  }

  function numSlider(label, val, min, max, step, onCommit) {
    const out = h('span.stp-val', String(Number(val).toFixed(step < 1 ? 2 : 0)));
    const inp = h('input.stp-range', {
      type: 'range',
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(val),
      oninput: () => { out.textContent = Number(inp.value).toFixed(step < 1 ? 2 : 0); },
      onchange: () => onCommit(Number(inp.value)),
    });
    return h('label.stp-slider', h('div.stp-slider-head', h('span', label), out), inp);
  }

  function renderRight() {
    const c = selectedClip();
    if (!c) {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Inspector'),
          h('p.muted.small', 'Click any clip on the timeline to adjust position, scale, speed, color, audio, text, and transitions.'),
        ),
      );
      return;
    }

    const patch = (p) => void runOp({ type: 'updateClip', clipId: c.id, patch: p });
    const tabs = [
      ['basic', 'Basic'],
      ['color', 'Color'],
      ['audio', 'Audio'],
      ...(c.kind === 'text' ? [['text', 'Text']] : []),
      ['transitions', 'Fade'],
    ];

    const tabBar = h('div.stp-presets', { style: { marginBottom: '10px' } },
      ...tabs.map(([id, lbl]) =>
        h('button.st3-pill' + (st.inspectorTab === id ? '.active' : ''), {
          type: 'button',
          onclick: () => { st.inspectorTab = id; renderRight(); },
        }, lbl),
      ),
    );

    let bodyEl;
    if (st.inspectorTab === 'color') {
      bodyEl = h('div.st3-section',
        h('div.st3-section-label', 'Color Presets'),
        h('div.stp-presets',
          ...COLOR_PRESETS.map((pr) =>
            h('button.st3-pill', {
              type: 'button',
              onclick: () => patch({ brightness: pr.brightness, contrast: pr.contrast, saturation: pr.saturation }),
            }, pr.label),
          ),
        ),
        numSlider('Brightness', c.brightness, -1, 1, 0.05, (v) => patch({ brightness: v })),
        numSlider('Contrast', c.contrast, 0, 3, 0.05, (v) => patch({ contrast: v })),
        numSlider('Saturation', c.saturation, 0, 3, 0.05, (v) => patch({ saturation: v })),
        numSlider('Blur', c.blur || 0, 0, 20, 0.5, (v) => patch({ blur: v })),
        h('label.st3-check',
          h('input', {
            type: 'checkbox',
            checked: Boolean(c.chromaKey?.enabled),
            onchange: (e) => patch({ chromaKey: { color: c.chromaKey?.color || '#00b140', similarity: c.chromaKey?.similarity ?? 0.2, blend: c.chromaKey?.blend ?? 0.08, enabled: e.target.checked } }),
          }),
          'Chroma Key (Green Screen)',
        ),
      );
    } else if (st.inspectorTab === 'audio') {
      bodyEl = h('div.st3-section',
        numSlider('Volume (%)', Math.round((c.volume ?? 1) * 100), 0, 200, 2, (v) => patch({ volume: v / 100 })),
        h('label.st3-check', h('input', { type: 'checkbox', checked: Boolean(c.muted), onchange: (e) => patch({ muted: e.target.checked }) }), 'Mute clip'),
        numSlider('Fade In (s)', c.fadeIn || 0, 0, 5, 0.1, (v) => patch({ fadeIn: v })),
        numSlider('Fade Out (s)', c.fadeOut || 0, 0, 5, 0.1, (v) => patch({ fadeOut: v })),
        numSlider('Stereo Pan', c.pan || 0, -1, 1, 0.05, (v) => patch({ pan: v })),
        h('label.st3-check', h('input', { type: 'checkbox', checked: Boolean(c.noiseReduction), onchange: (e) => patch({ noiseReduction: e.target.checked }) }), 'Noise Reduction'),
      );
    } else if (st.inspectorTab === 'text' && c.kind === 'text') {
      bodyEl = h('div.st3-section',
        h('label.st3-field', h('span', 'Title Text'), h('textarea.st3-text', {
          rows: 3,
          value: c.text,
          onchange: (e) => patch({ text: e.target.value }),
        })),
        numSlider('Font Size', c.fontSize || 64, 14, 180, 2, (v) => patch({ fontSize: v })),
        h('label.st3-field', h('span', 'Color'), h('input', {
          type: 'color',
          value: c.color || '#ffffff',
          onchange: (e) => patch({ color: e.target.value }),
        })),
        h('label.st3-field', h('span', 'Entrance'), h('select.st3-select', {
          onchange: (e) => patch({ textAnimation: { ...(c.textAnimation || { exit: 'fade', continuous: 'none', duration: 0.5 }), entrance: e.target.value } }),
        }, ...['none', 'fade', 'slide-up', 'slide-left', 'zoom', 'typewriter'].map((a) => h('option', { value: a, selected: (c.textAnimation?.entrance || 'fade') === a }, a)))),
      );
    } else if (st.inspectorTab === 'transitions') {
      bodyEl = h('div.st3-section',
        h('label.st3-field', h('span', 'Transition In'), h('select.st3-select', {
          onchange: (e) => patch({ transition: e.target.value }),
        }, ...['cut', 'fade', 'dissolve'].map((t) => h('option', { value: t, selected: c.transition === t }, t)))),
        h('label.st3-field', h('span', 'Effect Style'), h('select.st3-select', {
          onchange: (e) => patch({ transitionEffect: e.target.value }),
        }, ...TRANSITION_EFFECTS.map((ef) => h('option', { value: ef, selected: (c.transitionEffect || 'crossfade') === ef }, ef)))),
        numSlider('In Duration (s)', c.transitionDuration ?? 0.5, 0, 3, 0.1, (v) => patch({ transitionDuration: v })),
        h('label.st3-field', h('span', 'Transition Out'), h('select.st3-select', {
          onchange: (e) => patch({ transitionOut: e.target.value }),
        }, ...['cut', 'fade'].map((t) => h('option', { value: t, selected: (c.transitionOut || 'cut') === t }, t)))),
        numSlider('Out Duration (s)', c.transitionOutDuration ?? 0.5, 0, 3, 0.1, (v) => patch({ transitionOutDuration: v })),
      );
    } else {
      bodyEl = h('div.st3-section',
        numSlider('Playback Speed (×)', c.speed || 1, 0.25, 4, 0.05, (v) => void runOp({ type: 'setClipSpeed', clipId: c.id, speed: v })),
        numSlider('Position X (%)', c.x ?? 50, 0, 100, 1, (v) => patch({ x: v })),
        numSlider('Position Y (%)', c.y ?? 50, 0, 100, 1, (v) => patch({ y: v })),
        numSlider('Scale (%)', c.scale ?? 100, 10, 300, 2, (v) => patch({ scale: v })),
        numSlider('Rotation (°)', c.rotation ?? 0, -180, 180, 1, (v) => patch({ rotation: v })),
        numSlider('Opacity (%)', Math.round((c.opacity ?? 1) * 100), 0, 100, 2, (v) => patch({ opacity: v / 100 })),
        numSlider('Crop Left (%)', c.cropLeft || 0, 0, 45, 1, (v) => patch({ cropLeft: v })),
        numSlider('Crop Right (%)', c.cropRight || 0, 0, 45, 1, (v) => patch({ cropRight: v })),
        numSlider('Crop Top (%)', c.cropTop || 0, 0, 45, 1, (v) => patch({ cropTop: v })),
        numSlider('Crop Bottom (%)', c.cropBottom || 0, 0, 45, 1, (v) => patch({ cropBottom: v })),
        c.kind === 'video'
          ? h('label.st3-check', h('input', { type: 'checkbox', checked: Boolean(c.reversed), onchange: (e) => patch({ reversed: e.target.checked }) }), 'Reverse playback')
          : null,
      );
    }

    fill(rightPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', c.name),
        tabBar,
      ),
      bodyEl,
    );
  }

  function renderModal() {
    if (!st.modal || !st.project) {
      fill(modalHost);
      return;
    }

    if (st.modal === 'export') {
      const f = st.exportForm;
      const runExport = async () => {
        try {
          const res = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/export`, {
            method: 'POST',
            body: {
              preset: f.preset,
              resolution: f.resolution,
              fps: f.fps,
              quality: f.quality,
              useGpu: f.useGpu,
              ...(f.useRange && st.project.inPoint !== null && st.project.outPoint !== null
                ? { startTime: st.project.inPoint, endTime: st.project.outPoint }
                : {}),
            },
          });
          st.jobs = [res.job, ...st.jobs];
          renderModal();
          toast('Export started');
        } catch (err) {
          toast(err.message || 'Export failed', 'error');
        }
      };

      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.modal = null; renderModal(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', 'Export Video'),
              h('button.btn.small', { type: 'button', onclick: () => { st.modal = null; renderModal(); } }, 'Close'),
            ),
            h('div', { style: { display: 'grid', gap: '10px' } },
              h('label.st3-field', h('span', 'Format Preset'), h('select.st3-select', {
                onchange: (e) => { f.preset = e.target.value; },
              }, ...EXPORT_PRESETS.map(([k, l]) => h('option', { value: k, selected: f.preset === k }, l)))),
              h('div.st3-grid2',
                h('label.st3-field', h('span', 'Resolution'), h('select.st3-select', {
                  onchange: (e) => { f.resolution = e.target.value; },
                }, ...[['project', 'Project Size'], ['2160', '4K (2160p)'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']].map(([k, l]) => h('option', { value: k, selected: f.resolution === k }, l)))),
                h('label.st3-field', h('span', 'Frame Rate'), h('select.st3-select', {
                  onchange: (e) => { f.fps = e.target.value; },
                }, ...['60', '30', '25', '24'].map((fps) => h('option', { value: fps, selected: f.fps === fps }, `${fps} fps`)))),
              ),
              h('div.st3-grid2',
                h('label.st3-field', h('span', 'Quality'), h('select.st3-select', {
                  onchange: (e) => { f.quality = e.target.value; },
                }, ...[['high', 'High'], ['balanced', 'Balanced'], ['small', 'Smaller File']].map(([k, l]) => h('option', { value: k, selected: f.quality === k }, l)))),
                h('label.st3-check', { style: { alignSelf: 'end' } },
                  h('input', { type: 'checkbox', checked: f.useGpu, onchange: (e) => { f.useGpu = e.target.checked; } }),
                  'Prefer NVIDIA NVENC GPU',
                ),
              ),
              st.project.inPoint !== null && st.project.outPoint !== null
                ? h('label.st3-check',
                    h('input', { type: 'checkbox', checked: f.useRange, onchange: (e) => { f.useRange = e.target.checked; } }),
                    `Export In/Out range only (${fmtTime(st.project.inPoint)} – ${fmtTime(st.project.outPoint)})`,
                  )
                : null,
              h('button.btn.primary', { type: 'button', onclick: runExport }, 'Start Export'),
              st.jobs.length
                ? h('div', { style: { display: 'grid', gap: '8px', marginTop: '8px', borderTop: '1px solid var(--line)', paddingTop: '10px' } },
                    h('div.st3-section-label', 'Export Jobs'),
                    ...st.jobs.slice(0, 6).map((j) => h('div.obs-rec-card',
                      h('div.obs-rec-head',
                        h('strong', j.filename),
                        h('span.muted.small', j.status === 'running' ? `${j.progress}%` : j.status),
                      ),
                      j.status === 'running' ? h('progress', { max: 100, value: j.progress, style: { width: '100%' } }) : null,
                      j.error ? h('p.error-text.small', j.error) : null,
                      h('div.st3-row-actions',
                        j.status === 'running'
                          ? h('button.btn.small.danger', {
                              type: 'button',
                              onclick: async () => {
                                await api(`/api/studio/video/jobs/${encodeURIComponent(j.id)}/cancel`, { method: 'POST' });
                                const r = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/jobs`);
                                st.jobs = r.jobs || [];
                                renderModal();
                              },
                            }, 'Cancel')
                          : null,
                        j.status === 'done' && j.downloadUrl
                          ? h('a.btn.small.primary', { href: j.downloadUrl, download: j.filename }, `Download (${bytes(j.bytes || 0)})`)
                          : null,
                      ),
                    )),
                  )
                : null,
            ),
          ),
        ),
      );
      return;
    }

    if (st.modal === 'lufs') {
      const analyze = async () => {
        st.lufsBusy = true;
        renderModal();
        try {
          st.lufsData = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/audio/analyze`, { method: 'POST' });
        } catch (err) {
          toast(err.message || 'Audio analysis failed', 'error');
        } finally {
          st.lufsBusy = false;
          renderModal();
        }
      };

      const matchTarget = async (entry) => {
        if (entry.lufs === null) return;
        const deltaDb = st.lufsTarget - entry.lufs;
        const peakHeadroom = entry.truePeakDb !== null ? (-1 - entry.truePeakDb) : 12;
        const clampedDb = Math.min(deltaDb, peakHeadroom);
        const nextVol = Math.max(0.05, Math.min(2, entry.volume * Math.pow(10, clampedDb / 20)));
        await runOp({ type: 'updateClip', clipId: entry.clipId, patch: { volume: Number(nextVol.toFixed(3)) } });
        toast(`Matched "${entry.name}" toward ${st.lufsTarget} LUFS`);
        await analyze();
      };

      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.modal = null; renderModal(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', 'Audio Loudness (LUFS)'),
              h('button.btn.small', { type: 'button', onclick: () => { st.modal = null; renderModal(); } }, 'Close'),
            ),
            h('div.st3-row-actions', { style: { marginBottom: '12px' } },
              h('button.btn.primary', { type: 'button', disabled: st.lufsBusy, onclick: analyze }, st.lufsBusy ? 'Analyzing…' : 'Analyze Timeline'),
              h('label.st3-field', h('span', 'Target LUFS'), h('select.st3-select', {
                onchange: (e) => { st.lufsTarget = Number(e.target.value); },
              }, ...[-14, -16, -18, -23].map((v) => h('option', { value: String(v), selected: st.lufsTarget === v }, `${v} LUFS`)))),
            ),
            st.lufsData
              ? h('div', { style: { display: 'grid', gap: '8px' } },
                  h('p.muted.small', `Timeline average: ${st.lufsData.timelineLufs ?? '—'} LUFS`),
                  ...st.lufsData.clips.map((c) => h('div.obs-rec-card',
                    h('div.obs-rec-head',
                      h('strong', c.name),
                      h('span.muted.small', `${c.lufs ?? '—'} LUFS · Peak ${c.truePeakDb ?? '—'} dBTP`),
                    ),
                    h('button.btn.small', { type: 'button', disabled: c.lufs === null, onclick: () => void matchTarget(c) }, `Match ${st.lufsTarget} LUFS`),
                  )),
                )
              : h('p.muted.small', 'Click Analyze Timeline to measure loudness (LUFS) and true peaks (dBTP) for every audible clip.'),
          ),
        ),
      );
      return;
    }

    if (st.modal === 'audioEdit' && st.audioEditMedia) {
      const m = st.audioEditMedia;
      const startInp = h('input.st3-num', { type: 'number', step: '0.1', value: '0', min: '0', max: String(m.duration) });
      const endInp = h('input.st3-num', { type: 'number', step: '0.1', value: String(m.duration), min: '0.1', max: String(m.duration) });
      const gainInp = h('input.st3-num', { type: 'number', step: '0.5', value: '0', min: '-60', max: '24' });
      const speedInp = h('input.st3-num', { type: 'number', step: '0.05', value: '1', min: '0.25', max: '4' });
      const fadeInInp = h('input.st3-num', { type: 'number', step: '0.1', value: '0', min: '0', max: '10' });
      const fadeOutInp = h('input.st3-num', { type: 'number', step: '0.1', value: '0', min: '0', max: '10' });
      const nrChk = h('input', { type: 'checkbox' });
      const fmtSel = h('select.st3-select', ...['wav', 'mp3', 'flac'].map((f) => h('option', { value: f }, f.toUpperCase())));

      fill(modalHost,
        h('div.obs-modal-backdrop', { onclick: (e) => { if (e.target === e.currentTarget) { st.modal = null; renderModal(); } } },
          h('div.obs-modal',
            h('div.obs-modal-head',
              h('h2', `Audio Editor · ${m.name}`),
              h('button.btn.small', { type: 'button', onclick: () => { st.modal = null; renderModal(); } }, 'Close'),
            ),
            h('div', { style: { display: 'grid', gap: '10px' } },
              h('div.st3-grid2',
                h('label.st3-field', h('span', 'Start (s)'), startInp),
                h('label.st3-field', h('span', 'End (s)'), endInp),
                h('label.st3-field', h('span', 'Gain (dB)'), gainInp),
                h('label.st3-field', h('span', 'Speed (×)'), speedInp),
                h('label.st3-field', h('span', 'Fade In (s)'), fadeInInp),
                h('label.st3-field', h('span', 'Fade Out (s)'), fadeOutInp),
              ),
              h('div.st3-grid2',
                h('label.st3-field', h('span', 'Format'), fmtSel),
                h('label.st3-check', { style: { alignSelf: 'end' } }, nrChk, 'Noise Reduction'),
              ),
              h('button.btn.primary', {
                type: 'button',
                disabled: st.audioEditBusy,
                onclick: async () => {
                  st.audioEditBusy = true;
                  renderModal();
                  try {
                    const res = await api(`/api/studio/video/projects/${encodeURIComponent(st.project.id)}/audio/edit`, {
                      method: 'POST',
                      body: {
                        mediaId: m.id,
                        start: Number(startInp.value) || 0,
                        end: Number(endInp.value) || m.duration,
                        gainDb: Number(gainInp.value) || 0,
                        speed: Number(speedInp.value) || 1,
                        fadeIn: Number(fadeInInp.value) || 0,
                        fadeOut: Number(fadeOutInp.value) || 0,
                        noiseReduction: nrChk.checked,
                        format: fmtSel.value,
                      },
                    });
                    st.project = res.project;
                    st.modal = null;
                    renderAll();
                    toast(`Saved edited audio copy "${res.media.name}"`);
                  } catch (err) {
                    toast(err.message || 'Audio edit failed', 'error');
                  } finally {
                    st.audioEditBusy = false;
                    renderModal();
                  }
                },
              }, st.audioEditBusy ? 'Rendering Audio…' : 'Save Edited Copy to Library'),
            ),
          ),
        ),
      );
    }
  }

  function renderAll() {
    renderTopBar();
    renderLeft();
    renderPreviewArea();
    renderTransport();
    renderTimeline();
    renderRight();
    renderModal();
  }

  // Keyboard shortcuts matching OpenCutStudio
  const onKeyDown = (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const mod = e.ctrlKey || e.metaKey;
    const fps = Number(st.project?.settings?.fps || 30);
    if (e.code === 'Space') { e.preventDefault(); st.playing ? pause() : play(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(st.playhead - (e.shiftKey ? 10 : 1) / fps); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(st.playhead + (e.shiftKey ? 10 : 1) / fps); }
    else if (e.key === 'Home') { e.preventDefault(); seekTo(0); }
    else if (e.key === 'End') { e.preventDefault(); seekTo(totalDuration()); }
    else if (!mod && e.key.toLowerCase() === 's') { const c = targetClip(); if (c) void runOp({ type: 'splitClip', clipId: c.id, time: st.playhead }); }
    else if (!mod && e.key.toLowerCase() === 'n') { st.snap = !st.snap; renderTimeline(); }
    else if (!mod && e.key.toLowerCase() === 'i') { void runOp({ type: 'setRange', inPoint: st.playhead }); }
    else if (!mod && e.key.toLowerCase() === 'o') { void runOp({ type: 'setRange', outPoint: st.playhead }); }
    else if (!mod && e.key.toLowerCase() === 'm') { void runOp({ type: 'addMarker', time: st.playhead, label: `M@${fmtTime(st.playhead)}` }); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { const c = targetClip(); if (c) void runOp({ type: 'deleteClip', clipId: c.id }); }
    else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); const c = targetClip(); if (c) void runOp({ type: 'duplicateClip', clipId: c.id }); }
    else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? void doRedo() : void doUndo(); }
  };
  window.addEventListener('keydown', onKeyDown);

  await refreshProjects();
  await loadProject(st.projects[0].id);

  if (itemIdParam > 0 && st.importedItemId !== itemIdParam) {
    void importLibraryItem(itemIdParam);
  }

  try {
    sse = new EventSource('/api/studio/video/events');
    sse.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'export' && msg.job && st.project && msg.projectId === st.project.id) {
          const idx = st.jobs.findIndex((j) => j.id === msg.job.id);
          if (idx >= 0) st.jobs[idx] = msg.job;
          else st.jobs.unshift(msg.job);
          if (st.modal === 'export') renderModal();
        } else if (msg.type === 'updated' && st.project && msg.projectId === st.project.id && msg.revision !== st.project.revision) {
          void loadProject(st.project.id);
        }
      } catch {}
    };
  } catch {}

  return {
    el: root,
    title: 'Video Studio',
    cleanup() {
      pause();
      window.removeEventListener('keydown', onKeyDown);
      sse?.close();
      if (audioCtx) audioCtx.close().catch(() => {});
    },
  };
}
