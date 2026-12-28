import { announce, api, ApiError, fill, clock, episodeCode, h, icon, languageName, store, toast } from './lib.js';
import { chapterList, seekPreview, statsPanel, subtitleStyle } from './playback-tools.js';
import { canGoBack, go } from './nav.js';
import { autoSubtitle } from './subtitle-choice.js';
import { attachHlsMse, supportsMseHls } from './hls.js';
import { createVideoEnhancer, ENHANCE_LABELS, ENHANCE_MODES, supportsWebGL2 } from './enhance.js';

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
  const canMse = (t) => {
    try {
      return typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function' && MediaSource.isTypeSupported(t);
    } catch {
      return false;
    }
  };
  const mp4VideoCandidates = [['h264', 'avc1.640028'], ['hevc', 'hvc1.1.6.L120.90'], ['vp9', 'vp09.00.40.08'], ['av1', 'av01.0.08M.08']];
  const vc = mp4VideoCandidates
    .filter(([, c]) => can(`video/mp4; codecs="${c}"`))
    .map(([n]) => n);
  const mseVc = mp4VideoCandidates
    .filter(([, c]) => canMse(`video/mp4; codecs="${c}"`))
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
    mp4: { vc, mseVc, ac, containers },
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

const MOBILE_MINI_BLOCK = matchMedia('(max-width: 760px), (hover: none) and (pointer: coarse)');

export async function playerView({ params, query, stallMs = STALL_MS, mini: initialMini = false, onMinimize, onExpand, onClose, onPlayItem }) {
  const it = await api(`/api/items/${params[0]}`);
  const duration = it.duration || 0;
  const fallbackPath = it.kind === 'episode' && it.seriesId ? `/series/${it.seriesId}` : `/item/${it.id}`;
  const audioTracks = it.media.audio;
  const defaultAudio = audioTracks.find((a) => a.default) ?? audioTracks[0];
  let subTracks = it.media.subtitles;
  let captionState = it.autoCaptions;
  const canAutoCaption = it.kind === 'movie';
  let lastSubKey = null;
  /** Someone picked subtitles (or Off) for this video, so a change of audio leaves them alone. */
  let subsChosen = false;
  let wantAutoCaption = false;
  let enablingAutoCaptions = false;
  let captionSetupTimer = 0;
  const hasAudio = audioTracks.length > 0;
  const caps = capabilities(hasAudio);
  const initial = defaultTransport(caps, hasAudio);

  const opts = {
    audio: pickAudio(audioTracks, defaultAudio),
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
  let subMaxEnd = [];
  let subKey = null;
  let destroyed = false;
  let loadId = 0;
  let planning = false;
  let awaitingGesture = false;
  let retries = 0;
  let actionFallbacks = 0;
  let expiredRetries = 0;
  let lastReport = 0;
  let wanted = Math.max(0, Number(query.get('t')) || 0);
  let pendingSeek = null;
  let seekTimer = 0;
  let stallTimer = 0;
  let autoplay = store.get('autoplay', true);
  let mini = Boolean(initialMini) && !MOBILE_MINI_BLOCK.matches;
  const canEnhance = supportsWebGL2();
  let enhanceMode = canEnhance ? store.get('videoEnhance', 'off') : 'off';
  if (!ENHANCE_MODES.includes(enhanceMode)) enhanceMode = 'off';

  // ---------- DOM ----------
  const video = h('video', { playsInline: true, preload: 'auto' });
  video.volume = store.get('volume', 1);
  video.muted = store.get('muted', false);
  video.defaultPlaybackRate = video.playbackRate = store.get('speed', 1);
  const subs = h('div.subs', { 'aria-live': 'off' });
  const textStyle = subtitleStyle(subs, () => drawSubs(position()));
  const spinner = h('div.spinner', { role: 'status', 'aria-label': 'Loading' });
  const setSpinnerLabel = (label) => spinner.setAttribute('aria-label', label);
  const flashEl = h('div.p-flash', { 'aria-hidden': 'true' });
  const center = h('div.p-center', spinner, flashEl);
  const errorBox = h('div.player-error', { hidden: true, role: 'alert', 'aria-live': 'assertive' });

  const hasSubMenu = () => Boolean(subTracks.length || captionState || canAutoCaption);
  const ccBtn = hasSubMenu()
    ? h('button.icon-btn.p-cc', { type: 'button', 'aria-label': 'Closed captions', onclick: toggleCaptions }, icon('cc'))
    : null;
  const topCcBtn = hasSubMenu()
    ? h('button.icon-btn.p-top-cc', { type: 'button', 'aria-label': 'Closed captions', onclick: toggleCaptions }, icon('cc'))
    : null;
  const menuBtns = {
    options: h('button.icon-btn.p-options', { type: 'button', 'aria-label': 'Playback options', onclick: () => openMenu('options') }, icon('gear')),
    audio: audioTracks.length > 1 ? h('button.icon-btn', { type: 'button', 'aria-label': 'Audio track', onclick: () => openMenu('audio') }, icon('audio')) : null,
    subs: null,
    quality: h('button.icon-btn', { type: 'button', 'aria-label': 'Quality', onclick: () => openMenu('quality') }, icon('quality')),
  };
  for (const b of Object.values(menuBtns)) {
    b?.setAttribute('aria-haspopup', 'menu');
    b?.setAttribute('aria-expanded', 'false');
  }

  function syncCcBtns() {
    // Forced subtitles are only a few lines, so with them showing the button still offers the full ones.
    const active = Boolean(subKey) && !(isForced(subKey) && !isForced(pickCaptionTrack()?.key));
    const working = Boolean(enablingAutoCaptions || (wantAutoCaption && captionState === 'pending'));
    const label = active
      ? 'Turn off closed captions'
      : working
        ? 'Generating automatic closed captions'
        : subTracks.length
          ? 'Turn on closed captions'
          : 'Enable automatic closed captions';
    for (const b of [ccBtn, topCcBtn]) {
      if (!b) continue;
      b.classList.toggle('active', active || working);
      b.setAttribute('aria-pressed', String(active || working));
      b.setAttribute('aria-label', label);
      b.title = `${label} (c)`;
    }
  }
  syncCcBtns();

  const title = it.kind === 'episode'
    ? h('div.t', h('div.series', [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  ')), h('div.name', it.title))
    : h('div.t', h('div.name', it.title));
  const top = h('div.p-top',
    h('button.icon-btn', { type: 'button', 'aria-label': 'Back', title: 'Back (Esc)', onclick: leave }, icon('back')),
    title,
    topCcBtn,
    menuBtns.options,
  );

  const fillBar = h('div.fill');
  const buf = h('div.buf');
  const knob = h('div.knob');
  const hoverTime = h('div.hover-time', { hidden: true });
  const preview = seekPreview(hoverTime, it.id, duration);
  const seek = h('div.seek', {
    role: 'slider',
    tabIndex: 0,
    'aria-label': 'Seek',
    'aria-valuemin': '0',
    'aria-valuemax': String(Math.floor(duration)),
    'aria-valuenow': '0',
    'aria-valuetext': `0:00 of ${clock(duration)}`,
  }, h('div.track', buf, fillBar), knob, hoverTime);
  let remaining = false;
  const timeLabel = h('button.time', {
    type: 'button', title: 'Show time remaining', 'aria-pressed': 'false',
    onclick() {
      remaining = !remaining;
      timeLabel.title = remaining ? 'Show total duration' : 'Show time remaining';
      timeLabel.setAttribute('aria-pressed', String(remaining));
      syncUi(true);
    },
  }, '0:00 / ' + clock(duration));
  const modeLabel = h('span.p-mode');
  const playBtn = h('button.icon-btn.p-play', { type: 'button', 'aria-label': 'Play', title: 'Play (k)', onclick: togglePlay }, icon('play'));
  const prevBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': it.previous ? `Previous video: ${it.previous.title}` : 'Previous video',
    title: it.previous ? `Previous: ${it.previous.title} (p)` : 'No previous video',
    disabled: !it.previous,
    onclick: () => playItem(it.previous),
  }, icon('prev'));
  const rewBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Back 10 seconds', title: 'Back 10 seconds (j)', onclick: () => skipBy(-10) }, icon('rew10'));
  const fwdBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Forward 10 seconds', title: 'Forward 10 seconds (l)', onclick: () => skipBy(10) }, icon('fwd10'));
  const nextBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': it.next ? `Next video: ${it.next.title}` : 'Next video',
    title: it.next ? `Next: ${it.next.title} (n)` : 'No next video',
    disabled: !it.next,
    onclick: () => playItem(it.next),
  }, icon('next'));
  const muteBtn = h('button.icon-btn', { type: 'button', onclick: () => { video.muted = !video.muted; } }, icon(video.muted ? 'mute' : 'vol'));
  function syncMuteBtn() {
    fill(muteBtn, icon(video.muted ? 'mute' : 'vol'));
    muteBtn.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
    muteBtn.title = video.muted ? 'Unmute (m)' : 'Mute (m)';
  }
  syncMuteBtn();
  const vol = h('input.p-vol', { type: 'range', min: 0, max: 1, step: 0.05, value: video.volume, 'aria-label': 'Volume', title: 'Volume (↑↓)' });
  vol.addEventListener('input', () => {
    video.volume = Number(vol.value);
    video.muted = video.volume === 0;
  });
  const autoplayBtn = h('button.icon-btn.p-autoplay', { type: 'button', onclick: toggleAutoplay });
  function syncAutoplayBtn() {
    fill(autoplayBtn, icon(autoplay ? 'autoplayOn' : 'autoplayOff'));
    autoplayBtn.setAttribute('aria-pressed', String(autoplay));
    autoplayBtn.setAttribute('aria-label', autoplay ? 'Autoplay on' : 'Autoplay off');
    autoplayBtn.title = autoplay ? 'Autoplay: On' : 'Autoplay: Off';
    autoplayBtn.classList.toggle('active', autoplay);
  }
  syncAutoplayBtn();
  const miniBtn = h('button.icon-btn.p-mini-btn', { type: 'button', 'aria-label': 'Mini player', title: 'Mini player (i)', onclick: requestMinimize }, icon('mini'));
  const fsBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Full screen', title: 'Full screen (f)', onclick: toggleFullscreen }, icon('full'));
  for (const b of [muteBtn, autoplayBtn, menuBtns.audio, ccBtn, menuBtns.quality, miniBtn]) b?.classList.add('p-desktop');

  const bottom = h('div.p-bottom',
    seek,
    h('div.p-controls',
      prevBtn,
      rewBtn,
      playBtn,
      fwdBtn,
      nextBtn,
      muteBtn, vol,
      timeLabel,
      h('span.spacer'),
      modeLabel,
      autoplayBtn,
      menuBtns.audio, ccBtn, menuBtns.quality,
      miniBtn,
      fsBtn,
    ),
  );
  const miniProgressFill = h('div.p-mini-fill');
  const miniProgress = h('div.p-mini-progress', { 'aria-hidden': 'true' }, miniProgressFill);
  const miniTitleSub = it.kind === 'episode' ? [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  ') : null;
  const miniTitleBtn = h('button.p-mini-title', { type: 'button', 'aria-label': `Expand ${it.title}`, onclick: requestExpand },
    h('span.p-mini-name', it.title),
    miniTitleSub ? h('span.p-mini-sub', miniTitleSub) : null,
  );
  const miniPlayBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Play', title: 'Play (k)', onclick: togglePlay }, icon('play'));
  const miniNextBtn = it.next
    ? h('button.icon-btn.p-mini-next', { type: 'button', 'aria-label': `Next video: ${it.next.title}`, title: `Next: ${it.next.title} (n)`, onclick: () => playItem(it.next) }, icon('next'))
    : null;
  const miniExpandBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Expand player', title: 'Expand player (i)', onclick: requestExpand }, icon('expand'));
  const miniCloseBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Close mini player', title: 'Close mini player', onclick: requestClose }, icon('close'));
  const miniTime = h('span.p-mini-time');
  const miniBar = h('div.p-mini-bar', miniTitleBtn, miniTime, miniPlayBtn, miniNextBtn, miniExpandBtn, miniCloseBtn);

  const stage = h('div.p-stage', video, subs, center, errorBox);
  const enhancer = canEnhance ? createVideoEnhancer(video, stage) : null;
  if (enhancer && enhanceMode !== 'off') enhancer.setMode(enhanceMode);
  function setEnhanceMode(next) {
    if (!enhancer) return;
    enhanceMode = enhancer.setMode(next);
    store.set('videoEnhance', enhanceMode);
  }
  const menuHost = h('div');
  const upNextHost = h('div');
  const root = h('div.player', {
    class: mini ? 'mini' : undefined,
    role: mini ? 'region' : undefined,
    'aria-label': mini ? `Mini player: ${it.title}` : undefined,
  }, stage, top, bottom, menuHost, upNextHost, miniProgress, miniBar);
  const unlock = h('button.btn.unlock', { type: 'button', hidden: true, onclick: () => lock(false) }, 'Unlock controls');
  root.append(unlock);
  function lock(on) {
    closeMenu();
    top.inert = bottom.inert = on;
    root.classList.toggle('locked', on);
    unlock.hidden = !on;
    if (on) unlock.focus();
    else showControls();
  }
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

  async function load(at, { isFallback = false } = {}) {
    if (!isFallback) actionFallbacks = 0;
    const id = ++loadId;
    planning = true;
    awaitingGesture = false;
    clearStall();
    at = Math.max(0, Math.min(at, Math.max(0, duration - 2)));
    pendingSeek = at;
    spinner.hidden = false;
    setSpinnerLabel('Loading');
    errorBox.hidden = true;

    const codecSet = opts.format === 'webm' && caps.webm ? caps.webm : caps.mp4;
    const vc = opts.transport === 'hls-mse' && opts.noDirect && codecSet.mseVc?.length
      ? codecSet.mseVc
      : opts.transport === 'hls-mse' && codecSet.mseVc?.length
        ? codecSet.vc.filter((c) => c !== 'hevc' || codecSet.mseVc.includes('hevc'))
        : codecSet.vc;
    const body = {
      transport: opts.transport,
      format: opts.format,
      vc,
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
    modeLabel.textContent = describeMode(plan, { active: true });
    setSpinnerLabel(describeMode(plan, { active: true }));

    // HLS can start at an earlier keyframe when the server copies video.
    const hlsStart = plan.copyVideo ? Math.max(0, body.start - offset) : 0;
    if (plan.transport === 'hls-mse') {
      watchForStall(stallBudget(plan));
      hlsController = attachHlsMse(video, plan.url, {
        fallbackMime: plan.mimeType,
        onReady: () => {
          if (destroyed || id !== loadId) return;
          if (hlsStart > video.currentTime) video.currentTime = hlsStart;
          if (video.paused && !awaitingGesture) void attemptPlay(id);
        },
        onError: (info) => {
          if (destroyed || id !== loadId || !errorBox.hidden) return;
          void recover(info);
        },
      });
      if (!hlsStart) void attemptPlay(id);
      return;
    }

    const mediaStart = plan.mode === 'direct' ? at : plan.transport === 'hls-native' ? hlsStart : 0;
    video.onloadedmetadata = mediaStart > 0
      ? () => { if (id === loadId) video.currentTime = mediaStart; }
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

  function clearSeekTimer() {
    clearTimeout(seekTimer);
    seekTimer = 0;
  }

  function flash(content) {
    fill(flashEl, content);
    flashEl.classList.remove('show');
    void flashEl.offsetWidth;
    flashEl.classList.add('show');
  }

  function toggleAutoplay() {
    autoplay = !autoplay;
    store.set('autoplay', autoplay);
    syncAutoplayBtn();
    if (!autoplay && upNextTimer) {
      clearInterval(upNextTimer);
      upNextTimer = 0;
      fill(upNextHost);
    }
  }

  function seekTo(t, { immediate = true } = {}) {
    clearSeekTimer();
    t = Math.max(0, Math.min(t, duration || Infinity));
    if (!plan) return;
    if (plan.mode === 'direct') {
      pendingSeek = null;
      video.currentTime = t;
      syncUi(true);
      return;
    }
    // Inside what has already arrived: seek locally instead of restarting the conversion.
    const rel = t - offset;
    for (let i = 0; i < video.buffered.length; i++) {
      if (rel >= video.buffered.start(i) && rel <= video.buffered.end(i) - 1) {
        pendingSeek = null;
        video.currentTime = rel;
        syncUi(true);
        return;
      }
    }
    // Past the buffer but already converted: move the stream there instead of restarting ffmpeg.
    if (plan.transport === 'hls-mse' && rel >= 0 && hlsController?.seekTo(rel)) {
      pendingSeek = null;
      syncUi(true);
      return;
    }
    pendingSeek = t;
    syncUi(true);
    if (immediate) {
      load(t);
    } else {
      seekTimer = setTimeout(() => {
        seekTimer = 0;
        if (!destroyed && pendingSeek !== null) load(pendingSeek);
      }, 180);
    }
  }

  function skipBy(delta) {
    if (!plan) return;
    flash(h('span.p-flash-text', `${delta > 0 ? '+' : ''}${delta}s`));
    seekTo(position() + delta, { immediate: false });
    kickIdle();
  }

  function togglePlay() {
    if (!plan || !errorBox.hidden) return;
    if (video.paused) {
      awaitingGesture = false;
      if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        setSpinnerLabel('Buffering');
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
    announce(connection ? `Connection lost. ${message}` : `This video will not play. ${message}`, { assertive: true });
    primary.focus({ preventScroll: true });
  }

  video.addEventListener('playing', () => {
    if (planning || !errorBox.hidden) return;
    awaitingGesture = false;
    pendingSeek = null;
    spinner.hidden = true;
    if (plan) modeLabel.textContent = describeMode(plan, { active: false });
    retries = 0;
    expiredRetries = 0;
    actionFallbacks = 0;
    clearStall();
    fill(playBtn, icon('pause'));
    playBtn.setAttribute('aria-label', 'Pause');
    playBtn.title = 'Pause (k)';
    fill(miniPlayBtn, icon('pause'));
    miniPlayBtn.setAttribute('aria-label', 'Pause');
    miniPlayBtn.title = 'Pause (k)';
    startRaf();
    kickIdle();
  });
  video.addEventListener('pause', () => {
    stopRaf();
    fill(playBtn, icon('play'));
    playBtn.setAttribute('aria-label', 'Play');
    playBtn.title = 'Play (k)';
    fill(miniPlayBtn, icon('play'));
    miniPlayBtn.setAttribute('aria-label', 'Play');
    miniPlayBtn.title = 'Play (k)';
    showControls();
    syncUi(true);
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
    setSpinnerLabel(plan && plan.mode === 'transcode' && !plan.copyVideo ? 'Converting video' : 'Buffering');
    spinner.hidden = false;
  });
  video.addEventListener('canplay', () => {
    if (!planning) spinner.hidden = true;
  });
  video.addEventListener('seeked', () => {
    if (planning || !errorBox.hidden) return;
    pendingSeek = null;
    syncUi(true);
    report();
  });
  video.addEventListener('timeupdate', () => syncUi(false));
  video.addEventListener('progress', () => syncUi(false));
  video.addEventListener('volumechange', () => {
    syncMuteBtn();
    vol.value = video.muted ? 0 : video.volume;
    store.set('volume', video.volume);
    store.set('muted', video.muted);
  });
  video.addEventListener('loadedmetadata', () => {
    clearStall();
    syncUi(true);
  });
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
      return load(at, { isFallback: true });
    }

    // Permit at most one automatic fallback per open, seek or track-change action.
    if (actionFallbacks < 1) {
      if (activePlan?.mode === 'direct') {
        actionFallbacks++;
        opts.noDirect = true;
        return load(at, { isFallback: true });
      }
      if (hint?.kind === 'unsupported' && opts.transport === 'hls-mse') {
        actionFallbacks++;
        opts.triedFallbackTransport = true;
        if (caps.canNativeHls) {
          opts.transport = 'hls-native';
          opts.format = 'hls';
        } else {
          opts.transport = 'progressive';
          opts.format = caps.webm && !caps.mp4.vc.includes('h264') ? 'webm' : 'mp4';
        }
        return load(at, { isFallback: true });
      }
      if ((activePlan?.copyVideo || activePlan?.copyAudio) && !opts.force) {
        actionFallbacks++;
        opts.force = true;
        return load(at, { isFallback: true });
      }
      if (opts.transport === 'hls-mse' && !opts.triedFallbackTransport) {
        actionFallbacks++;
        opts.triedFallbackTransport = true;
        if (caps.canNativeHls) {
          opts.transport = 'hls-native';
          opts.format = 'hls';
        } else {
          opts.transport = 'progressive';
          opts.format = 'mp4';
        }
        return load(at, { isFallback: true });
      }
      if (opts.format === 'mp4' && caps.webm) {
        actionFallbacks++;
        opts.transport = 'progressive';
        opts.format = 'webm';
        return load(at, { isFallback: true });
      }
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
    stopRaf();
    const at = position();
    if (!navigator.onLine && duration && at < duration - 5) return connectionLost(at);
    // A converted stream that ends early means ffmpeg stopped; pick up where it left off.
    if (plan?.mode === 'transcode' && duration && at < duration - 5 && retries < 3) {
      retries++;
      return load(at);
    }
    report(duration || at, true);
    if (it.next && autoplay) {
      if (mini) playItem(it.next);
      else showUpNext();
    } else showControls();
  });

  // ---------- Time, seek bar, progress ----------
  let raf = 0;
  let lastSec = -1;
  let lastPct = '';
  let lastBufLeft = '';
  let lastBufWidth = '';
  function syncUi(force = false) {
    const t = position();
    drawSubs(t);
    if (force || !root.classList.contains('idle')) {
      const pct = duration ? Math.min(100, (t / duration) * 100) : 0;
      const pctStr = pct.toFixed(2) + '%';
      if (!seek.classList.contains('dragging') && (force || pctStr !== lastPct)) {
        lastPct = pctStr;
        fillBar.style.width = pctStr;
        knob.style.left = pctStr;
        miniProgressFill.style.width = pctStr;
      }
      const sec = Math.floor(t);
      if (force || sec !== lastSec) {
        lastSec = sec;
        const formatted = clock(t);
        const total = clock(duration);
        timeLabel.textContent = remaining ? '−' + clock(Math.max(0, duration - t)) : `${formatted} / ${total}`;
        miniTime.textContent = formatted;
        seek.setAttribute('aria-valuenow', String(sec));
        seek.setAttribute('aria-valuetext', `${formatted} of ${total}`);
      }
      let end = 0;
      for (let i = 0; i < video.buffered.length; i++) end = Math.max(end, video.buffered.end(i));
      const bufAbs = plan?.mode === 'transcode' ? offset + end : end;
      const startPct = plan?.mode === 'transcode' && duration ? (offset / duration) * 100 : 0;
      const bufLeftStr = startPct.toFixed(2) + '%';
      const bufWidthStr = duration ? Math.max(0, (bufAbs / duration) * 100 - startPct).toFixed(2) + '%' : '0%';
      if (force || bufLeftStr !== lastBufLeft) {
        lastBufLeft = bufLeftStr;
        buf.style.left = bufLeftStr;
      }
      if (force || bufWidthStr !== lastBufWidth) {
        lastBufWidth = bufWidthStr;
        buf.style.width = bufWidthStr;
      }
    }
    if (!video.paused && Date.now() - lastReport > 10000) report();
  }
  let lastTick = 0;
  function needsRaf() {
    // Mini-player progress updates via native timeupdate (~4 Hz), avoiding continuous 60-120 FPS RAF wakeups.
    return !destroyed && !video.paused && !mini && !root.classList.contains('idle');
  }
  function tick(now) {
    raf = 0;
    if (!needsRaf()) return;
    if (now - lastTick >= 100) {
      lastTick = now;
      syncUi(false);
    }
    raf = requestAnimationFrame(tick);
  }
  function startRaf() {
    if (!raf && needsRaf()) raf = requestAnimationFrame(tick);
  }
  function stopRaf() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function report(at = position(), final = false) {
    if (!plan || (!final && at < 10 && !it.position)) return;
    lastReport = Date.now();
    api(`/api/items/${it.id}/progress`, { method: 'POST', body: { position: at, duration }, keepalive: true }).catch(() => {});
  }

  const ratioAt = (e) => {
    const r = seek.getBoundingClientRect();
    return r.width > 0 ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) : 0;
  };
  seek.addEventListener('pointermove', (e) => {
    const dragging = seek.classList.contains('dragging');
    if (!dragging && e.pointerType !== 'mouse') return;
    const ratio = ratioAt(e);
    const pctStr = (ratio * 100).toFixed(2) + '%';
    preview.show(ratio);
    if (dragging) {
      lastPct = pctStr;
      fillBar.style.width = knob.style.left = pctStr;
    }
  });
  seek.addEventListener('pointerleave', () => (hoverTime.hidden = true));
  seek.addEventListener('pointerdown', (e) => {
    seek.setPointerCapture(e.pointerId);
    seek.classList.add('dragging');
    const ratio = ratioAt(e);
    const pctStr = (ratio * 100).toFixed(2) + '%';
    lastPct = pctStr;
    fillBar.style.width = knob.style.left = pctStr;
    preview.show(ratio);
  });
  seek.addEventListener('pointerup', (e) => {
    if (!seek.classList.contains('dragging')) return;
    seek.classList.remove('dragging');
    if (e.pointerType !== 'mouse') hoverTime.hidden = true;
    seekTo(ratioAt(e) * duration, { immediate: true });
  });
  seek.addEventListener('pointercancel', () => {
    if (!seek.classList.contains('dragging')) return;
    seek.classList.remove('dragging');
    hoverTime.hidden = true;
    syncUi(true);
  });
  seek.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -10, ArrowRight: 10, PageDown: -60, PageUp: 60 }[e.key];
    if (step) {
      e.preventDefault();
      e.stopPropagation();
      skipBy(step);
    } else if (e.key === 'Home') seekTo(0, { immediate: true });
    else if (e.key === 'End') seekTo(duration - 5, { immediate: true });
  });

  // ---------- Subtitles ----------
  function isForced(key) {
    return Boolean(subTracks.find((s) => s.key === key)?.forced);
  }

  /** The subtitles to show without being asked, for the audio that is playing. */
  function subtitleForAudio() {
    const audio = audioTracks.find((a) => a.index === opts.audio) ?? defaultAudio;
    return autoSubtitle(subTracks, audio?.language, { language: store.get('subLang', undefined), forced: store.get('subForced', true) });
  }

  function pickCaptionTrack() {
    if (lastSubKey) {
      const remembered = subTracks.find((s) => s.key === lastSubKey);
      if (remembered) return remembered;
    }
    const preferred = store.get('subLang', null);
    if (preferred) {
      const match = subTracks.find((s) => s.kind === 'text' && (s.language ?? 'und') === preferred && !s.forced);
      if (match) return match;
    }
    return subTracks.find((s) => s.key === 'auto')
      ?? subTracks.find((s) => s.kind === 'text' && /^en/i.test(s.language ?? '') && !s.forced)
      ?? subTracks.find((s) => s.kind === 'text' && !s.forced)
      ?? subTracks[0]
      ?? null;
  }

  async function enableAutoCaptions() {
    if (!canAutoCaption || enablingAutoCaptions) return;
    enablingAutoCaptions = true;
    wantAutoCaption = true;
    syncCcBtns();
    try {
      const setup = await api('/api/captions/setup', { method: 'POST' });
      if (destroyed) return;
      if (setup.phase === 'installing') {
        toast(setup.message || 'Installing automatic captions…');
        pollCaptionSetup();
      } else if (setup.phase === 'failed') {
        enablingAutoCaptions = false;
        wantAutoCaption = false;
        syncCcBtns();
        toast(setup.message || 'Could not enable automatic captions.', 'error');
      } else {
        enablingAutoCaptions = false;
        captionState = 'pending';
        syncCcBtns();
        toast('Automatic captions enabled. Generating captions…');
        clearTimeout(captionTimer);
        void refreshCaptions();
      }
    } catch (err) {
      if (destroyed) return;
      enablingAutoCaptions = false;
      wantAutoCaption = false;
      syncCcBtns();
      toast(err.message || 'Could not enable automatic captions.', 'error');
    }
  }

  function pollCaptionSetup() {
    clearTimeout(captionSetupTimer);
    captionSetupTimer = setTimeout(async () => {
      if (destroyed) return;
      try {
        const setup = await api('/api/captions/setup');
        if (destroyed) return;
        if (setup.phase === 'installing') {
          pollCaptionSetup();
        } else if (setup.phase === 'ready' && setup.enabled) {
          enablingAutoCaptions = false;
          captionState = 'pending';
          syncCcBtns();
          toast('Automatic captions installed. Generating captions…');
          clearTimeout(captionTimer);
          void refreshCaptions();
        } else {
          enablingAutoCaptions = false;
          wantAutoCaption = false;
          syncCcBtns();
          toast(setup.message || 'Automatic captions could not be installed.', 'error');
        }
      } catch {
        if (!destroyed) pollCaptionSetup();
      }
    }, 1500);
  }

  function toggleCaptions() {
    const track = pickCaptionTrack();
    if (subKey !== null && (!isForced(subKey) || !track || track.forced)) {
      wantAutoCaption = false;
      if (isForced(subKey)) return void selectSubtitle(null);
      // Full subtitles off: back to the forced ones, if the video has any.
      lastSubKey = subKey;
      subsChosen = true;
      store.set('subLang', null);
      return void selectSubtitle(subtitleForAudio()?.key ?? null, { remember: false });
    }
    if (track) {
      void selectSubtitle(track.key);
      return;
    }
    if (canAutoCaption) {
      if (enablingAutoCaptions || captionState === 'pending') {
        wantAutoCaption = true;
        syncCcBtns();
        toast('Automatic captions are generating…');
      } else {
        void enableAutoCaptions();
      }
    }
  }

  /** `remember` is for a choice someone made. `reload` is false when the caller loads the video next anyway. */
  async function selectSubtitle(key, { remember = true, reload = true } = {}) {
    const track = subTracks.find((s) => s.key === key) ?? null;
    if (track && !track.forced) lastSubKey = track.key;
    if (remember) {
      subsChosen = true;
      // Forced subtitles are remembered apart: choosing them says nothing about wanting full ones in the next video.
      if (track?.forced || (!track && isForced(subKey))) store.set('subForced', Boolean(track));
      else store.set('subLang', track ? track.language ?? 'und' : null);
    }
    const wasBurning = opts.burn;
    subKey = key;
    subCues = [];
    subMaxEnd = [];
    fill(subs, );
    syncCcBtns();
    if (track?.kind === 'bitmap') {
      opts.burn = key;
      if (reload) load(position());
      return;
    }
    if (wasBurning) {
      opts.burn = null;
      if (reload) load(position());
    }
    if (!track) return;
    try {
      const res = await fetch(`/api/items/${it.id}/subtitles/${key}.vtt`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
      const text = await res.text();
      if (subKey === key) {
        subCues = parseVtt(text);
        subMaxEnd = new Array(subCues.length);
        let maxEnd = -Infinity;
        for (let i = 0; i < subCues.length; i++) {
          if (subCues[i].end > maxEnd) maxEnd = subCues[i].end;
          subMaxEnd[i] = maxEnd;
        }
      }
    } catch (err) {
      toast(`Subtitles could not load: ${err.message}`, 'error');
    }
  }

  let lastCueText = '';
  function drawSubs(t) {
    t -= textStyle.offset();
    if (!subCues.length) {
      if (lastCueText) fill(subs, );
      lastCueText = '';
      return;
    }
    // Binary search for the rightmost cue with start <= t, then walk backwards while prefix maxEnd >= t.
    let lo = 0;
    let hi = subCues.length - 1;
    let rightmost = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (subCues[mid].start <= t) {
        rightmost = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const active = [];
    for (let i = rightmost; i >= 0 && subMaxEnd[i] >= t; i--) {
      if (subCues[i].end >= t) active.push(subCues[i]);
    }
    if (active.length > 1) active.reverse();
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
    const back = () => h('button', { type: 'button', role: 'menuitem', onclick: () => openMenu('options') }, 'Back to playback options');
    if (kind === 'speed') {
      heading = 'Playback speed';
      items = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(speed => choice(video.playbackRate === speed, speed + '×', null, () => {
        video.defaultPlaybackRate = video.playbackRate = speed;
        store.set('speed', speed);
      }));
    } else if (kind === 'chapters') {
      heading = 'Chapters';
      const list = h('div');
      items = [back(), list];
      chapterList(list, it.id, at => { closeMenu(); seekTo(at); });
    } else if (kind === 'style') {
      heading = 'Subtitle appearance';
      items = [back(), textStyle.panel()];
    } else if (kind === 'enhance') {
      heading = 'Video enhancement';
      const descriptions = {
        off: 'Show the video untouched',
        cas: 'Contrast-adaptive sharpening on this device',
        fsr: 'Edge-adaptive spatial upscaling + sharpening (FSR)',
        anime: 'Dark-line sharpening and flat-area smoothing',
      };
      items = [
        back(),
        ...ENHANCE_MODES.map((m) => choice(enhanceMode === m, ENHANCE_LABELS[m], descriptions[m], () => setEnhanceMode(m))),
      ];
    } else if (kind === 'stats') {
      heading = 'Playback statistics';
      items = [back(), statsPanel(video, plan, it.media, inspectServerStatus(plan, loadId), { enhanceMode })];
    } else if (kind === 'options') {
      heading = 'Playback options';
      const entry = (label, onclick) => h('button', { type: 'button', role: 'menuitem', onclick }, label);
      const autoTick = h('span.tick', autoplay ? icon('check') : '');
      const autoSub = h('small', autoplay ? 'On' : 'Off');
      const autoItem = h('button', {
        type: 'button',
        role: 'menuitemcheckbox',
        'aria-checked': String(autoplay),
        onclick: () => {
          toggleAutoplay();
          autoItem.setAttribute('aria-checked', String(autoplay));
          fill(autoTick, autoplay ? icon('check') : '');
          autoSub.textContent = autoplay ? 'On' : 'Off';
        },
      }, autoTick, h('span', 'Autoplay', autoSub));
      items = [
        autoItem,
        menuBtns.audio ? entry('Audio track', () => openMenu('audio')) : null,
        hasSubMenu() ? entry('Subtitles', () => openMenu('subs')) : null,
        entry('Quality', () => openMenu('quality')),
        canEnhance ? entry('Video enhancement · ' + ENHANCE_LABELS[enhanceMode], () => openMenu('enhance')) : null,
        entry('Playback speed · ' + video.playbackRate + '×', () => openMenu('speed')),
        entry('Chapters', () => openMenu('chapters')),
        entry('Subtitle appearance', () => openMenu('style')),
        entry('Playback statistics', () => openMenu('stats')),
        entry('Lock controls', () => lock(true)),
        entry(video.muted ? 'Unmute' : 'Mute', () => { video.muted = !video.muted; closeMenu(); }),
      ];
    } else if (kind === 'audio') {
      heading = 'Audio';
      const selectedAudio = opts.audio ?? defaultAudio?.index;
      items = audioTracks.map((a, i) =>
        choice(selectedAudio === a.index, trackLabel(a, i), [a.codec?.toUpperCase(), a.channels ? `${a.channels} ch` : null].filter(Boolean).join(', '), () => {
          if (selectedAudio === a.index) return;
          opts.audio = a.index;
          store.set('audioLang', a.language ?? null);
          const subs = subtitleForAudio()?.key ?? null;
          if (!subsChosen && subs !== subKey) void selectSubtitle(subs, { remember: false, reload: false });
          load(position());
        }));
    } else if (kind === 'subs') {
      heading = 'Subtitles';
      const hasAutoTrack = subTracks.some((s) => s.key === 'auto');
      items = [
        choice(subKey === null, 'Off', null, () => { wantAutoCaption = false; void selectSubtitle(null); }),
        ...subTracks.map((s, i) =>
          choice(subKey === s.key, trackLabel(s, i), [s.forced ? 'Forced' : null, s.external ? 'From file' : null, s.kind === 'bitmap' ? 'Picture-based, converts the video' : null].filter(Boolean).join(', '), () => selectSubtitle(s.key))),
        canAutoCaption && !hasAutoTrack && !captionState && !enablingAutoCaptions
          ? h('button', { type: 'button', role: 'menuitem', onclick: () => { closeMenu(); void enableAutoCaptions(); } },
              h('span.tick', icon('cc')),
              h('span', 'Enable automatic captions', h('small', 'One click to install and generate English captions')))
          : null,
        enablingAutoCaptions
          ? h('p.muted.small', { role: 'status' }, 'Installing automatic captions…')
          : captionState
            ? h('p.muted.small', { role: 'status' }, captionState === 'pending' ? 'Automatic captions are queued or generating' : 'Automatic captions unavailable')
            : null,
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
    if (menuBtns[menuOpen]?.getClientRects().length) return menuBtns[menuOpen];
    if (menuBtns.options.getClientRects().length) return menuBtns.options;
    return menuOpen === 'options' ? menuBtns.quality : menuBtns[menuOpen];
  }
  function syncMenuTriggers() {
    const trigger = menuTrigger();
    for (const b of Object.values(menuBtns)) b?.setAttribute('aria-expanded', String(b === trigger));
  }
  /** Up/Down/Home/End move between choices; Tab leaves the menu and closes it. */
  function menuKeys(e) {
    if (menuOpen === 'style' && e.key === 'Tab') return;
    if (e.target instanceof HTMLInputElement) return;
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
  let upNextTimer = 0;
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
          h('button.btn.primary', { type: 'button', onclick: () => playItem(it.next) }, icon('play'), 'Play now'),
          h('button.btn', { type: 'button', onclick: () => { clearInterval(upNextTimer); upNextTimer = 0; fill(upNextHost); kickIdle(); } }, 'Cancel'),
        ),
        h('div.muted.small', count),
      ),
    );
    upNextHost.querySelector('.btn.primary')?.focus();
    showControls();
    upNextTimer = setInterval(() => {
      left--;
      if (left <= 0) playItem(it.next);
      else draw();
    }, 1000);
  }
  function playItem(target) {
    if (!target) return;
    clearSeekTimer();
    clearInterval(upNextTimer);
    upNextTimer = 0;
    report();
    if (mini && onPlayItem) {
      onPlayItem(target);
      return;
    }
    // Replace this entry, so Back still returns to the page the viewer started from.
    go(`/watch/${target.id}${target.position && !target.watched ? `?t=${Math.floor(target.position)}` : ''}`, { replace: true });
  }

  function setMini(on) {
    const next = Boolean(on) && !MOBILE_MINI_BLOCK.matches;
    if (mini === next) return;
    mini = next;
    root.classList.toggle('mini', mini);
    if (mini) {
      if (menuOpen) closeMenu(false);
      if (upNextTimer) {
        clearInterval(upNextTimer);
        upNextTimer = 0;
        fill(upNextHost);
      }
      if (fullscreenElement()) {
        exitingFs = true;
        exitFullscreen();
      }
      if (videoFs) {
        exitingFs = true;
        video.webkitExitFullscreen?.();
      }
      root.setAttribute('role', 'region');
      root.setAttribute('aria-label', `Mini player: ${it.title}`);
      showControls();
      requestAnimationFrame(() => enhancer?.syncSize());
    } else {
      root.removeAttribute('role');
      root.removeAttribute('aria-label');
      syncUi(true);
      kickIdle();
      requestAnimationFrame(() => enhancer?.syncSize());
    }
  }
  function requestMinimize() {
    if (mini || MOBILE_MINI_BLOCK.matches) return;
    setMini(true);
    if (onMinimize) onMinimize({ fallback: fallbackPath });
  }
  function requestExpand() {
    if (!mini) return;
    if (onExpand) onExpand();
    else setMini(false);
  }
  function requestClose() {
    if (onClose) onClose();
    else {
      cleanup();
      root.remove();
    }
  }

  // ---------- Chrome: idle hiding, full screen, keys ----------
  let idleTimer;
  function showControls() {
    const wasIdle = root.classList.contains('idle');
    root.classList.remove('idle');
    clearTimeout(idleTimer);
    if (wasIdle) syncUi(true);
    startRaf();
  }
  function kickIdle() {
    showControls();
    if (mini) return;
    idleTimer = setTimeout(() => {
      if (!mini && !video.paused && !menuOpen && !upNextTimer && !seek.classList.contains('dragging')) {
        root.classList.add('idle');
        stopRaf();
      }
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
    if (swallow) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (menuOpen && !menuHost.contains(e.target) && !Object.values(menuBtns).some((b) => b?.contains(e.target))) {
      closeMenu(false);
    }
  }, true);
  let tapTimer, tapSide, touched = false;
  video.addEventListener('pointerdown', e => {
    touched = e.pointerType === 'touch';
    if (touched && revealTap && !mini && unlock.hidden) {
      const rect = video.getBoundingClientRect();
      tapSide = (e.clientX - rect.left) / rect.width < 0.5 ? -1 : 1;
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => { tapTimer = null; }, 300);
    }
  });
  video.addEventListener('click', e => {
    if (!unlock.hidden) return;
    if (touched && !mini && !menuOpen && plan) {
      const rect = video.getBoundingClientRect();
      const side = (e.clientX - rect.left) / rect.width < 0.5 ? -1 : 1;
      if (tapTimer && side === tapSide) {
        clearTimeout(tapTimer);
        tapTimer = null;
        skipBy(side * 10);
        return;
      }
      clearTimeout(tapTimer);
      tapSide = side;
      tapTimer = setTimeout(() => { tapTimer = null; if (unlock.hidden && !menuOpen) togglePlay(); }, 280);
      return;
    }
    if (mini) return requestExpand();
    if (menuOpen) return closeMenu();
    if (!plan) return;
    // Brief icon in the middle confirms the click, like a remote's on-screen feedback.
    flash(icon(video.paused ? 'play' : 'pause'));
    togglePlay();
  });
  video.addEventListener('dblclick', () => {
    if (!mini && !touched && unlock.hidden) toggleFullscreen();
  });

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
      if (destroyed || mini || fullscreenElement() || videoFs || document.hidden || video.ended) return;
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
    fsBtn.title = on ? 'Exit full screen (f)' : 'Full screen (f)';
    if (fullscreenElement()) lockLandscape();
    else unlockOrientation();
    const nowFs = !!fullscreenElement();
    if (wasFs && !nowFs && !exitingFs && androidBack) exitedFullscreen(false);
    if (!nowFs) exitingFs = false;
    wasFs = nowFs;
    enhancer?.syncSize();
    requestAnimationFrame(() => enhancer?.syncSize());
  };
  document.addEventListener('fullscreenchange', onFs);
  document.addEventListener('webkitfullscreenchange', onFs);
  const onEnterPip = () => enhancer?.setBypassed(true);
  const onLeavePip = () => enhancer?.setBypassed(videoFs);
  const onWebkitPresMode = () => enhancer?.setBypassed(videoFs || video.webkitPresentationMode === 'picture-in-picture');
  video.addEventListener('enterpictureinpicture', onEnterPip);
  video.addEventListener('leavepictureinpicture', onLeavePip);
  video.addEventListener('webkitpresentationmodechanged', onWebkitPresMode);
  video.addEventListener('webkitbeginfullscreen', () => {
    videoFs = true;
    enhancer?.setBypassed(true);
    onFs();
  });
  video.addEventListener('webkitendfullscreen', () => {
    const asked = exitingFs;
    videoFs = false;
    enhancer?.setBypassed(Boolean(document.pictureInPictureElement || video.webkitPresentationMode === 'picture-in-picture'));
    onFs();
    if (!asked) exitedFullscreen(true);
  });

  const onPageHide = () => {
    report();
    if (!stoppingSession) stopSession(plan);
  };
  window.addEventListener('pagehide', onPageHide);

  const onKey = (e) => {
    if (!unlock.hidden) {
      if (e.key === 'Escape') lock(false);
      return;
    }
    if (e.key !== 'Escape' && e.target instanceof HTMLInputElement && menuHost.contains(e.target)) return;
    if (document.querySelector('dialog.pair:modal')) return;
    const editable = (e.target instanceof HTMLInputElement && e.target.type !== 'range')
      || e.target instanceof HTMLTextAreaElement
      || e.target instanceof HTMLSelectElement
      || e.target?.isContentEditable;
    if (editable) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (mini) {
      if (k === 'i') {
        e.preventDefault();
        requestExpand();
      }
      return;
    }
    if (k === ' ' || k === 'k') {
      if (e.target instanceof HTMLButtonElement && k === ' ') return;
      e.preventDefault();
      togglePlay();
    } else if (k === 'ArrowLeft' || k === 'j') {
      e.preventDefault();
      skipBy(-10);
    } else if (k === 'ArrowRight' || k === 'l') {
      e.preventDefault();
      skipBy(10);
    } else if (k === 'ArrowUp' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      video.volume = Math.min(1, video.volume + 0.1);
      video.muted = false;
    } else if (k === 'ArrowDown' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      video.volume = Math.max(0, video.volume - 0.1);
    } else if (k === 'f') toggleFullscreen();
    else if (k === 'm') video.muted = !video.muted;
    else if (k === 'c' && hasSubMenu()) toggleCaptions();
    else if (k === 'i' && !MOBILE_MINI_BLOCK.matches) {
      e.preventDefault();
      requestMinimize();
      return;
    } else if (k === 'n' && it.next) playItem(it.next);
    else if (k === 'p' && it.previous) playItem(it.previous);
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
    else go(fallbackPath, { replace: true });
  }

  // ---------- Media Session ----------
  // Keep library titles out of Media Session: Chrome (especially on phones) stores them in media history.
  const msActions = ['play', 'pause', 'seekbackward', 'seekforward', 'previoustrack', 'nexttrack'];
  if ('mediaSession' in navigator) {
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({ title: 'Rubicon', artist: 'Rubicon' });
      }
      navigator.mediaSession.setActionHandler('play', () => { if (video.paused) togglePlay(); });
      navigator.mediaSession.setActionHandler('pause', () => { if (!video.paused) togglePlay(); });
      navigator.mediaSession.setActionHandler('seekbackward', (d) => skipBy(-(d?.seekOffset || 10)));
      navigator.mediaSession.setActionHandler('seekforward', (d) => skipBy(d?.seekOffset || 10));
      navigator.mediaSession.setActionHandler('previoustrack', it.previous ? () => playItem(it.previous) : null);
      navigator.mediaSession.setActionHandler('nexttrack', it.next ? () => playItem(it.next) : null);
    } catch {}
  }

  // ---------- Start ----------
  // Before the video loads, because picture subtitles change how it is converted.
  const startSub = subtitleForAudio();
  if (startSub) void selectSubtitle(startSub.key, { remember: false, reload: false });
  syncUi(true);
  load(wanted);
  kickIdle();

  let captionTimer;
  const refreshCaptions = async () => {
    const fresh = await api(`/api/items/${it.id}`, { background: true }).catch(() => null);
    if (destroyed) return;
    if (fresh) {
      const pending = captionState;
      captionState = fresh.autoCaptions;
      subTracks = fresh.media.subtitles;
      const autoReady = subTracks.find((s) => s.key === 'auto');
      if (autoReady && wantAutoCaption && (subKey === null || isForced(subKey))) {
        wantAutoCaption = false;
        void selectSubtitle('auto');
      }
      syncCcBtns();
      if (menuOpen === 'subs' && pending !== captionState) {
        menuOpen = null;
        openMenu('subs');
      }
    }
    if (captionState === 'pending') captionTimer = setTimeout(refreshCaptions, 30000);
  };
  if (captionState === 'pending') captionTimer = setTimeout(refreshCaptions, 30000);

  const cleanup = () => {
    destroyed = true;
    clearTimeout(tapTimer);
    preview.stop();
    clearTimeout(captionTimer);
    clearTimeout(captionSetupTimer);
    clearSeekTimer();
    clearStall();
    controlsSize.disconnect();
    report();
    stopRaf();
    clearTimeout(idleTimer);
    clearInterval(upNextTimer);
    if ('mediaSession' in navigator) {
      for (const action of msActions) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch {}
      }
      try { navigator.mediaSession.metadata = null; } catch {}
    }
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onFs);
    document.removeEventListener('webkitfullscreenchange', onFs);
    video.removeEventListener('enterpictureinpicture', onEnterPip);
    video.removeEventListener('leavepictureinpicture', onLeavePip);
    video.removeEventListener('webkitpresentationmodechanged', onWebkitPresMode);
    document.removeEventListener('visibilitychange', markHidden);
    window.removeEventListener('blur', markBlur);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('pagehide', onPageHide);
    clearTimeout(fsBackTimer);
    if (fullscreenElement()) exitFullscreen();
    if (videoFs) video.webkitExitFullscreen?.();
    unlockOrientation();
    enhancer?.destroy();
    video.pause();
    detachMedia();
    if (!stoppingSession) stopSession(plan);
  };
  return { el: root, cleanup, title: it.title, itemId: it.id, setMini, isMini: () => mini };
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

function pickAudio(tracks, defaultAudio) {
  const lang = store.get('audioLang', null);
  if (!lang || tracks.length < 2) return null;
  const hit = tracks.find((a) => a.language === lang);
  return hit && hit !== defaultAudio ? hit.index : null;
}

function trackLabel(t, i) {
  const lang = languageName(t.language);
  if (lang && t.title && !t.title.toLowerCase().includes(lang.toLowerCase())) return `${lang}: ${t.title}`;
  return t.title || lang || `Track ${i + 1}`;
}

/** Playback path label. `active` is true while the stream is still being prepared. */
function describeMode(plan, { active = false } = {}) {
  if (plan.mode === 'direct') return 'Direct play';
  if (plan.copyVideo && plan.copyAudio) return active ? 'Repackaging' : 'Repackaged';
  if (plan.copyVideo) return active ? 'Converting audio' : 'Converted audio';
  if (plan.reasons?.includes('upscale')) return active ? 'Upscaling' : 'Upscaled';
  return active ? 'Converting video' : 'Converted video';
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
