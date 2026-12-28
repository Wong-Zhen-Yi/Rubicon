// Rubicon Broadcast Studio (OBS Suite) — Real-Time Browser Engine
// Zero-dependency ES module providing:
//   - ObsAudioMixer: Web Audio API DSP mixer (High-Pass, 3-Band EQ, Compressor, Noise Gate, Pan, Solo, Monitor, dBFS VU meters, Synth Soundboard)
//   - ObsCompositor: 60fps multi-layer canvas compositor (Chroma Key, Color Grading/LUTs, Transitions + T-Bar, Lower Thirds, Safe Zones, Magnetic Snap Guides, Direct Manipulation, Multiview, Pop-out Projector)
//   - ObsOutputController: MediaRecorder recording + Pause/Resume, Rolling Replay Buffer, and Live FFmpeg Broadcast chunk streaming

const LUT_CSS = {
  none: '',
  cinematic: 'contrast(1.14) saturate(0.88)',
  vivid: 'contrast(1.12) saturate(1.36)',
  bw: 'grayscale(1) contrast(1.15)',
  warm: 'sepia(0.22) saturate(1.1)',
  cool: 'hue-rotate(-14deg) saturate(1.06)',
  neon: 'contrast(1.24) saturate(1.55) brightness(1.04)',
};

function clamp(n, lo, hi) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '#00ff00').trim());
  if (!m) return [0, 255, 0];
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rad <= 0.5) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function linearToDb(amp) {
  if (amp <= 0.0001) return -60;
  return clamp(20 * Math.log10(amp), -60, 6);
}

// ============================================================================
// Pro Web Audio API Mixer + DSP Chain + Synthesized Soundboard
// ============================================================================

export class ObsAudioMixer {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.masterLimiter = null;
    this.masterAnalyser = null;
    this.streamDest = null;
    this.monitorGain = null;
    this.masterVolume = 1;
    this.masterMuted = false;
    this.channels = new Map(); // sourceId -> channel nodes
    this.peaks = new Map(); // id -> { peakDb, peakAt, clipped }
    this.timeBuf = new Float32Array(512);
    this.disposed = false;
  }

  ensureContext() {
    if (this.disposed) return null;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      const ctx = new AC();
      const masterGain = ctx.createGain();
      const masterLimiter = ctx.createDynamicsCompressor();
      masterLimiter.threshold.value = -1.5;
      masterLimiter.knee.value = 2;
      masterLimiter.ratio.value = 18;
      masterLimiter.attack.value = 0.002;
      masterLimiter.release.value = 0.08;

      const masterAnalyser = ctx.createAnalyser();
      masterAnalyser.fftSize = 512;
      masterAnalyser.smoothingTimeConstant = 0.65;

      const streamDest = ctx.createMediaStreamDestination();
      const monitorGain = ctx.createGain();
      monitorGain.gain.value = 0.9;

      masterGain.connect(masterLimiter);
      masterLimiter.connect(masterAnalyser);
      masterAnalyser.connect(streamDest);
      monitorGain.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = masterGain;
      this.masterLimiter = masterLimiter;
      this.masterAnalyser = masterAnalyser;
      this.streamDest = streamDest;
      this.monitorGain = monitorGain;
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  get outputStream() {
    this.ensureContext();
    return this.streamDest?.stream ?? null;
  }

  setMaster(volume, muted) {
    this.masterVolume = clamp(Number(volume ?? 1), 0, 2);
    this.masterMuted = Boolean(muted);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.masterMuted ? 0 : this.masterVolume, this.ctx.currentTime, 0.015);
    }
  }

  _buildChannel(sourceId, inputNode) {
    this.detach(sourceId);
    const ctx = this.ctx;
    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 20;

    const eqLow = ctx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 120;
    eqLow.gain.value = 0;

    const eqMid = ctx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 1000;
    eqMid.Q.value = 1.0;
    eqMid.gain.value = 0;

    const eqHigh = ctx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 6000;
    eqHigh.gain.value = 0;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = 0;
    comp.ratio.value = 1;
    comp.attack.value = 0.005;
    comp.release.value = 0.15;

    const gateGain = ctx.createGain();
    gateGain.gain.value = 1;

    const fader = ctx.createGain();
    fader.gain.value = 1;

    const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.65;

    const outSend = ctx.createGain();
    outSend.gain.value = 1;
    const monSend = ctx.createGain();
    monSend.gain.value = 0;

    inputNode.connect(highpass);
    highpass.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(comp);
    comp.connect(gateGain);
    gateGain.connect(fader);
    if (panner) {
      fader.connect(panner);
      panner.connect(analyser);
    } else {
      fader.connect(analyser);
    }
    analyser.connect(outSend);
    analyser.connect(monSend);
    outSend.connect(this.masterGain);
    monSend.connect(this.monitorGain);

    const ch = {
      inputNode,
      highpass,
      eqLow,
      eqMid,
      eqHigh,
      comp,
      gateGain,
      fader,
      panner,
      analyser,
      outSend,
      monSend,
      gateThresholdDb: null,
      gateOpen: true,
    };
    this.channels.set(sourceId, ch);
    return ch;
  }

  attachStream(sourceId, stream) {
    if (!stream || !stream.getAudioTracks().length) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      const audioOnly = new MediaStream(stream.getAudioTracks());
      const node = ctx.createMediaStreamSource(audioOnly);
      this._buildChannel(sourceId, node);
    } catch {}
  }

  attachMediaElement(sourceId, el) {
    if (!el) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      if (!el.__obsMediaSource) {
        el.__obsMediaSource = ctx.createMediaElementSource(el);
      }
      this._buildChannel(sourceId, el.__obsMediaSource);
    } catch {}
  }

  detach(sourceId) {
    const ch = this.channels.get(sourceId);
    if (!ch) return;
    for (const node of [ch.inputNode, ch.highpass, ch.eqLow, ch.eqMid, ch.eqHigh, ch.comp, ch.gateGain, ch.fader, ch.panner, ch.analyser, ch.outSend, ch.monSend]) {
      try { node?.disconnect(); } catch {}
    }
    this.channels.delete(sourceId);
    this.peaks.delete(sourceId);
  }

  syncSources(sources) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const anySolo = sources.some((s) => s.solo && !s.muted);
    for (const src of sources) {
      const ch = this.channels.get(src.id);
      if (!ch) continue;
      const mutedBySolo = anySolo && !src.solo;
      const effMuted = src.muted || mutedBySolo || !src.visible && src.type !== 'audio_input';

      // Apply DSP filters
      let gainBoostDb = 0;
      let hpFreq = 20;
      let lowDb = 0;
      let midDb = 0;
      let highDb = 0;
      let compThresh = 0;
      let compRatio = 1;
      let compAttack = 0.005;
      let compRelease = 0.15;
      let gateThresholdDb = null;

      for (const flt of src.filters || []) {
        if (!flt.enabled) continue;
        const p = flt.params || {};
        if (flt.type === 'gain') gainBoostDb += clamp(Number(p.db ?? 0), -30, 30);
        if (flt.type === 'highpass') hpFreq = Math.max(hpFreq, clamp(Number(p.frequency ?? 80), 20, 400));
        if (flt.type === 'eq_3band') {
          lowDb += clamp(Number(p.low ?? 0), -18, 18);
          midDb += clamp(Number(p.mid ?? 0), -18, 18);
          highDb += clamp(Number(p.high ?? 0), -18, 18);
        }
        if (flt.type === 'compressor') {
          compThresh = clamp(Number(p.threshold ?? -18), -60, 0);
          compRatio = clamp(Number(p.ratio ?? 4), 1, 20);
          compAttack = clamp(Number(p.attack ?? 0.005), 0.001, 0.2);
          compRelease = clamp(Number(p.release ?? 0.15), 0.02, 1.0);
        }
        if (flt.type === 'noise_gate') {
          gateThresholdDb = clamp(Number(p.threshold ?? -42), -60, -5);
        }
      }

      const linearBoost = Math.pow(10, gainBoostDb / 20);
      const targetVol = effMuted ? 0 : clamp((src.volume ?? 1) * linearBoost, 0, 8);
      ch.fader.gain.setTargetAtTime(targetVol, now, 0.015);
      ch.highpass.frequency.setTargetAtTime(hpFreq, now, 0.02);
      ch.eqLow.gain.setTargetAtTime(lowDb, now, 0.02);
      ch.eqMid.gain.setTargetAtTime(midDb, now, 0.02);
      ch.eqHigh.gain.setTargetAtTime(highDb, now, 0.02);
      ch.comp.threshold.setTargetAtTime(compThresh, now, 0.02);
      ch.comp.ratio.setTargetAtTime(compRatio, now, 0.02);
      ch.comp.attack.setTargetAtTime(compAttack, now, 0.02);
      ch.comp.release.setTargetAtTime(compRelease, now, 0.02);
      if (ch.panner) ch.panner.pan.setTargetAtTime(clamp(Number(src.pan ?? 0), -1, 1), now, 0.015);

      ch.gateThresholdDb = gateThresholdDb;
      if (gateThresholdDb === null) ch.gateGain.gain.setTargetAtTime(1, now, 0.02);

      const mon = src.monitor || 'off';
      ch.outSend.gain.setTargetAtTime(mon === 'monitor_only' ? 0 : 1, now, 0.015);
      ch.monSend.gain.setTargetAtTime(mon === 'off' ? 0 : 1, now, 0.015);
    }
  }

  _readAnalyser(id, analyser, gateChannel = null) {
    if (!analyser) return { db: -60, peakDb: -60, clipped: false };
    analyser.getFloatTimeDomainData(this.timeBuf);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < this.timeBuf.length; i++) {
      const v = Math.abs(this.timeBuf[i]);
      if (v > peak) peak = v;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / this.timeBuf.length);
    const db = linearToDb(rms * 1.414);
    const instPeakDb = linearToDb(peak);

    // Apply soft real-time noise gate if enabled on this channel
    if (gateChannel && gateChannel.gateThresholdDb !== null && this.ctx) {
      const open = instPeakDb >= gateChannel.gateThresholdDb;
      if (open !== gateChannel.gateOpen) {
        gateChannel.gateOpen = open;
        gateChannel.gateGain.gain.setTargetAtTime(open ? 1 : 0.0001, this.ctx.currentTime, open ? 0.01 : 0.08);
      }
    }

    const now = performance.now();
    const prev = this.peaks.get(id) || { peakDb: -60, peakAt: 0, clipped: false };
    let peakDb = prev.peakDb;
    let peakAt = prev.peakAt;
    if (instPeakDb >= peakDb || now - peakAt > 1200) {
      peakDb = instPeakDb;
      peakAt = now;
    } else {
      peakDb = Math.max(instPeakDb, peakDb - 0.35);
    }
    const clipped = instPeakDb >= -0.4;
    this.peaks.set(id, { peakDb, peakAt, clipped });
    return { db, peakDb, clipped };
  }

  sampleLevels() {
    const out = {};
    for (const [id, ch] of this.channels) {
      out[id] = this._readAnalyser(id, ch.analyser, ch);
    }
    out.__master = this._readAnalyser('__master', this.masterAnalyser, null);
    return out;
  }

  playSynth(preset = 'chime', volume = 0.75) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const bus = ctx.createGain();
    bus.gain.value = clamp(volume, 0.05, 1.5);
    bus.connect(this.masterGain);
    bus.connect(this.monitorGain);

    const tone = (freq, start, dur, type = 'sine', gain = 0.45) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + start);
      g.gain.setValueAtTime(0.0001, now + start);
      g.gain.exponentialRampToValueAtTime(gain, now + start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      osc.connect(g);
      g.connect(bus);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.02);
    };

    const noise = (start, dur, filterFreq, gain = 0.3) => {
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const flt = ctx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.frequency.setValueAtTime(filterFreq, now + start);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now + start);
      g.gain.exponentialRampToValueAtTime(gain, now + start + Math.min(0.15, dur * 0.3));
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      src.connect(flt);
      flt.connect(g);
      g.connect(bus);
      src.start(now + start);
    };

    switch (preset) {
      case 'alert':
        tone(880, 0, 0.14, 'triangle', 0.4);
        tone(1174.66, 0.11, 0.25, 'triangle', 0.45);
        break;
      case 'applause':
        for (let i = 0; i < 6; i++) noise(i * 0.09, 0.65, 1100 + i * 240, 0.18);
        break;
      case 'drumroll':
        for (let i = 0; i < 14; i++) noise(i * 0.075, 0.06, 420 + i * 35, 0.22 + i * 0.015);
        tone(160, 1.08, 0.45, 'triangle', 0.55);
        noise(1.08, 0.55, 2400, 0.32);
        break;
      case 'swoosh': {
        const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.55), ctx.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const flt = ctx.createBiquadFilter();
        flt.type = 'bandpass';
        flt.Q.value = 2.5;
        flt.frequency.setValueAtTime(280, now);
        flt.frequency.exponentialRampToValueAtTime(2400, now + 0.22);
        flt.frequency.exponentialRampToValueAtTime(320, now + 0.52);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(0.45, now + 0.18);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 0.52);
        src.connect(flt);
        flt.connect(g);
        g.connect(bus);
        src.start(now);
        break;
      }
      case 'fanfare':
        tone(523.25, 0, 0.18, 'triangle', 0.35);
        tone(659.25, 0.13, 0.18, 'triangle', 0.35);
        tone(783.99, 0.26, 0.2, 'triangle', 0.38);
        tone(1046.5, 0.4, 0.55, 'triangle', 0.45);
        break;
      case 'bell':
        tone(1046.5, 0, 0.75, 'sine', 0.4);
        tone(2093, 0, 0.45, 'sine', 0.18);
        break;
      case 'pop':
        tone(420, 0, 0.08, 'sine', 0.45);
        tone(680, 0.04, 0.09, 'sine', 0.3);
        break;
      case 'chime':
      default:
        tone(587.33, 0, 0.32, 'sine', 0.38);
        tone(880, 0.12, 0.42, 'sine', 0.36);
        tone(1174.66, 0.24, 0.58, 'sine', 0.32);
        break;
    }
  }

  async playAudioUrl(url, volume = 0.8) {
    const ctx = this.ensureContext();
    if (!ctx || !url) return;
    try {
      const res = await fetch(url);
      const ab = await res.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(ab);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      const g = ctx.createGain();
      g.gain.value = clamp(volume, 0.05, 1.5);
      src.connect(g);
      g.connect(this.masterGain);
      g.connect(this.monitorGain);
      src.start();
    } catch {}
  }

  dispose() {
    this.disposed = true;
    for (const id of [...this.channels.keys()]) this.detach(id);
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

// ============================================================================
// Real-Time 60fps Multi-Layer Compositor + Transitions + Interactive Handles
// ============================================================================

export class ObsCompositor {
  constructor(audioMixer) {
    this.audio = audioMixer;
    this.width = 1920;
    this.height = 1080;
    this.fps = 60;

    // Master offscreen Program canvas (captured for streaming/recording/projector)
    this.programCanvas = document.createElement('canvas');
    this.programCanvas.width = this.width;
    this.programCanvas.height = this.height;
    this.programCtx = this.programCanvas.getContext('2d', { alpha: false });

    // Offscreen scene buffers for smooth transitions
    this.bufA = document.createElement('canvas');
    this.bufA.width = this.width;
    this.bufA.height = this.height;
    this.ctxA = this.bufA.getContext('2d', { alpha: false });

    this.bufB = document.createElement('canvas');
    this.bufB.width = this.width;
    this.bufB.height = this.height;
    this.ctxB = this.bufB.getContext('2d', { alpha: false });

    // Reusable offscreen buffer for Chroma Key pixel processing
    this.keyCanvas = document.createElement('canvas');
    this.keyCtx = this.keyCanvas.getContext('2d', { willReadFrequently: true });

    // Display canvases attached by UI
    this.displayProgram = null;
    this.displayPreview = null;
    this.multiviewCanvases = new Map(); // sceneId -> canvas
    this.projectorWindow = null;
    this.projectorCanvas = null;

    // Live source runtimes
    this.streams = new Map(); // sourceId -> { stream, video, kind, label }
    this.mediaEls = new Map(); // sourceId -> { video, url }
    this.images = new Map(); // url -> { img, ready, error }
    this.clockTimers = new Map(); // sourceId -> { startedAt, remainingSec, running }

    // Transition state
    this.transitionState = null; // { fromSceneId, toSceneId, type, durationMs, startedAt }
    this.tBarProgress = 0; // 0..1 manual studio-mode T-bar
    this.lowerThirdAnim = { item: null, shownAt: 0, hideAt: 0 };

    // State getters supplied by UI
    this.getModel = () => ({
      collection: null,
      studioMode: false,
      selectedSourceId: null,
      safeZones: false,
      snapGuides: true,
      activeGuides: [],
    });

    // Telemetry
    this.raf = 0;
    this.running = false;
    this.lastFrameAt = 0;
    this.frameTimes = [];
    this.measuredFps = 0;
    this.fpsCounter = 0;
    this.fpsWindowStart = performance.now();
  }

  setResolution(width, height, fps = 60) {
    const w = clamp(Math.round(width || 1920), 320, 3840);
    const h = clamp(Math.round(height || 1080), 240, 2160);
    this.fps = clamp(Math.round(fps || 60), 15, 60);
    if (this.width !== w || this.height !== h) {
      this.width = w;
      this.height = h;
      for (const c of [this.programCanvas, this.bufA, this.bufB]) {
        c.width = w;
        c.height = h;
      }
      if (this.projectorCanvas) {
        this.projectorCanvas.width = w;
        this.projectorCanvas.height = h;
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastFrameAt = performance.now();
    this.fpsWindowStart = this.lastFrameAt;
    const loop = (now) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const minInterval = 1000 / Math.min(60, this.fps + 2);
      if (now - this.lastFrameAt < minInterval * 0.72) return;
      const dt = now - this.lastFrameAt;
      this.lastFrameAt = now;
      this.frameTimes.push(dt);
      if (this.frameTimes.length > 48) this.frameTimes.shift();
      this.fpsCounter++;
      if (now - this.fpsWindowStart >= 500) {
        this.measuredFps = Math.round((this.fpsCounter * 1000) / (now - this.fpsWindowStart));
        this.fpsCounter = 0;
        this.fpsWindowStart = now;
      }
      this.renderFrame(now);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  // ---------- Live Capture Sources ----------

  async captureScreen(sourceId, opts = { audio: false }) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen capture requires Rubicon Desktop or a browser on localhost/HTTPS.');
    }
    const wantAudio = opts.audio === true;
    if (opts.desktopSourceId && window.rubiconDesktop?.selectCaptureSource) {
      await window.rubiconDesktop.selectCaptureSource(opts.desktopSourceId, wantAudio);
    }
    const videoConstraints = { frameRate: { ideal: this.fps }, cursor: 'always' };
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: wantAudio,
      });
    } catch (err) {
      // Many browsers/OSes deny window capture if system audio is requested; retry video-only.
      if (wantAudio && err && (err.name === 'NotSupportedError' || err.name === 'AbortError' || err.name === 'OverconstrainedError')) {
        if (opts.desktopSourceId && window.rubiconDesktop?.selectCaptureSource) {
          await window.rubiconDesktop.selectCaptureSource(opts.desktopSourceId, false);
        }
        stream = await navigator.mediaDevices.getDisplayMedia({ video: videoConstraints, audio: false });
      } else if (err?.name === 'NotAllowedError') {
        const hint = /system/i.test(err.message || '')
          ? 'Screen capture was blocked by your OS privacy settings. Grant Screen Recording permission to Rubicon/your browser and try again.'
          : 'Window/screen capture was cancelled or denied. Try picking a window again without system audio.';
        throw new Error(hint);
      } else {
        throw err;
      }
    }
    return this._bindStream(sourceId, stream, 'screen');
  }

  async captureCamera(sourceId, deviceId = '') {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera capture is not available in this browser context.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId
        ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        : { width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    return this._bindStream(sourceId, stream, 'camera');
  }

  async captureAudioInput(sourceId, deviceId = '') {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not available in this browser context.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: false,
      },
      video: false,
    });
    return this._bindStream(sourceId, stream, 'audio_input');
  }

  async _bindStream(sourceId, stream, kind) {
    this.releaseStream(sourceId);
    let video = null;
    if (stream.getVideoTracks().length > 0) {
      video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play().catch(() => {});
    }
    const label = stream.getVideoTracks()[0]?.label || stream.getAudioTracks()[0]?.label || kind;
    const entry = { stream, video, kind, label };
    this.streams.set(sourceId, entry);
    if (stream.getAudioTracks().length > 0) {
      this.audio.attachStream(sourceId, stream);
    }
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (this.streams.get(sourceId) === entry) {
          this.releaseStream(sourceId);
          this.onStreamChange?.(sourceId, false);
        }
      });
    }
    this.onStreamChange?.(sourceId, true, label);
    return label;
  }

  releaseStream(sourceId) {
    const prev = this.streams.get(sourceId);
    if (!prev) return;
    try {
      for (const t of prev.stream.getTracks()) t.stop();
    } catch {}
    if (prev.video) {
      prev.video.srcObject = null;
    }
    this.audio.detach(sourceId);
    this.streams.delete(sourceId);
  }

  hasLiveStream(sourceId) {
    const entry = this.streams.get(sourceId);
    return Boolean(entry && entry.stream.getTracks().some((t) => t.readyState === 'live'));
  }

  ensureMediaElement(source) {
    const url = source.settings?.url || '';
    if (!url) return null;
    const existing = this.mediaEls.get(source.id);
    if (existing && existing.url === url) {
      existing.video.loop = source.settings?.loop !== false;
      existing.video.playbackRate = clamp(Number(source.settings?.speed ?? 1), 0.25, 3);
      return existing.video;
    }
    if (existing) {
      existing.video.pause();
      existing.video.removeAttribute('src');
      this.audio.detach(source.id);
    }
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.src = url;
    video.loop = source.settings?.loop !== false;
    video.playsInline = true;
    video.muted = false;
    video.preload = 'auto';
    video.addEventListener('canplay', () => {
      if (source.settings?.autoplay !== false && video.paused) {
        video.play().catch(() => {});
      }
    }, { once: true });
    this.mediaEls.set(source.id, { video, url });
    this.audio.attachMediaElement(source.id, video);
    return video;
  }

  getImage(url) {
    if (!url) return null;
    let rec = this.images.get(url);
    if (!rec) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      rec = { img, ready: false, error: false };
      img.onload = () => { rec.ready = true; };
      img.onerror = () => { rec.error = true; };
      img.src = url;
      this.images.set(url, rec);
    }
    return rec.ready ? rec.img : null;
  }

  // ---------- Transitions & Lower Thirds ----------

  triggerTransition(fromSceneId, toSceneId, type = 'fade', durationMs = 300) {
    if (fromSceneId === toSceneId || type === 'cut' || durationMs <= 20) {
      this.transitionState = null;
      return;
    }
    this.transitionState = {
      fromSceneId,
      toSceneId,
      type,
      durationMs: clamp(Number(durationMs), 50, 3000),
      startedAt: performance.now(),
    };
  }

  showLowerThird(item) {
    if (!item) {
      this.lowerThirdAnim = { item: null, shownAt: 0, hideAt: 0 };
      return;
    }
    const now = performance.now();
    this.lowerThirdAnim = {
      item,
      shownAt: now,
      hideAt: item.durationSec > 0 ? now + item.durationSec * 1000 : Infinity,
    };
  }

  // ---------- Pop-out Clean Program Projector ----------

  openProjector() {
    if (this.projectorWindow && !this.projectorWindow.closed) {
      this.projectorWindow.focus();
      return;
    }
    const win = window.open('', 'rubicon_obs_projector', 'width=1280,height=720,menubar=no,toolbar=no,location=no,status=no');
    if (!win) throw new Error('Popup blocked — allow popups for Rubicon to open the clean Program Projector.');
    win.document.title = 'Rubicon OBS · Program Projector';
    win.document.body.style.cssText = 'margin:0;background:#000;overflow:hidden;display:grid;place-items:center;height:100vh;';
    const canvas = win.document.createElement('canvas');
    canvas.width = this.width;
    canvas.height = this.height;
    canvas.style.cssText = 'max-width:100vw;max-height:100vh;width:100%;height:100%;object-fit:contain;display:block;';
    win.document.body.replaceChildren(canvas);
    this.projectorWindow = win;
    this.projectorCanvas = canvas;
    win.addEventListener('beforeunload', () => {
      this.projectorWindow = null;
      this.projectorCanvas = null;
    });
  }

  // ---------- Rendering Pipeline ----------

  renderFrame(now) {
    const model = this.getModel();
    const col = model.collection;
    if (!col || !col.scenes?.length) return;

    const findScene = (id) => col.scenes.find((s) => s.id === id) || col.scenes[0];
    const programScene = findScene(col.activeSceneId);
    const previewScene = findScene(col.previewSceneId || col.activeSceneId);

    // Sync active scene audio channels
    this.audio.syncSources(programScene.sources || []);

    // Render Program (with active transition or manual T-bar blend)
    const pCtx = this.programCtx;
    if (this.transitionState) {
      const elapsed = now - this.transitionState.startedAt;
      const t = clamp(elapsed / this.transitionState.durationMs, 0, 1);
      const fromScn = findScene(this.transitionState.fromSceneId);
      const toScn = findScene(this.transitionState.toSceneId);
      this.renderScene(this.ctxA, fromScn, now, false);
      this.renderScene(this.ctxB, toScn, now, false);
      this.blendTransition(pCtx, this.bufA, this.bufB, this.transitionState.type, t);
      if (t >= 1) this.transitionState = null;
    } else if (model.studioMode && this.tBarProgress > 0.001 && previewScene.id !== programScene.id) {
      this.renderScene(this.ctxA, programScene, now, false);
      this.renderScene(this.ctxB, previewScene, now, false);
      this.blendTransition(pCtx, this.bufA, this.bufB, col.transition?.type || 'fade', this.tBarProgress);
    } else {
      this.renderScene(pCtx, programScene, now, false);
    }

    // Broadcast Lower-Third Overlay on Program
    this.renderLowerThird(pCtx, now);

    // Mirror to clean Pop-out Projector
    if (this.projectorCanvas && this.projectorWindow && !this.projectorWindow.closed) {
      const prCtx = this.projectorCanvas.getContext('2d', { alpha: false });
      prCtx?.drawImage(this.programCanvas, 0, 0, this.projectorCanvas.width, this.projectorCanvas.height);
    }

    // Draw into UI Program Display canvas
    if (this.displayProgram) {
      this._copyToDisplay(
        this.displayProgram,
        this.programCanvas,
        !model.studioMode ? programScene : null,
        !model.studioMode ? model.selectedSourceId : null,
        model.safeZones,
        !model.studioMode ? model.activeGuides : [],
      );
    }

    // Draw into UI Preview Display canvas (Studio Mode)
    if (model.studioMode && this.displayPreview) {
      this.renderScene(this.ctxB, previewScene, now, true);
      this._copyToDisplay(
        this.displayPreview,
        this.bufB,
        previewScene,
        model.selectedSourceId,
        model.safeZones,
        model.activeGuides,
      );
    }

    // Draw Multiview Live Grid tiles (throttled lightly to every 3rd frame for smooth 20fps thumbnails)
    if (this.multiviewCanvases.size > 0 && Math.floor(now / 50) !== this._lastMvTick) {
      this._lastMvTick = Math.floor(now / 50);
      for (const [sceneId, canvas] of this.multiviewCanvases) {
        if (!canvas.isConnected) {
          this.multiviewCanvases.delete(sceneId);
          continue;
        }
        const scn = col.scenes.find((s) => s.id === sceneId);
        if (!scn) continue;
        this.renderScene(this.ctxA, scn, now, false);
        const mCtx = canvas.getContext('2d', { alpha: false });
        mCtx?.drawImage(this.bufA, 0, 0, canvas.width, canvas.height);
      }
    }
  }

  _copyToDisplay(displayCanvas, sourceCanvas, editableScene, selectedSourceId, safeZones, guides) {
    const w = this.width;
    const h = this.height;
    if (displayCanvas.width !== w || displayCanvas.height !== h) {
      displayCanvas.width = w;
      displayCanvas.height = h;
    }
    const ctx = displayCanvas.getContext('2d', { alpha: false });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);

    if (safeZones) this.drawSafeZones(ctx, w, h);
    if (guides?.length) this.drawSnapGuides(ctx, w, h, guides);
    if (editableScene && selectedSourceId) {
      const src = editableScene.sources.find((s) => s.id === selectedSourceId);
      if (src && src.type !== 'audio_input') {
        this.drawSelectionOverlay(ctx, src);
      }
    }
  }

  blendTransition(ctx, fromCanvas, toCanvas, type, rawT) {
    const w = this.width;
    const h = this.height;
    // Ease in-out cubic for silky broadcast motion
    const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

    ctx.save();
    ctx.clearRect(0, 0, w, h);
    switch (type) {
      case 'slide_left':
        ctx.drawImage(fromCanvas, -w * t, 0, w, h);
        ctx.drawImage(toCanvas, w * (1 - t), 0, w, h);
        break;
      case 'slide_right':
        ctx.drawImage(fromCanvas, w * t, 0, w, h);
        ctx.drawImage(toCanvas, -w * (1 - t), 0, w, h);
        break;
      case 'slide_up':
        ctx.drawImage(fromCanvas, 0, -h * t, w, h);
        ctx.drawImage(toCanvas, 0, h * (1 - t), w, h);
        break;
      case 'slide_down':
        ctx.drawImage(fromCanvas, 0, h * t, w, h);
        ctx.drawImage(toCanvas, 0, -h * (1 - t), w, h);
        break;
      case 'wipe_left':
        ctx.drawImage(fromCanvas, 0, 0, w, h);
        ctx.beginPath();
        ctx.rect(w * (1 - t), 0, w * t, h);
        ctx.clip();
        ctx.drawImage(toCanvas, 0, 0, w, h);
        break;
      case 'wipe_right':
        ctx.drawImage(fromCanvas, 0, 0, w, h);
        ctx.beginPath();
        ctx.rect(0, 0, w * t, h);
        ctx.clip();
        ctx.drawImage(toCanvas, 0, 0, w, h);
        break;
      case 'zoom':
        ctx.drawImage(fromCanvas, 0, 0, w, h);
        ctx.globalAlpha = t;
        const scale = 0.82 + 0.18 * t;
        const sw = w * scale;
        const sh = h * scale;
        ctx.drawImage(toCanvas, (w - sw) / 2, (h - sh) / 2, sw, sh);
        break;
      case 'luma_dissolve':
        ctx.drawImage(fromCanvas, 0, 0, w, h);
        ctx.globalAlpha = t;
        ctx.filter = `brightness(${(1 + (1 - t) * 0.45).toFixed(2)})`;
        ctx.drawImage(toCanvas, 0, 0, w, h);
        break;
      case 'fade':
      default:
        ctx.drawImage(fromCanvas, 0, 0, w, h);
        ctx.globalAlpha = t;
        ctx.drawImage(toCanvas, 0, 0, w, h);
        break;
    }
    ctx.restore();
  }

  renderScene(ctx, scene, now, isPreview) {
    const w = this.width;
    const h = this.height;
    ctx.save();
    ctx.fillStyle = scene.background || '#0d111a';
    ctx.fillRect(0, 0, w, h);

    // Sources render bottom-to-top in array order (index 0 = background, last index = topmost layer)
    const sources = scene.sources || [];
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      if (!src.visible || src.type === 'audio_input') continue;
      this.renderSource(ctx, src, now, isPreview);
    }
    ctx.restore();
  }

  _buildFilterString(src) {
    const parts = [];
    for (const flt of src.filters || []) {
      if (!flt.enabled) continue;
      const p = flt.params || {};
      if (flt.type === 'color_grade') {
        const b = clamp(Number(p.brightness ?? 100), 10, 250);
        const c = clamp(Number(p.contrast ?? 100), 10, 250);
        const s = clamp(Number(p.saturation ?? 100), 0, 300);
        const h = clamp(Number(p.hue ?? 0), -180, 180);
        if (b !== 100) parts.push(`brightness(${(b / 100).toFixed(2)})`);
        if (c !== 100) parts.push(`contrast(${(c / 100).toFixed(2)})`);
        if (s !== 100) parts.push(`saturate(${(s / 100).toFixed(2)})`);
        if (h !== 0) parts.push(`hue-rotate(${h}deg)`);
      } else if (flt.type === 'lut_preset' && p.preset && LUT_CSS[p.preset]) {
        parts.push(LUT_CSS[p.preset]);
      } else if (flt.type === 'blur' && Number(p.radius) > 0) {
        parts.push(`blur(${clamp(Number(p.radius), 0, 40)}px)`);
      }
    }
    return parts.length ? parts.join(' ') : 'none';
  }

  _applyChromaKey(mediaSource, filterParams) {
    const sw = mediaSource.videoWidth || mediaSource.naturalWidth || 640;
    const sh = mediaSource.videoHeight || mediaSource.naturalHeight || 360;
    // Cap pixel-processing buffer to 480p for blazing 60fps real-time chroma key
    const scale = Math.min(1, 640 / Math.max(sw, 1));
    const kw = Math.max(2, Math.round(sw * scale));
    const kh = Math.max(2, Math.round(sh * scale));
    if (this.keyCanvas.width !== kw || this.keyCanvas.height !== kh) {
      this.keyCanvas.width = kw;
      this.keyCanvas.height = kh;
    }
    this.keyCtx.clearRect(0, 0, kw, kh);
    this.keyCtx.drawImage(mediaSource, 0, 0, kw, kh);
    const imgData = this.keyCtx.getImageData(0, 0, kw, kh);
    const d = imgData.data;
    const [kr, kg, kb] = hexToRgb(filterParams.color || '#00d43b');
    const sim = clamp(Number(filterParams.similarity ?? 85), 5, 220);
    const smooth = clamp(Number(filterParams.smoothness ?? 35), 1, 150);
    const spill = clamp(Number(filterParams.spill ?? 0.5), 0, 1);

    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const dr = r - kr;
      const dg = g - kg;
      const db = b - kb;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist < sim) {
        d[i + 3] = 0;
      } else if (dist < sim + smooth) {
        const alpha = (dist - sim) / smooth;
        d[i + 3] = Math.round(d[i + 3] * alpha);
        if (spill > 0 && kg > kr && kg > kb) {
          d[i + 1] = Math.round(g * (1 - spill * (1 - alpha)) + ((r + b) * 0.5) * spill * (1 - alpha));
        }
      }
    }
    this.keyCtx.putImageData(imgData, 0, 0);
    return this.keyCanvas;
  }

  renderSource(ctx, src, now) {
    const tr = src.transform || {};
    const x = Number(tr.x) || 0;
    const y = Number(tr.y) || 0;
    const w = Math.max(4, Number(tr.width) || 320);
    const h = Math.max(4, Number(tr.height) || 180);
    const rot = ((Number(tr.rotation) || 0) * Math.PI) / 180;
    const opacity = clamp(Number(tr.opacity ?? 1), 0, 1);
    const radius = clamp(Number(tr.borderRadius ?? 0), 0, Math.min(w, h) / 2);

    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.translate(x + w / 2, y + h / 2);
    if (rot) ctx.rotate(rot);
    if (tr.flipX || tr.flipY) ctx.scale(tr.flipX ? -1 : 1, tr.flipY ? -1 : 1);

    // Clip to rounded bounds + crop
    const cropL = clamp(Number(tr.cropLeft) || 0, 0, w * 0.45);
    const cropR = clamp(Number(tr.cropRight) || 0, 0, w * 0.45);
    const cropT = clamp(Number(tr.cropTop) || 0, 0, h * 0.45);
    const cropB = clamp(Number(tr.cropBottom) || 0, 0, h * 0.45);
    const bx = -w / 2 + cropL;
    const by = -h / 2 + cropT;
    const bw = Math.max(2, w - cropL - cropR);
    const bh = Math.max(2, h - cropT - cropB);

    roundedRectPath(ctx, bx, by, bw, bh, radius);
    ctx.clip();

    const cssFilter = this._buildFilterString(src);
    if (cssFilter !== 'none') ctx.filter = cssFilter;

    const chromaFlt = (src.filters || []).find((f) => f.enabled && f.type === 'chroma_key');
    const scrollFlt = (src.filters || []).find((f) => f.enabled && f.type === 'scroll');
    const scrollX = scrollFlt ? ((now / 1000) * (Number(scrollFlt.params?.speedX) || 0)) % w : 0;
    const scrollY = scrollFlt ? ((now / 1000) * (Number(scrollFlt.params?.speedY) || 0)) % h : 0;

    switch (src.type) {
      case 'color': {
        const s = src.settings || {};
        if (s.gradient) {
          const angle = ((Number(s.angle ?? 135) - 90) * Math.PI) / 180;
          const r = Math.hypot(w, h) / 2;
          const grad = ctx.createLinearGradient(-Math.cos(angle) * r, -Math.sin(angle) * r, Math.cos(angle) * r, Math.sin(angle) * r);
          grad.addColorStop(0, s.color || '#141823');
          grad.addColorStop(1, s.color2 || '#232c44');
          ctx.fillStyle = grad;
        } else {
          ctx.fillStyle = s.color || '#141823';
        }
        ctx.fillRect(-w / 2, -h / 2, w, h);
        break;
      }

      case 'screen':
      case 'camera': {
        const live = this.streams.get(src.id);
        if (live?.video && live.video.readyState >= 2) {
          const drawSrc = chromaFlt ? this._applyChromaKey(live.video, chromaFlt.params || {}) : live.video;
          this._drawMediaFitted(ctx, drawSrc, -w / 2, -h / 2, w, h, tr.fitMode || 'contain');
        } else {
          this._drawPlaceholder(ctx, -w / 2, -h / 2, w, h, src.type === 'screen' ? 'DISPLAY CAPTURE' : 'CAMERA INPUT', src.name);
        }
        break;
      }

      case 'media': {
        const vid = this.ensureMediaElement(src);
        if (vid && vid.readyState >= 2) {
          const drawSrc = chromaFlt ? this._applyChromaKey(vid, chromaFlt.params || {}) : vid;
          this._drawMediaFitted(ctx, drawSrc, -w / 2, -h / 2, w, h, tr.fitMode || 'contain');
        } else {
          this._drawPlaceholder(ctx, -w / 2, -h / 2, w, h, 'MEDIA SOURCE', src.settings?.url ? 'Loading video…' : 'Pick a video or Rubicon Library item');
        }
        break;
      }

      case 'image':
      case 'slideshow': {
        let url = src.settings?.url || '';
        if (src.type === 'slideshow' && Array.isArray(src.settings?.urls) && src.settings.urls.length) {
          const intervalMs = Math.max(1000, Number(src.settings?.intervalSec ?? 5) * 1000);
          const idx = Math.floor(now / intervalMs) % src.settings.urls.length;
          url = src.settings.urls[idx];
        }
        const img = this.getImage(url);
        if (img) {
          const drawSrc = chromaFlt ? this._applyChromaKey(img, chromaFlt.params || {}) : img;
          this._drawMediaFitted(ctx, drawSrc, -w / 2 + scrollX, -h / 2 + scrollY, w, h, tr.fitMode || 'contain');
        } else {
          this._drawPlaceholder(ctx, -w / 2, -h / 2, w, h, src.type === 'slideshow' ? 'SLIDESHOW' : 'IMAGE OVERLAY', 'Upload image or pick from Rubicon Photos');
        }
        break;
      }

      case 'text': {
        this._drawTextSource(ctx, src, -w / 2, -h / 2, w, h, now);
        break;
      }

      case 'clock': {
        this._drawClockSource(ctx, src, -w / 2, -h / 2, w, h, now);
        break;
      }

      case 'browser': {
        this._drawWidgetSource(ctx, src, -w / 2, -h / 2, w, h, now);
        break;
      }

      default:
        break;
    }

    // Vignette filter overlay
    const vigFlt = (src.filters || []).find((f) => f.enabled && f.type === 'vignette');
    if (vigFlt) {
      ctx.filter = 'none';
      const strength = clamp(Number(vigFlt.params?.amount ?? 0.55), 0.05, 1);
      const rad = Math.max(w, h) * 0.65;
      const g = ctx.createRadialGradient(0, 0, rad * 0.3, 0, 0, rad);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, `rgba(0,0,0,${strength.toFixed(2)})`);
      ctx.fillStyle = g;
      ctx.fillRect(-w / 2, -h / 2, w, h);
    }

    // Optional accent frame border (e.g., Facecam PiP frame)
    if (src.settings?.borderWidth > 0) {
      ctx.filter = 'none';
      ctx.strokeStyle = src.settings.borderColor || '#f2b544';
      ctx.lineWidth = Number(src.settings.borderWidth) * 2;
      roundedRectPath(ctx, bx, by, bw, bh, radius);
      ctx.stroke();
    }

    ctx.restore();
  }

  _drawMediaFitted(ctx, media, x, y, w, h, fitMode) {
    const mw = media.videoWidth || media.naturalWidth || media.width || w;
    const mh = media.videoHeight || media.naturalHeight || media.height || h;
    if (!mw || !mh || fitMode === 'stretch') {
      ctx.drawImage(media, x, y, w, h);
      return;
    }
    const mediaAspect = mw / mh;
    const boxAspect = w / h;
    let dw = w;
    let dh = h;
    if (fitMode === 'cover') {
      if (mediaAspect > boxAspect) dw = h * mediaAspect;
      else dh = w / mediaAspect;
    } else {
      if (mediaAspect > boxAspect) dh = w / mediaAspect;
      else dw = h * mediaAspect;
    }
    ctx.drawImage(media, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  _drawPlaceholder(ctx, x, y, w, h, badge, subtitle) {
    ctx.fillStyle = 'rgba(20, 25, 38, 0.92)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(242, 181, 68, 0.35)';
    ctx.lineWidth = 3;
    ctx.setLineDash([12, 10]);
    ctx.strokeRect(x + 8, y + 8, Math.max(4, w - 16), Math.max(4, h - 16));
    ctx.setLineDash([]);

    const titleSize = clamp(Math.round(Math.min(w, h) * 0.09), 18, 42);
    ctx.fillStyle = '#f2b544';
    ctx.font = `700 ${titleSize}px Bahnschrift, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badge, x + w / 2, y + h / 2 - titleSize * 0.45);

    ctx.fillStyle = '#959cb0';
    ctx.font = `500 ${Math.max(14, Math.round(titleSize * 0.52))}px system-ui, sans-serif`;
    ctx.fillText(subtitle || '', x + w / 2, y + h / 2 + titleSize * 0.55);
  }

  _drawTextSource(ctx, src, x, y, w, h, now) {
    const s = src.settings || {};
    if (s.bgColor && s.bgColor !== 'transparent') {
      ctx.fillStyle = s.bgColor;
      ctx.fillRect(x, y, w, h);
    }
    if (s.lowerThird) {
      ctx.fillStyle = s.accentColor || '#f2b544';
      ctx.fillRect(x, y, 10, h);
    }

    const fontSize = clamp(Number(s.fontSize ?? 48), 12, 220);
    const fontFamily = s.fontFamily || 'Bahnschrift, system-ui, sans-serif';
    const align = s.align || 'left';
    const padX = s.lowerThird ? 30 : 20;
    const text = String(s.text ?? src.name);
    const subtitle = String(s.subtitle ?? '');

    if (s.shadow !== false) {
      ctx.shadowColor = 'rgba(0,0,0,0.75)';
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 3;
    }

    ctx.fillStyle = s.color || '#ebe6da';
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';

    let tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w - padX : x + padX;
    if (Number(s.marqueeSpeed) > 0) {
      const tw = ctx.measureText(text).width + 120;
      const offset = ((now / 1000) * Number(s.marqueeSpeed)) % (w + tw);
      ctx.textAlign = 'left';
      tx = x + w - offset;
    }

    const mainY = subtitle ? y + h * 0.38 : y + h / 2;
    ctx.fillText(text, tx, mainY);

    if (subtitle) {
      ctx.fillStyle = s.accentColor || '#959cb0';
      ctx.font = `500 ${Math.max(14, Math.round(fontSize * 0.44))}px system-ui, sans-serif`;
      ctx.fillText(subtitle, tx, y + h * 0.72);
    }
  }

  _drawClockSource(ctx, src, x, y, w, h, now) {
    const s = src.settings || {};
    ctx.fillStyle = s.bgColor || 'rgba(20, 24, 35, 0.85)';
    ctx.fillRect(x, y, w, h);

    // Subtle accent top line
    ctx.fillStyle = s.accentColor || '#f2b544';
    ctx.fillRect(x, y, w, 4);

    let display = '';
    if (s.mode === 'countdown') {
      let timer = this.clockTimers.get(src.id);
      const baseSec = Math.max(0, Number(s.countdownSec ?? 300));
      if (!timer) {
        timer = { startedAt: now, baseSec, running: true };
        this.clockTimers.set(src.id, timer);
      }
      const elapsed = timer.running ? (now - timer.startedAt) / 1000 : 0;
      const rem = Math.max(0, Math.ceil(timer.baseSec - elapsed));
      const mm = String(Math.floor(rem / 60)).padStart(2, '0');
      const ss = String(rem % 60).padStart(2, '0');
      display = `${mm}:${ss}`;
    } else if (s.mode === 'stopwatch') {
      let timer = this.clockTimers.get(src.id);
      if (!timer) {
        timer = { startedAt: now, baseSec: 0, running: true };
        this.clockTimers.set(src.id, timer);
      }
      const sec = Math.floor(timer.baseSec + (timer.running ? (now - timer.startedAt) / 1000 : 0));
      const hh = String(Math.floor(sec / 3600)).padStart(2, '0');
      const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      display = `${hh}:${mm}:${ss}`;
    } else {
      const d = new Date();
      const opts = {
        hour: '2-digit',
        minute: '2-digit',
        ...(s.showSeconds !== false ? { second: '2-digit' } : {}),
        hour12: s.format24 === false,
      };
      display = d.toLocaleTimeString([], opts);
    }

    const fontSize = clamp(Number(s.fontSize ?? 36), 14, 140);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (s.label) {
      ctx.fillStyle = s.accentColor || '#f2b544';
      ctx.font = `700 ${Math.max(11, Math.round(fontSize * 0.34))}px system-ui, sans-serif`;
      ctx.fillText(String(s.label), x + w / 2, y + h * 0.27);
    }
    ctx.fillStyle = s.color || '#ebe6da';
    ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    ctx.fillText(display, x + w / 2, s.label ? y + h * 0.68 : y + h * 0.54);
  }

  _drawWidgetSource(ctx, src, x, y, w, h, now) {
    const s = src.settings || {};
    const style = s.widgetKind || 'goal';
    const accent = s.accentColor || '#f2b544';
    ctx.fillStyle = s.bgColor || 'rgba(20, 24, 35, 0.88)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

    if (style === 'goal') {
      const current = Number(s.goalCurrent ?? 72);
      const target = Math.max(1, Number(s.goalTarget ?? 100));
      const pct = clamp(current / target, 0, 1);
      ctx.fillStyle = '#ebe6da';
      ctx.font = '700 24px Bahnschrift, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(s.title || 'STREAM GOAL', x + 22, y + 36);
      ctx.textAlign = 'right';
      ctx.fillStyle = accent;
      ctx.fillText(`${current} / ${target}`, x + w - 22, y + 36);

      const barX = x + 22;
      const barY = y + h - 38;
      const barW = Math.max(20, w - 44);
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      roundedRectPath(ctx, barX, barY, barW, 18, 9);
      ctx.fill();
      ctx.fillStyle = accent;
      roundedRectPath(ctx, barX, barY, Math.max(12, barW * pct), 18, 9);
      ctx.fill();
    } else if (style === 'ticker') {
      const msg = s.title || 'LIVE BROADCAST · SUBSCRIBE & FOLLOW FOR UPDATES · POWERED BY RUBICON';
      ctx.fillStyle = accent;
      ctx.fillRect(x, y, 110, h);
      ctx.fillStyle = '#2a1d00';
      ctx.font = '800 20px Bahnschrift, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('LIVE', x + 55, y + h / 2);

      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 114, y, w - 114, h);
      ctx.clip();
      ctx.fillStyle = '#ebe6da';
      ctx.font = '600 24px system-ui, sans-serif';
      ctx.textAlign = 'left';
      const tw = ctx.measureText(msg).width + 160;
      const shift = ((now / 1000) * 90) % tw;
      ctx.fillText(msg, x + 130 - shift, y + h / 2);
      ctx.fillText(msg, x + 130 - shift + tw, y + h / 2);
      ctx.restore();
    } else {
      ctx.fillStyle = accent;
      ctx.fillRect(x, y, 8, h);
      ctx.fillStyle = '#ebe6da';
      ctx.font = '700 26px Bahnschrift, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(s.title || 'Broadcast Widget', x + 24, y + h * 0.42);
      ctx.fillStyle = '#959cb0';
      ctx.font = '500 18px system-ui, sans-serif';
      ctx.fillText(s.url || s.subtitle || 'Live overlay card', x + 24, y + h * 0.72);
    }
  }

  renderLowerThird(ctx, now) {
    const lt = this.lowerThirdAnim;
    if (!lt.item) return;
    if (now > lt.hideAt) {
      this.lowerThirdAnim = { item: null, shownAt: 0, hideAt: 0 };
      return;
    }
    const elapsed = now - lt.shownAt;
    const remaining = lt.hideAt - now;
    const inEase = clamp(elapsed / 380, 0, 1);
    const outEase = Number.isFinite(remaining) ? clamp(remaining / 380, 0, 1) : 1;
    const anim = Math.min(inEase, outEase);
    const smooth = 1 - Math.pow(1 - anim, 3);

    const w = this.width;
    const h = this.height;
    const boxW = Math.round(w * 0.38);
    const boxH = Math.round(h * 0.115);
    const margin = Math.round(w * 0.035);
    const pos = lt.item.position || 'bottom-left';
    const isRight = pos.includes('right');
    const isTop = pos.includes('top');
    const slideOffset = (1 - smooth) * (isRight ? 80 : -80);
    const bx = (isRight ? w - boxW - margin : margin) + slideOffset;
    const by = isTop ? margin : h - boxH - margin;

    ctx.save();
    ctx.globalAlpha = smooth;
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = 'rgba(18, 22, 34, 0.92)';
    roundedRectPath(ctx, bx, by, boxW, boxH, 14);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle = lt.item.accent || '#f2b544';
    roundedRectPath(ctx, bx, by, 10, boxH, 4);
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ebe6da';
    ctx.font = `700 ${Math.round(boxH * 0.34)}px Bahnschrift, system-ui, sans-serif`;
    ctx.fillText(lt.item.title || '', bx + 28, by + boxH * 0.38);

    ctx.fillStyle = '#959cb0';
    ctx.font = `500 ${Math.round(boxH * 0.22)}px system-ui, sans-serif`;
    ctx.fillText(lt.item.subtitle || '', bx + 28, by + boxH * 0.72);
    ctx.restore();
  }

  drawSafeZones(ctx, w, h) {
    ctx.save();
    // Action Safe 90%
    ctx.strokeStyle = 'rgba(242, 181, 68, 0.38)';
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 8]);
    ctx.strokeRect(w * 0.05, h * 0.05, w * 0.9, h * 0.9);
    // Title Safe 80%
    ctx.strokeStyle = 'rgba(123, 184, 255, 0.42)';
    ctx.strokeRect(w * 0.1, h * 0.1, w * 0.8, h * 0.8);
    // Rule of Thirds
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    for (const f of [1 / 3, 2 / 3]) {
      ctx.beginPath(); ctx.moveTo(w * f, 0); ctx.lineTo(w * f, h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, h * f); ctx.lineTo(w, h * f); ctx.stroke();
    }
    ctx.restore();
  }

  drawSnapGuides(ctx, w, h, guides) {
    ctx.save();
    ctx.strokeStyle = '#6ee7b7';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    for (const g of guides) {
      ctx.beginPath();
      if (g.axis === 'x') {
        ctx.moveTo(g.pos, 0);
        ctx.lineTo(g.pos, h);
      } else {
        ctx.moveTo(0, g.pos);
        ctx.lineTo(w, g.pos);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  drawSelectionOverlay(ctx, src) {
    const tr = src.transform;
    const x = tr.x;
    const y = tr.y;
    const w = tr.width;
    const h = tr.height;
    const color = src.locked ? '#959cb0' : '#f2b544';

    ctx.save();
    ctx.translate(x + w / 2, y + h / 2);
    if (tr.rotation) ctx.rotate((tr.rotation * Math.PI) / 180);

    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.strokeRect(-w / 2, -h / 2, w, h);

    if (!src.locked) {
      const hs = 14;
      const pts = [
        [-w / 2, -h / 2], [0, -h / 2], [w / 2, -h / 2],
        [w / 2, 0], [w / 2, h / 2], [0, h / 2],
        [-w / 2, h / 2], [-w / 2, 0],
      ];
      ctx.fillStyle = '#141823';
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      for (const [px, py] of pts) {
        ctx.fillRect(px - hs / 2, py - hs / 2, hs, hs);
        ctx.strokeRect(px - hs / 2, py - hs / 2, hs, hs);
      }
      // Rotation handle above top center
      ctx.beginPath();
      ctx.moveTo(0, -h / 2);
      ctx.lineTo(0, -h / 2 - 34);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -h / 2 - 38, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    // Crisp geometry pill
    ctx.save();
    const label = `${src.name}  ${Math.round(x)}, ${Math.round(y)}  ·  ${Math.round(w)}×${Math.round(h)}`;
    ctx.font = '600 20px ui-monospace, SFMono-Regular, Menlo, monospace';
    const tw = ctx.measureText(label).width + 20;
    const py = y > 40 ? y - 34 : y + 10;
    const px = clamp(x, 8, this.width - tw - 8);
    ctx.fillStyle = 'rgba(20, 24, 35, 0.9)';
    roundedRectPath(ctx, px, py, tw, 28, 6);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, px + 10, py + 15);
    ctx.restore();
  }

  resetClock(sourceId, countdownSec) {
    this.clockTimers.set(sourceId, { startedAt: performance.now(), baseSec: Number(countdownSec) || 0, running: true });
  }

  toggleClock(sourceId, fallbackSec = 300) {
    const cur = this.clockTimers.get(sourceId);
    const now = performance.now();
    if (!cur) {
      this.clockTimers.set(sourceId, { startedAt: now, baseSec: fallbackSec, running: false });
      return false;
    }
    if (cur.running) {
      const elapsed = (now - cur.startedAt) / 1000;
      cur.baseSec = Math.max(0, cur.baseSec - elapsed);
      cur.running = false;
    } else {
      cur.startedAt = now;
      cur.running = true;
    }
    return cur.running;
  }

  dispose() {
    this.stop();
    for (const id of [...this.streams.keys()]) this.releaseStream(id);
    for (const { video } of this.mediaEls.values()) {
      try { video.pause(); video.removeAttribute('src'); } catch {}
    }
    this.mediaEls.clear();
    if (this.projectorWindow && !this.projectorWindow.closed) {
      try { this.projectorWindow.close(); } catch {}
    }
  }
}

// ============================================================================
// Magnetic Smart Snap Helper
// ============================================================================

export function computeSnappedBox(box, canvasW, canvasH, otherSources = [], threshold = 16) {
  const guides = [];
  let { x, y } = box;
  const { width: w, height: h } = box;

  const xTargets = [0, canvasW / 3, canvasW / 2, (canvasW * 2) / 3, canvasW];
  const yTargets = [0, canvasH / 3, canvasH / 2, (canvasH * 2) / 3, canvasH];
  for (const s of otherSources) {
    if (!s.visible || s.type === 'audio_input') continue;
    xTargets.push(s.transform.x, s.transform.x + s.transform.width / 2, s.transform.x + s.transform.width);
    yTargets.push(s.transform.y, s.transform.y + s.transform.height / 2, s.transform.y + s.transform.height);
  }

  const xAnchors = [
    { val: x, apply: (t) => { x = t; } },
    { val: x + w / 2, apply: (t) => { x = t - w / 2; } },
    { val: x + w, apply: (t) => { x = t - w; } },
  ];
  let bestDx = threshold + 1;
  let snapX = null;
  for (const a of xAnchors) {
    for (const t of xTargets) {
      const d = Math.abs(a.val - t);
      if (d < bestDx) { bestDx = d; snapX = { a, t }; }
    }
  }
  if (snapX) {
    snapX.a.apply(snapX.t);
    guides.push({ axis: 'x', pos: snapX.t });
  }

  const yAnchors = [
    { val: y, apply: (t) => { y = t; } },
    { val: y + h / 2, apply: (t) => { y = t - h / 2; } },
    { val: y + h, apply: (t) => { y = t - h; } },
  ];
  let bestDy = threshold + 1;
  let snapY = null;
  for (const a of yAnchors) {
    for (const t of yTargets) {
      const d = Math.abs(a.val - t);
      if (d < bestDy) { bestDy = d; snapY = { a, t }; }
    }
  }
  if (snapY) {
    snapY.a.apply(snapY.t);
    guides.push({ axis: 'y', pos: snapY.t });
  }

  return { x: Math.round(x), y: Math.round(y), guides };
}

// ============================================================================
// Output Controller: Recording, Rolling Replay Buffer, Live FFmpeg Broadcast
// ============================================================================

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/webm',
    'video/mp4',
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

export class ObsOutputController {
  constructor(compositor, audioMixer, onStateChange) {
    this.compositor = compositor;
    this.audio = audioMixer;
    this.onStateChange = onStateChange;

    // Local Browser Recording
    this.recorder = null;
    this.recordChunks = [];
    this.recordStartedAt = 0;
    this.recordPausedMs = 0;
    this.recordPauseAt = 0;
    this.recordBytes = 0;
    this.recording = false;
    this.paused = false;

    // Rolling Replay Buffer
    this.replayRecorder = null;
    this.replayInitChunk = null;
    this.replayRing = []; // { blob, at }
    this.replaySec = 30;
    this.replayActive = false;

    // Live FFmpeg Broadcast (Stream / Local HLS / Server Record)
    this.broadcastRecorder = null;
    this.broadcastSessionId = null;
    this.broadcastMode = null;
    this.broadcastStartedAt = 0;
    this.broadcastBytes = 0;
    this.broadcastQueue = Promise.resolve();
    this.live = false;
  }

  _buildCombinedStream(fps) {
    const videoStream = this.compositor.programCanvas.captureStream(fps);
    const tracks = [...videoStream.getVideoTracks()];
    const audioStream = this.audio.outputStream;
    if (audioStream) tracks.push(...audioStream.getAudioTracks());
    return new MediaStream(tracks);
  }

  getRecordElapsedSec() {
    if (!this.recording) return 0;
    const pausedExtra = this.paused ? (Date.now() - this.recordPauseAt) : 0;
    return Math.max(0, Math.floor((Date.now() - this.recordStartedAt - this.recordPausedMs - pausedExtra) / 1000));
  }

  getLiveElapsedSec() {
    if (!this.live) return 0;
    return Math.max(0, Math.floor((Date.now() - this.broadcastStartedAt) / 1000));
  }

  startRecording(profile) {
    if (this.recording) return;
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder is not supported in this browser.');
    }
    const fps = profile?.video?.fps || 60;
    const kbps = profile?.output?.videoBitrateKbps || 6000;
    const audioKbps = profile?.audio?.bitrateKbps || 192;
    const stream = this._buildCombinedStream(fps);
    const mimeType = pickRecorderMime();

    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: kbps * 1000,
      audioBitsPerSecond: audioKbps * 1000,
    });
    this.recordChunks = [];
    this.recordBytes = 0;
    this.recordStartedAt = Date.now();
    this.recordPausedMs = 0;
    this.recordPauseAt = 0;
    this.recording = true;
    this.paused = false;
    this.recorder = rec;
    this._recordAutoRemux = Boolean(profile?.output?.autoRemuxToMp4);

    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.recordChunks.push(e.data);
        this.recordBytes += e.data.size;
      }
    };
    rec.start(1000);
    this.onStateChange?.();
  }

  togglePauseRecording() {
    if (!this.recording || !this.recorder) return;
    if (this.paused) {
      this.recorder.resume();
      this.recordPausedMs += Date.now() - this.recordPauseAt;
      this.paused = false;
    } else {
      this.recorder.pause();
      this.recordPauseAt = Date.now();
      this.paused = true;
    }
    this.onStateChange?.();
  }

  async stopRecording() {
    if (!this.recording || !this.recorder) return null;
    const rec = this.recorder;
    const autoRemux = this._recordAutoRemux;
    await new Promise((resolve) => {
      rec.onstop = resolve;
      try { rec.stop(); } catch { resolve(); }
    });
    this.recording = false;
    this.paused = false;
    this.recorder = null;
    this.onStateChange?.();

    const blob = new Blob(this.recordChunks, { type: rec.mimeType || 'video/webm' });
    this.recordChunks = [];
    if (!blob.size) return null;

    const ext = (rec.mimeType || '').includes('mp4') ? 'mp4' : 'webm';
    const qs = new URLSearchParams({ ext, kind: 'recording', ...(autoRemux ? { remux: '1' } : {}) });
    const res = await fetch(`/api/studio/obs/recordings/upload?${qs}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'rubicon', 'Content-Type': blob.type || 'video/webm' },
      body: blob,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Could not save recording.');
    return data.recording;
  }

  // ---------- Rolling Replay Buffer ----------

  startReplayBuffer(profile) {
    if (this.replayActive) return;
    if (typeof MediaRecorder === 'undefined') throw new Error('MediaRecorder is unavailable.');
    this.replaySec = clamp(Number(profile?.output?.replayBufferSec ?? 30), 5, 300);
    const fps = profile?.video?.fps || 30;
    const stream = this._buildCombinedStream(fps);
    const mimeType = pickRecorderMime();

    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: (profile?.output?.videoBitrateKbps || 5000) * 1000,
    });
    this.replayInitChunk = null;
    this.replayRing = [];
    this.replayActive = true;
    this.replayRecorder = rec;

    rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const now = Date.now();
      if (!this.replayInitChunk) {
        this.replayInitChunk = e.data;
        return;
      }
      this.replayRing.push({ blob: e.data, at: now });
      const cutoff = now - this.replaySec * 1000;
      while (this.replayRing.length > 2 && this.replayRing[0].at < cutoff) {
        this.replayRing.shift();
      }
    };
    rec.start(1000);
    this.onStateChange?.();
  }

  stopReplayBuffer() {
    if (!this.replayActive) return;
    try { this.replayRecorder?.stop(); } catch {}
    this.replayRecorder = null;
    this.replayActive = false;
    this.replayInitChunk = null;
    this.replayRing = [];
    this.onStateChange?.();
  }

  async saveReplay() {
    if (!this.replayActive || !this.replayInitChunk) {
      throw new Error('Enable the Replay Buffer first and wait 2 seconds.');
    }
    const parts = [this.replayInitChunk, ...this.replayRing.map((r) => r.blob)];
    const mime = this.replayRecorder?.mimeType || 'video/webm';
    const blob = new Blob(parts, { type: mime });
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const res = await fetch(`/api/studio/obs/recordings/upload?ext=${ext}&kind=replay`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'rubicon', 'Content-Type': mime },
      body: blob,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Could not save replay clip.');
    return data.recording;
  }

  // ---------- Live Broadcast via Rubicon FFmpeg Pipeline ----------

  async startLiveBroadcast(profile, { mode = 'stream', localHls = true } = {}) {
    if (this.live) return null;
    if (typeof MediaRecorder === 'undefined') throw new Error('MediaRecorder is not supported in this browser.');

    const startRes = await fetch('/api/studio/obs/broadcast/start', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'rubicon', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, profileId: profile?.id, localHls }),
    });
    const startData = await startRes.json();
    if (!startRes.ok) throw new Error(startData?.error || 'Could not start broadcast encoder.');

    const sid = startData.stats.sessionId;
    const fps = profile?.video?.fps || 30;
    const stream = this._buildCombinedStream(fps);
    const mimeType = pickRecorderMime();
    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: (profile?.output?.videoBitrateKbps || 6000) * 1000,
      audioBitsPerSecond: (profile?.audio?.bitrateKbps || 192) * 1000,
    });

    this.broadcastSessionId = sid;
    this.broadcastMode = mode;
    this.broadcastStartedAt = Date.now();
    this.broadcastBytes = 0;
    this.broadcastRecorder = rec;
    this.broadcastQueue = Promise.resolve();
    this.live = true;

    rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size || !this.live || this.broadcastSessionId !== sid) return;
      const chunk = e.data;
      this.broadcastBytes += chunk.size;
      this.broadcastQueue = this.broadcastQueue.then(async () => {
        if (!this.live || this.broadcastSessionId !== sid) return;
        const buf = await chunk.arrayBuffer();
        const r = await fetch(`/api/studio/obs/broadcast/${encodeURIComponent(sid)}/chunk`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-Requested-With': 'rubicon', 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        if (!r.ok && this.live) {
          const err = await r.json().catch(() => ({}));
          this.onBroadcastError?.(err?.error || 'Broadcast stream interrupted.');
          await this.stopLiveBroadcast().catch(() => {});
        }
      }).catch(() => {});
    };

    rec.start(500);
    this.onStateChange?.();
    return startData.stats;
  }

  async stopLiveBroadcast() {
    if (!this.live && !this.broadcastSessionId) return null;
    const sid = this.broadcastSessionId;
    const rec = this.broadcastRecorder;
    this.live = false;
    this.broadcastRecorder = null;
    this.broadcastSessionId = null;
    if (rec) {
      await new Promise((resolve) => {
        rec.onstop = resolve;
        try { rec.stop(); } catch { resolve(); }
      });
    }
    await this.broadcastQueue.catch(() => {});
    this.onStateChange?.();
    if (!sid) return null;
    const res = await fetch(`/api/studio/obs/broadcast/${encodeURIComponent(sid)}/stop`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'rubicon' },
    });
    return res.json().catch(() => null);
  }

  dispose() {
    if (this.recording) try { this.recorder?.stop(); } catch {}
    if (this.replayActive) this.stopReplayBuffer();
    if (this.live) void this.stopLiveBroadcast();
  }
}
