import { api, ApiError, fill, clock, episodeCode, h, icon, languageName, store, toast } from './lib.js';
import { canGoBack, go } from './app.js';
import { attachHlsMse, supportsMseHls } from './hls.js';

/**
 * A stream that hasn't produced its first frame by now is treated as broken. Some browsers (Apple's engine
 * given a stream it can't use, for one) neither play nor report an error, which would leave the spinner up.
 * Conversions that re-encode the video get longer, since a slow computer can take a while on the first segment.
 */
const STALL_MS = 25_000;

const QUALITIES = [
  [0, 'Original'],
  [1080, '1080p'],
  [720, '720p'],
  [480, '480p'],
  [360, '360p'],
];

/** What this browser can decode and which streaming transport it supports best. */
function capabilities(hasAudio = true) {
  const v = document.createElement('video');
  const can = (t) => {
    try {
      return v.canPlayType(t) !== '';
    } catch {
      return false;
    }
  };
  const vc = [['h264', 'avc1.640028'], ['hevc', 'hvc1.1.6.L120.90'], ['vp9', 'vp09.00.40.08'], ['av1', 'av01.0.08M.08']]
    .filter(([, c]) => can(`video/mp4; codecs="${c}"`))
    .map(([n]) => n);
  const ac = [['aac', 'mp4a.40.2'], ['mp3', 'mp4a.6B'], ['opus', 'opus'], ['flac', 'flac'], ['ac3', 'ac-3'], ['eac3', 'ec-3']]
    .filter(([, c]) => can(`audio/mp4; codecs="${c}"`))
    .map(([n]) => n);
  const containers = ['mp4'];
  if (can('video/webm; codecs="vp9, opus"')) containers.push('webm');
  const webm = can('video/webm; codecs="vp8, opus"') ? {
    vc: [['vp8', 'vp8'], ['vp9', 'vp9'], ['av1', 'av01.0.08M.08']]
      .filter(([, c]) => can(`video/webm; codecs="${c}"`))
      .map(([n]) => n),
    ac: ['opus', 'vorbis'].filter((c) => can(`audio/webm; codecs="${c}"`)),
    containers: ['webm'],
  } : null;

  const isApple = navigator.vendor === 'Apple Computer, Inc.'
    || /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const canNativeHls = can('application/vnd.apple.mpegurl');
  const canMseHls = supportsMseHls(hasAudio);
  return {
    mp4: { vc, ac, containers },
    webm,
    isApple,
    canNativeHls,
    canMseHls,
  };
}

function defaultTransport(caps, hasAudio) {
  const canPlayMp4 = caps.mp4.vc.includes('h264') && (!hasAudio || caps.mp4.ac.includes('aac'));
  // Apple's engine (Safari, and every iPhone/iPad browser) plays native HLS with AirPlay, fullscreen and hardware decode.
  if (caps.isApple && caps.canNativeHls) return { transport: 'hls-native', format: 'hls' };
  // Android Chrome/Firefox, Samsung Internet, and desktop browsers use segmented fMP4-HLS via MediaSource Extensions:
  // resilient to mobile network blips, free of duplicate ffmpeg probe spawns, and exposes real HTTP errors.
  if (caps.canMseHls) return { transport: 'hls-mse', format: 'hls' };
  if (caps.canNativeHls) return { transport: 'hls-native', format: 'hls' };
  if (caps.webm && !canPlayMp4) return { transport: 'progressive', format: 'webm' };
  return { transport: 'progressive', format: 'mp4' };
}

export async function playerView({ params, query, stallMs = STALL_MS }) {
  const it = await api(`/api/items/${params[0]}`);
  const duration = it.duration || 0;
  const audioTracks = it.media.audio;
  const subTracks = it.media.subtitles;
  const hasAudio = audioTracks.length > 0;
  const caps = capabilities(hasAudio);
  const initial = defaultTransport(caps, hasAudio);

  const opts = {
    audio: pickAudio(audioTracks),
    maxHeight: store.get('maxHeight', 0),
    noDirect: false,
    force: false,
    burn: null,
    transport: initial.transport,
    format: initial.format,
    triedFallbackTransport: false,
  };
  let plan = null;
  let stoppingSession = null;
  let hlsController = null;
  let offset = 0;
  let subCues = [];
  let subKey = null;
  let destroyed = false;
  let loadId = 0;
  let planning = false;
  let awaitingGesture = false;
  let retries = 0;
  let expiredRetries = 0;
  let lastReport = 0;
  let wanted = Math.max(0, Number(query.get('t')) || 0);
  let pendingSeek = null;
  let stallTimer = 0;

  // ---------- DOM ----------
  const video = h('video', { playsInline: true, preload: 'auto' });
  video.volume = store.get('volume', 1);
  video.muted = store.get('muted', false);
  const subs = h('div.subs', { 'aria-live': 'off' });
  const spinner = h('div.spinner', { role: 'status', 'aria-label': 'Loading' });
  const flashEl = h('div.p-flash', { 'aria-hidden': 'true' });
  const center = h('div.p-center', spinner, flashEl);
  const errorBox = h('div.player-error', { hidden: true, 'aria-live': 'polite' });

  const title = it.kind === 'episode'
    ? h('div.t', h('div.series', [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  ')), h('div.name', it.title))
    : h('div.t', h('div.name', it.title));
  const top = h('div.p-top',
    h('button.icon-btn', { type: 'button', 'aria-label': 'Back', onclick: leave }, icon('back')),
    title,
  );

  const fillBar = h('div.fill');
  const buf = h('div.buf');
  const knob = h('div.knob');
  const hoverTime = h('div.hover-time', { hidden: true });
  const seek = h('div.seek', { role: 'slider', tabIndex: 0, 'aria-label': 'Seek', 'aria-valuemin': '0', 'aria-valuemax': String(Math.floor(duration)) },
    h('div.track', buf, fillBar), knob, hoverTime);
  const timeLabel = h('span.time', '0:00 / ' + clock(duration));
  const modeLabel = h('span.p-mode');
  const playBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Play', onclick: togglePlay }, icon('play'));
  const muteBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Mute', onclick: () => { video.muted = !video.muted; } }, icon(video.muted ? 'mute' : 'vol'));
  const vol = h('input.p-vol', { type: 'range', min: 0, max: 1, step: 0.05, value: video.volume, 'aria-label': 'Volume' });
  vol.addEventListener('input', () => {
    video.volume = Number(vol.value);
    video.muted = video.volume === 0;
  });
  const fsBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Full screen', onclick: toggleFullscreen }, icon('full'));
  const menuBtns = {
    options: h('button.icon-btn.p-options', { type: 'button', 'aria-label': 'Playback options', onclick: () => openMenu('options') }, icon('gear')),
    audio: audioTracks.length > 1 ? h('button.icon-btn', { type: 'button', 'aria-label': 'Audio track', onclick: () => openMenu('audio') }, icon('audio')) : null,
    subs: subTracks.length ? h('button.icon-btn', { type: 'button', 'aria-label': 'Subtitles', onclick: () => openMenu('subs') }, icon('cc')) : null,
    quality: h('button.icon-btn', { type: 'button', 'aria-label': 'Quality', onclick: () => openMenu('quality') }, icon('quality')),
  };
  for (const b of Object.values(menuBtns)) {
    b?.setAttribute('aria-haspopup', 'menu');
    b?.setAttribute('aria-expanded', 'false');
  }
  for (const b of [muteBtn, menuBtns.audio, menuBtns.subs, menuBtns.quality]) b?.classList.add('p-desktop');
  const nextBtn = it.next
    ? h('button.icon-btn', { type: 'button', 'aria-label': `Next episode: ${it.next.title}`, title: 'Next episode', onclick: () => playNext() }, icon('next'))
    : null;

  const bottom = h('div.p-bottom',
    seek,
    h('div.p-controls',
      playBtn,
      h('button.icon-btn', { type: 'button', 'aria-label': 'Back 10 seconds', onclick: () => seekTo(position() - 10) }, icon('rew')),
      h('button.icon-btn', { type: 'button', 'aria-label': 'Forward 30 seconds', onclick: () => seekTo(position() + 30) }, icon('fwd')),
      nextBtn,
      muteBtn, vol,
      timeLabel,
      h('span.spacer'),
      modeLabel,
      menuBtns.audio, menuBtns.subs, menuBtns.quality, menuBtns.options,
      fsBtn,
    ),
  );
  const menuHost = h('div');
  const upNextHost = h('div');
  const root = h('div.player', video, subs, center, errorBox, top, bottom, menuHost, upNextHost);
  const controlsSize = new ResizeObserver(() => {
    root.style.setProperty('--controls-height', `${bottom.offsetHeight}px`);
    if (menuOpen === 'options' && menuTrigger() === menuBtns.quality) closeMenu();
    else if (menuOpen) syncMenuTriggers();
  });
  controlsSize.observe(bottom);

  // ---------- Playback ----------
  function position() {
    if (pendingSeek !== null) return pendingSeek;
    const t = plan?.mode === 'transcode' ? offset + video.currentTime : video.currentTime;
    return duration ? Math.min(t, duration) : t;
  }

  function detachMedia() {
    if (hlsController) {
      hlsController.destroy();
      hlsController = null;
    }
    video.onloadedmetadata = null;
    video.removeAttribute('src');
    video.load();
  }

  function stopSession(p) {
    if (!p?.stopUrl) return null;
    return api(p.stopUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
  }

  function attemptPlay(id) {
    return video.play().catch((err) => {
      if (id !== loadId || destroyed) return;
      if (err?.name === 'NotAllowedError') {
        // Mobile browsers block playback with sound until a tap. Stop spinning and wait for Play.
        awaitingGesture = true;
        clearStall();
        spinner.hidden = true;
        showControls();
      }
    });
  }

  function stallBudget(p) {
    return p?.copyVideo ? stallMs : stallMs * 3;
  }

  async function load(at) {
    const id = ++loadId;
    planning = true;
    awaitingGesture = false;
    clearStall();
    at = Math.max(0, Math.min(at, Math.max(0, duration - 2)));
    pendingSeek = at;
    spinner.hidden = false;
    errorBox.hidden = true;

    const codecSet = opts.format === 'webm' && caps.webm ? caps.webm : caps.mp4;
    const body = {
      transport: opts.transport,
      format: opts.format,
      vc: codecSet.vc,
      ac: codecSet.ac,
      containers: opts.noDirect ? [] : codecSet.containers,
      maxHeight: opts.maxHeight || 4320,
      start: Number(at.toFixed(2)),
      noDirect: opts.noDirect,
      forceTranscode: opts.force,
    };
    if (opts.audio !== null) body.audio = opts.audio;
    if (opts.burn) body.burn = opts.burn;

    try {
      // Release any previous playback session first so transcode slots are freed before requesting its replacement.
      if (plan?.stopUrl) {
        if (!stoppingSession) {
          detachMedia();
          stoppingSession = stopSession(plan);
        }
        await stoppingSession;
        if (destroyed || id !== loadId) return;
      } else {
        detachMedia();
      }

      const next = await api(`/api/items/${it.id}/play`, { method: 'POST', body });
      if (destroyed || id !== loadId) {
        stopSession(next);
        return;
      }
      plan = next;
      stoppingSession = null;
    } catch (err) {
      if (destroyed || id !== loadId) return;
      planning = false;
      if (err instanceof ApiError && err.status === 401) return;
      if (err instanceof TypeError) return connectionLost(at);
      return fail(err.message, { retryAction: 'retry' });
    }

    planning = false;
    offset = plan.start;
    modeLabel.textContent = describeMode(plan);

    if (plan.transport === 'hls-mse') {
      watchForStall(stallBudget(plan));
      hlsController = attachHlsMse(video, plan.url, {
        fallbackMime: plan.mimeType,
        onReady: () => {
          if (destroyed || id !== loadId) return;
          if (video.paused && !awaitingGesture) void attemptPlay(id);
        },
        onError: (info) => {
          if (destroyed || id !== loadId || !errorBox.hidden) return;
          void recover(info);
        },
      });
      void attemptPlay(id);
      return;
    }

    video.onloadedmetadata = plan.mode === 'direct' && at > 0
      ? () => { if (id === loadId) video.currentTime = at; }
      : null;
    video.src = plan.url;
    watchForStall(stallBudget(plan));
    void attemptPlay(id);
  }

  function clearStall() {
    clearTimeout(stallTimer);
    stallTimer = 0;
  }

  function watchForStall(ms) {
    clearStall();
    const id = loadId;
    stallTimer = setTimeout(() => {
      stallTimer = 0;
      if (destroyed || planning || awaitingGesture || id !== loadId || !errorBox.hidden) return;
      if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return;
      void recover({ kind: 'stall' });
    }, ms);
  }

  function seekTo(t) {
    t = Math.max(0, Math.min(t, duration || Infinity));
    if (!plan) return;
    if (plan.mode === 'direct') {
      video.currentTime = t;
      return;
    }
    // Inside what has already arrived: seek locally instead of restarting the conversion.
    const rel = t - offset;
    for (let i = 0; i < video.buffered.length; i++) {
      if (rel >= video.buffered.start(i) && rel <= video.buffered.end(i) - 1) {
        video.currentTime = rel;
        return;
      }
    }
    load(t);
  }

  function togglePlay() {
    if (!plan || !errorBox.hidden) return;
    if (video.paused) {
      awaitingGesture = false;
      if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        spinner.hidden = false;
        watchForStall(stallBudget(plan));
      }
      video.play().catch((err) => {
        if (destroyed || err?.name === 'AbortError') return;
        if (err?.name === 'NotAllowedError') {
          awaitingGesture = true;
          clearStall();
          spinner.hidden = true;
          showControls();
        }
      });
    } else {
      video.pause();
    }
  }

  function connectionLost(at = position()) {
    pendingSeek = at;
    clearStall();
    if (hlsController) {
      hlsController.destroy();
      hlsController = null;
    }
    video.pause();
    fail('Check that you’re on a network that can reach Rubicon, then resume from your place.', { connection: true });
  }

  function fail(message, { connection = false, retryAction = 'convert' } = {}) {
    clearStall();
    if (hlsController) {
      hlsController.destroy();
      hlsController = null;
    }
    spinner.hidden = true;
    errorBox.hidden = false;
    const primary = connection
      ? h('button.btn.primary', { type: 'button', onclick: () => load(position()) }, 'Reconnect and resume')
      : retryAction === 'retry'
        ? h('button.btn.primary', { type: 'button', onclick: () => load(position()) }, 'Try again')
        : h('button.btn.primary', { type: 'button', onclick: () => { opts.force = true; opts.noDirect = true; load(position()); } }, 'Try converting it');
    fill(errorBox,
      h('div',
        h('h2', connection ? 'Connection lost' : 'This video will not play'),
        h('p.muted', { style: { margin: 0 } }, message),
        h('div.actions',
          primary,
          h('button.btn', { type: 'button', onclick: leave }, 'Go back'),
        ),
      ),
    );
    showControls();
  }

  video.addEventListener('playing', () => {
    if (planning || !errorBox.hidden) return;
    awaitingGesture = false;
    pendingSeek = null;
    spinner.hidden = true;
    retries = 0;
    expiredRetries = 0;
    clearStall();
    fill(playBtn, icon('pause'));
    playBtn.setAttribute('aria-label', 'Pause');
    kickIdle();
  });
  video.addEventListener('pause', () => {
    fill(playBtn, icon('play'));
    playBtn.setAttribute('aria-label', 'Play');
    showControls();
    report();
  });
  function onOffline() {
    if (!planning && errorBox.hidden && !video.paused && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      connectionLost();
    }
  }
  window.addEventListener('offline', onOffline);
  video.addEventListener('waiting', () => {
    if (planning || !errorBox.hidden) return;
    if (!navigator.onLine) return onOffline();
    spinner.hidden = false;
  });
  video.addEventListener('canplay', () => {
    if (!planning) spinner.hidden = true;
  });
  video.addEventListener('seeked', () => {
    if (planning || !errorBox.hidden) return;
    pendingSeek = null;
    report();
  });
  video.addEventListener('volumechange', () => {
    fill(muteBtn, icon(video.muted ? 'mute' : 'vol'));
    vol.value = video.muted ? 0 : video.volume;
    store.set('volume', video.volume);
    store.set('muted', video.muted);
  });
  video.addEventListener('loadedmetadata', clearStall);
  video.addEventListener('error', () => {
    if (destroyed || planning || !errorBox.hidden || !video.getAttribute('src')) return;
    void recover({ kind: 'video-error' });
  });

  async function inspectServerStatus(activePlan, id) {
    if (!activePlan?.statusUrl) return null;
    try {
      const st = await api(activePlan.statusUrl);
      if (destroyed || id !== loadId) return null;
      return st;
    } catch (err) {
      if (destroyed || id !== loadId) return null;
      if (err instanceof ApiError) return { errorStatus: err.status, error: err.message };
      if (err instanceof TypeError) return { networkError: true };
      return null;
    }
  }

  /** The stream failed or never started: inspect server status, try the next transport or codec mode, or explain why. */
  async function recover(hint = null) {
    clearStall();
    const id = loadId;
    const activePlan = plan;
    const at = position();
    if (!navigator.onLine || hint?.kind === 'network' || video.error?.code === MediaError.MEDIA_ERR_NETWORK) {
      return connectionLost(at);
    }

    // Check explicit HTTP errors from MSE or ask the server why a native <video> stream failed.
    let status = hint?.kind === 'http' ? hint.status : null;
    let serverMessage = hint?.kind === 'http' ? hint.message : null;
    if (status === null && activePlan?.statusUrl) {
      const st = await inspectServerStatus(activePlan, id);
      if (destroyed || id !== loadId || !errorBox.hidden) return;
      if (st?.networkError) return connectionLost(at);
      if (st?.errorStatus) status = st.errorStatus;
      if (st?.error) serverMessage = st.error;
    }

    if (status === 401) {
      if (hint?.kind === 'http') window.dispatchEvent(new CustomEvent('rubicon:signed-out'));
      return;
    }
    if (status === 503 || status === 507) {
      return fail(serverMessage || 'The server is busy right now. Try again in a moment.', { retryAction: 'retry' });
    }
    if (status === 404 && expiredRetries < 1) {
      expiredRetries++;
      return load(at);
    }

    if (activePlan?.mode === 'direct') {
      opts.noDirect = true;
      return load(at);
    }
    if (hint?.kind === 'unsupported' && opts.transport === 'hls-mse') {
      opts.triedFallbackTransport = true;
      if (caps.canNativeHls) {
        opts.transport = 'hls-native';
        opts.format = 'hls';
      } else {
        opts.transport = 'progressive';
        opts.format = caps.webm && !caps.mp4.vc.includes('h264') ? 'webm' : 'mp4';
      }
      return load(at);
    }
    if ((activePlan?.copyVideo || activePlan?.copyAudio) && !opts.force) {
      opts.force = true;
      return load(at);
    }
    if (opts.transport === 'hls-mse' && !opts.triedFallbackTransport) {
      opts.triedFallbackTransport = true;
      if (caps.canNativeHls) {
        opts.transport = 'hls-native';
        opts.format = 'hls';
      } else {
        opts.transport = 'progressive';
        opts.format = 'mp4';
      }
      return load(at);
    }
    if (opts.format === 'mp4' && caps.webm) {
      opts.transport = 'progressive';
      opts.format = 'webm';
      return load(at);
    }

    if (serverMessage) {
      return fail(serverMessage, { retryAction: 'retry' });
    }
    fail(opts.format === 'webm'
      ? 'This browser could not play the WebM stream. Check the server log for ffmpeg errors.'
      : 'This browser could not play the converted stream. Check the server log for details, or try a lower quality.', { retryAction: 'retry' });
  }

  video.addEventListener('ended', () => {
    if (destroyed || planning || !errorBox.hidden) return;
    const at = position();
    if (!navigator.onLine && duration && at < duration - 5) return connectionLost(at);
    // A converted stream that ends early means ffmpeg stopped; pick up where it left off.
    if (plan?.mode === 'transcode' && duration && at < duration - 5 && retries < 3) {
      retries++;
      return load(at);
    }
    report(duration || at, true);
    if (it.next) showUpNext();
    else showControls();
  });

  // ---------- Time, seek bar, progress ----------
  let raf = 0;
  const tick = () => {
    const t = position();
    const pct = duration ? Math.min(100, (t / duration) * 100) : 0;
    if (!seek.classList.contains('dragging')) {
      fillBar.style.width = pct + '%';
      knob.style.left = pct + '%';
    }
    timeLabel.textContent = `${clock(t)} / ${clock(duration)}`;
    seek.setAttribute('aria-valuenow', String(Math.floor(t)));
    seek.setAttribute('aria-valuetext', `${clock(t)} of ${clock(duration)}`);
    let end = 0;
    for (let i = 0; i < video.buffered.length; i++) end = Math.max(end, video.buffered.end(i));
    const bufAbs = plan?.mode === 'transcode' ? offset + end : end;
    const startPct = plan?.mode === 'transcode' && duration ? (offset / duration) * 100 : 0;
    buf.style.left = startPct + '%';
    buf.style.width = duration ? Math.max(0, (bufAbs / duration) * 100 - startPct) + '%' : '0';
    drawSubs(t);
    if (!video.paused && Date.now() - lastReport > 10000) report();
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  function report(at = position(), final = false) {
    if (!plan || (!final && at < 10 && !it.position)) return;
    lastReport = Date.now();
    api(`/api/items/${it.id}/progress`, { method: 'POST', body: { position: at, duration }, keepalive: true }).catch(() => {});
  }

  const ratioAt = (e) => {
    const r = seek.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  seek.addEventListener('pointermove', (e) => {
    hoverTime.hidden = false;
    hoverTime.style.left = ratioAt(e) * 100 + '%';
    hoverTime.textContent = clock(ratioAt(e) * duration);
    if (seek.classList.contains('dragging')) {
      fillBar.style.width = knob.style.left = ratioAt(e) * 100 + '%';
    }
  });
  seek.addEventListener('pointerleave', () => (hoverTime.hidden = true));
  seek.addEventListener('pointerdown', (e) => {
    seek.setPointerCapture(e.pointerId);
    seek.classList.add('dragging');
    fillBar.style.width = knob.style.left = ratioAt(e) * 100 + '%';
  });
  seek.addEventListener('pointerup', (e) => {
    if (!seek.classList.contains('dragging')) return;
    seek.classList.remove('dragging');
    seekTo(ratioAt(e) * duration);
  });
  seek.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -10, ArrowRight: 10, PageDown: -60, PageUp: 60 }[e.key];
    if (step) {
      e.preventDefault();
      e.stopPropagation();
      seekTo(position() + step);
    } else if (e.key === 'Home') seekTo(0);
    else if (e.key === 'End') seekTo(duration - 5);
  });

  // ---------- Subtitles ----------
  async function selectSubtitle(key) {
    const track = subTracks.find((s) => s.key === key) ?? null;
    store.set('subLang', track ? track.language ?? 'und' : null);
    const wasBurning = opts.burn;
    subKey = key;
    subCues = [];
    fill(subs, );
    if (track?.kind === 'bitmap') {
      opts.burn = key;
      load(position());
      return;
    }
    if (wasBurning) {
      opts.burn = null;
      load(position());
    }
    if (!track) return;
    try {
      const res = await fetch(`/api/items/${it.id}/subtitles/${key}.vtt`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
      const text = await res.text();
      if (subKey === key) subCues = parseVtt(text);
    } catch (err) {
      toast(`Subtitles could not load: ${err.message}`, 'error');
    }
  }

  let lastCueText = '';
  function drawSubs(t) {
    if (!subCues.length) {
      if (lastCueText) fill(subs, );
      lastCueText = '';
      return;
    }
    const active = subCues.filter((c) => t >= c.start && t <= c.end);
    const key = active.map((c) => c.text).join('\n');
    if (key === lastCueText) return;
    lastCueText = key;
    fill(subs, ...active.map((c) => cueElement(c.text)));
  }

  // ---------- Menus ----------
  let menuOpen = null;
  function openMenu(kind) {
    if (menuOpen === kind) return closeMenu();
    menuOpen = kind;
    const choice = (selected, label, sub, onPick) =>
      h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(selected), onclick: () => { closeMenu(); onPick(); } },
        h('span.tick', selected ? icon('check') : ''),
        h('span', label, sub ? h('small', sub) : null));
    let items = [];
    let heading = '';
    if (kind === 'options') {
      heading = 'Playback options';
      const entry = (label, onclick) => h('button', { type: 'button', role: 'menuitem', onclick }, label);
      items = [
        menuBtns.audio ? entry('Audio track', () => openMenu('audio')) : null,
        menuBtns.subs ? entry('Subtitles', () => openMenu('subs')) : null,
        entry('Quality', () => openMenu('quality')),
        entry(video.muted ? 'Unmute' : 'Mute', () => { video.muted = !video.muted; closeMenu(); }),
      ];
    } else if (kind === 'audio') {
      heading = 'Audio';
      items = audioTracks.map((a, i) =>
        choice(opts.audio === a.index || (opts.audio === null && i === 0), trackLabel(a, i), [a.codec?.toUpperCase(), a.channels ? `${a.channels} ch` : null].filter(Boolean).join(', '), () => {
          opts.audio = a.index;
          store.set('audioLang', a.language ?? null);
          load(position());
        }));
    } else if (kind === 'subs') {
      heading = 'Subtitles';
      items = [
        choice(subKey === null, 'Off', null, () => selectSubtitle(null)),
        ...subTracks.map((s, i) =>
          choice(subKey === s.key, trackLabel(s, i), [s.forced ? 'Forced' : null, s.external ? 'From file' : null, s.kind === 'bitmap' ? 'Picture-based, converts the video' : null].filter(Boolean).join(', '), () => selectSubtitle(s.key))),
      ];
    } else {
      heading = 'Quality';
      const srcH = it.media.video?.height ?? 0;
      items = QUALITIES.filter(([q]) => q === 0 || q < srcH).map(([q, label]) =>
        choice(opts.maxHeight === q, label, q === 0 ? 'Plays the file as it is when possible' : 'Converts to a smaller stream', () => {
          opts.maxHeight = q;
          store.set('maxHeight', q);
          load(position());
        }));
    }
    const menu = h('div.menu', { role: 'menu', 'aria-label': heading, onkeydown: menuKeys }, h('h3', { 'aria-hidden': 'true' }, heading), items);
    fill(menuHost, menu);
    syncMenuTriggers();
    (menu.querySelector('button[aria-checked="true"]') ?? menu.querySelector('button'))?.focus();
    showControls();
  }
  function menuTrigger() {
    if (!menuOpen) return null;
    if (menuBtns.options.getClientRects().length) return menuBtns.options;
    return menuOpen === 'options' ? menuBtns.quality : menuBtns[menuOpen];
  }
  function syncMenuTriggers() {
    const trigger = menuTrigger();
    for (const b of Object.values(menuBtns)) b?.setAttribute('aria-expanded', String(b === trigger));
  }
  /** Up/Down/Home/End move between choices; Tab leaves the menu and closes it. */
  function menuKeys(e) {
    const items = [...menuHost.querySelectorAll('.menu button')];
    const i = items.indexOf(document.activeElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      e.stopPropagation();
      items[(to + items.length) % items.length]?.focus();
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  }
  function closeMenu(restoreFocus = true) {
    const trigger = menuTrigger();
    const hadFocus = menuHost.contains(document.activeElement);
    menuOpen = null;
    syncMenuTriggers();
    fill(menuHost);
    if (restoreFocus && hadFocus) trigger?.focus({ preventScroll: true });
    kickIdle();
  }

  // ---------- Up next ----------
  let upNextTimer;
  function showUpNext() {
    const n = it.next;
    let left = 10;
    const count = h('span');
    const draw = () => (count.textContent = `Starts in ${left} s`);
    draw();
    fill(upNextHost,
      h('div.up-next', { role: 'dialog', 'aria-label': 'Up next' },
        h('div.muted.small', 'Up next'),
        h('div', { style: { fontWeight: 600 } }, [episodeCode(n), n.title].filter(Boolean).join('  ')),
        h('div.actions',
          h('button.btn.primary', { type: 'button', onclick: playNext }, icon('play'), 'Play now'),
          h('button.btn', { type: 'button', onclick: () => { clearInterval(upNextTimer); fill(upNextHost, ); } }, 'Cancel'),
        ),
        h('div.muted.small', count),
      ),
    );
    upNextHost.querySelector('.btn.primary')?.focus();
    showControls();
    upNextTimer = setInterval(() => {
      left--;
      if (left <= 0) playNext();
      else draw();
    }, 1000);
  }
  function playNext() {
    clearInterval(upNextTimer);
    report();
    // Replace this entry, so Back still returns to the page the viewer started from.
    go(`/watch/${it.next.id}${it.next.position && !it.next.watched ? `?t=${Math.floor(it.next.position)}` : ''}`, { replace: true });
  }

  // ---------- Chrome: idle hiding, full screen, keys ----------
  let idleTimer;
  function showControls() {
    root.classList.remove('idle');
    clearTimeout(idleTimer);
  }
  function kickIdle() {
    showControls();
    idleTimer = setTimeout(() => {
      if (!video.paused && !menuOpen && !seek.classList.contains('dragging')) root.classList.add('idle');
    }, 3000);
  }
  root.addEventListener('pointermove', kickIdle);
  root.addEventListener('touchstart', kickIdle, { passive: true });
  // Hidden controls can't be seen on a touch screen, so the first tap only brings them back. It must not
  // pause the video or press an invisible button. Taps while the controls show go through untouched.
  let revealTap = false;
  root.addEventListener('pointerdown', (e) => {
    revealTap = e.pointerType !== 'mouse' && root.classList.contains('idle');
  }, true);
  root.addEventListener('click', (e) => {
    const swallow = revealTap && e.detail > 0;
    revealTap = false;
    if (!swallow) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  video.addEventListener('click', () => {
    if (menuOpen) return closeMenu();
    if (!plan) return;
    // Brief icon in the middle confirms the click, like a remote's on-screen feedback.
    fill(flashEl, icon(video.paused ? 'play' : 'pause'));
    flashEl.classList.remove('show');
    void flashEl.offsetWidth;
    flashEl.classList.add('show');
    togglePlay();
  });
  video.addEventListener('dblclick', toggleFullscreen);

  // Full screen. The whole player goes full screen where the browser allows it, so the controls and
  // subtitles come along. iPhone Safari only lets a <video> go full screen, in the system player.
  let videoFs = false;
  /**
   * Runs straight from the click, tap or key press, with nothing awaited first: browsers only allow full
   * screen while handling a user gesture.
   */
  function toggleFullscreen() {
    if (fullscreenElement()) {
      exitingFs = true;
      return exitFullscreen();
    }
    if (videoFs) {
      exitingFs = true;
      return video.webkitExitFullscreen?.();
    }
    if (!root.requestFullscreen && !root.webkitRequestFullscreen) return videoFullscreen(true);
    let request;
    try {
      // Older Safari has only the prefixed method, which returns nothing rather than a promise.
      request = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen();
    } catch (err) {
      request = Promise.reject(err);
    }
    Promise.resolve(request).catch(() => videoFullscreen(false));
  }
  function videoFullscreen(explain) {
    try {
      if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else if (explain) toast('Full screen is not available in this browser.', 'error');
    } catch {
      // Not ready yet (no video data loaded), or refused. Nothing changes.
    }
  }
  // Phones turn to landscape for a landscape video. Only supported on some browsers, and only in full screen.
  let orientationLocked = false;
  function lockLandscape() {
    if (orientationLocked || !matchMedia('(pointer: coarse)').matches) return;
    if (video.videoWidth && video.videoHeight > video.videoWidth) return;
    try {
      screen.orientation?.lock?.('landscape').then(() => {
        orientationLocked = true;
        if (!fullscreenElement()) unlockOrientation();
      }, () => {});
    } catch {}
  }
  function unlockOrientation() {
    if (!orientationLocked) return;
    orientationLocked = false;
    try {
      screen.orientation?.unlock?.();
    } catch {}
  }
  // Leaving full screen is how a phone viewer says "back", so it goes straight to the page they came from
  // instead of stopping at the windowed player first.
  const androidBack = /Android/i.test(navigator.userAgent);
  let exitingFs = false;
  let hiddenAt = -Infinity;
  let blurAt = -Infinity;
  const markHidden = () => {
    if (document.hidden) hiddenAt = performance.now();
  };
  const markBlur = () => {
    blurAt = performance.now();
  };
  document.addEventListener('visibilitychange', markHidden);
  window.addEventListener('blur', markBlur);
  let fsBackTimer = 0;
  let wasFs = false;
  function exitedFullscreen(native) {
    const exitAt = performance.now();
    clearTimeout(fsBackTimer);
    // Wait a moment: the browser may report the page hidden, unfocused or in picture-in-picture just after
    // it leaves full screen.
    fsBackTimer = setTimeout(() => {
      if (destroyed || fullscreenElement() || videoFs || document.hidden || video.ended) return;
      if (document.pictureInPictureElement || video.webkitPresentationMode === 'picture-in-picture') return;
      if (hiddenAt > exitAt - 1000) return;
      // The iPhone system player takes focus while it's open, so focus only says something on Android.
      if (!native && (!document.hasFocus() || blurAt > exitAt - 1000)) return;
      leave();
    }, 300);
  }
  const onFs = () => {
    const on = !!fullscreenElement() || videoFs;
    fill(fsBtn, icon(on ? 'exitfull' : 'full'));
    fsBtn.setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
    if (fullscreenElement()) lockLandscape();
    else unlockOrientation();
    const nowFs = !!fullscreenElement();
    if (wasFs && !nowFs && !exitingFs && androidBack) exitedFullscreen(false);
    if (!nowFs) exitingFs = false;
    wasFs = nowFs;
  };
  document.addEventListener('fullscreenchange', onFs);
  document.addEventListener('webkitfullscreenchange', onFs);
  video.addEventListener('webkitbeginfullscreen', () => {
    videoFs = true;
    onFs();
  });
  video.addEventListener('webkitendfullscreen', () => {
    const asked = exitingFs;
    videoFs = false;
    onFs();
    if (!asked) exitedFullscreen(true);
  });

  const onPageHide = () => {
    report();
    if (!stoppingSession) stopSession(plan);
  };
  window.addEventListener('pagehide', onPageHide);

  const onKey = (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (k === ' ' || k === 'k') {
      if (e.target instanceof HTMLButtonElement && k === ' ') return;
      e.preventDefault();
      togglePlay();
    } else if (k === 'ArrowLeft' || k === 'j') {
      e.preventDefault();
      seekTo(position() - 10);
    } else if (k === 'ArrowRight' || k === 'l') {
      e.preventDefault();
      seekTo(position() + (k === 'l' ? 30 : 10));
    } else if (k === 'ArrowUp' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      video.volume = Math.min(1, video.volume + 0.1);
      video.muted = false;
    } else if (k === 'ArrowDown' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      video.volume = Math.max(0, video.volume - 0.1);
    } else if (k === 'f') toggleFullscreen();
    else if (k === 'm') video.muted = !video.muted;
    else if (k === 'n' && it.next) playNext();
    else if (k === 'Escape') {
      if (menuOpen) closeMenu();
      else if (!fullscreenElement()) leave();
      return;
    } else return;
    kickIdle();
  };
  document.addEventListener('keydown', onKey);

  // Back returns to the page the viewer came from, the same way the browser's or phone's back button does.
  // Opened from a link or bookmark straight to the player, it goes to the title's page instead of leaving
  // the app. Leaving runs cleanup, which saves progress, stops the stream and leaves full screen.
  let leaving = false;
  function leave() {
    if (leaving) return;
    leaving = true;
    if (canGoBack()) history.back();
    else go(it.kind === 'episode' && it.seriesId ? `/series/${it.seriesId}` : `/item/${it.id}`, { replace: true });
  }

  // ---------- Start ----------
  const preferredSub = store.get('subLang', null);
  const autoSub = preferredSub ? subTracks.find((s) => s.kind === 'text' && (s.language ?? 'und') === preferredSub && !s.forced) : null;
  load(wanted);
  if (autoSub) selectSubtitle(autoSub.key);
  kickIdle();

  const cleanup = () => {
    destroyed = true;
    clearStall();
    controlsSize.disconnect();
    report();
    cancelAnimationFrame(raf);
    clearTimeout(idleTimer);
    clearInterval(upNextTimer);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onFs);
    document.removeEventListener('webkitfullscreenchange', onFs);
    document.removeEventListener('visibilitychange', markHidden);
    window.removeEventListener('blur', markBlur);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('pagehide', onPageHide);
    clearTimeout(fsBackTimer);
    if (fullscreenElement()) exitFullscreen();
    if (videoFs) video.webkitExitFullscreen?.();
    unlockOrientation();
    video.pause();
    detachMedia();
    if (!stoppingSession) stopSession(plan);
  };
  return { el: root, cleanup, title: it.title };
}

function fullscreenElement() {
  return document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
}

function exitFullscreen() {
  try {
    const done = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen?.();
    Promise.resolve(done).catch(() => {});
  } catch {}
}

function pickAudio(tracks) {
  const lang = store.get('audioLang', null);
  if (!lang || tracks.length < 2) return null;
  const hit = tracks.find((a) => a.language === lang);
  return hit && hit !== (tracks.find((a) => a.default) ?? tracks[0]) ? hit.index : null;
}

function trackLabel(t, i) {
  const lang = languageName(t.language);
  if (lang && t.title && !t.title.toLowerCase().includes(lang.toLowerCase())) return `${lang}: ${t.title}`;
  return t.title || lang || `Track ${i + 1}`;
}

function describeMode(plan) {
  if (plan.mode === 'direct') return 'Direct play';
  if (plan.copyVideo && plan.copyAudio) return 'Repackaging';
  if (plan.copyVideo) return 'Converting audio';
  return 'Converting video';
}

// ---------- WebVTT ----------
function parseTime(s) {
  const p = s.trim().replace(',', '.').split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

export function parseVtt(text) {
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = parseTime(a);
    const end = parseTime(b.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).join('\n').trim();
    if (body && Number.isFinite(start) && Number.isFinite(end)) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

/** Render cue text, keeping only <i>, <b> and <u>. Everything else is shown as plain text. */
function cueElement(text) {
  const span = document.createElement('span');
  const clean = text.replace(/\{\\[^}]*\}/g, '').replace(/<(?!\/?[ibu]>)[^>]*>/g, '');
  let node = span;
  const stack = [span];
  for (const part of clean.split(/(<\/?[ibu]>)/)) {
    const m = /^<(\/?)([ibu])>$/.exec(part);
    if (!m) {
      node.append(part);
    } else if (!m[1]) {
      const child = document.createElement(m[2]);
      node.append(child);
      stack.push(child);
      node = child;
    } else if (stack.length > 1) {
      stack.pop();
      node = stack[stack.length - 1];
    }
  }
  return span;
}
