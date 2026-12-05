import { api, ApiError, bytes, clock, episodeCode, fill, h, icon, languageName, resolutionLabel, runtime, store, toast } from './lib.js';
import { canGoBack, go } from './app.js';
import { attachHlsMse, supportsMseHls } from './hls.js';

/**
 * A stream that hasn't produced its first frame by now is treated as broken. Some browsers (Apple's engine
 * given a stream it can't use, for one) neither play nor report an error, which would leave the spinner up.
 * Conversions that re-encode the video get longer, since a slow computer can take a while on the first segment.
 */
const STALL_MS = 25_000;
const HEARTBEAT_MS = 4 * 60_000;

const QUALITIES = [
  [0, 'Original'],
  [1080, '1080p'],
  [720, '720p'],
  [480, '480p'],
  [360, '360p'],
];

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SLEEP_OPTIONS = [
  [0, 'Off'],
  [15, '15 minutes'],
  [30, '30 minutes'],
  [45, '45 minutes'],
  [60, '60 minutes'],
  [-1, 'End of video'],
];

/** Active in-app YouTube miniplayer controller when the user minimizes playback to browse. */
let activeMini = null;

export function hasMiniplayer() {
  return !!activeMini;
}

export function isMiniplayerActive() {
  return !!activeMini?.isMinimized?.();
}

export function activeMiniplayerId() {
  return activeMini ? String(activeMini.itemId) : null;
}

export function closeMiniplayer() {
  if (!activeMini) return;
  const mini = activeMini;
  activeMini = null;
  mini.destroy();
}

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
  // Android Chrome/Firefox, Samsung Internet, and desktop browsers use segmented fMP4-HLS via MediaSource Extensions.
  if (caps.canMseHls) return { transport: 'hls-mse', format: 'hls' };
  if (caps.canNativeHls) return { transport: 'hls-native', format: 'hls' };
  if (caps.webm && !canPlayMp4) return { transport: 'progressive', format: 'webm' };
  return { transport: 'progressive', format: 'mp4' };
}

export async function playerView({ params, query, stallMs = STALL_MS }) {
  // If this exact item is already playing in the miniplayer, expand it seamlessly with zero reload.
  if (activeMini && String(activeMini.itemId) === String(params[0])) {
    const resuming = activeMini;
    activeMini = null;
    return resuming.restore();
  }
  if (activeMini) closeMiniplayer();

  const it = await api(`/api/items/${params[0]}`);
  const duration = it.duration || 0;
  const audioTracks = it.media?.audio ?? [];
  const subTracks = it.media?.subtitles ?? [];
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
  let minimized = false;
  let loadId = 0;
  let planning = false;
  let awaitingGesture = false;
  let retries = 0;
  let expiredRetries = 0;
  let lastReport = 0;
  let wanted = Math.max(0, Number(query.get('t')) || 0);
  let pendingSeek = null;
  let seekTimer = 0;
  let stallTimer = 0;
  let midStallTimer = 0;
  let midStallNudged = false;
  let heartbeatTimer = 0;
  let playbackResetTimer = 0;

  let autoplay = store.get('autoplay', true);
  let playbackRate = SPEEDS.includes(store.get('playbackRate', 1)) ? store.get('playbackRate', 1) : 1;
  let looping = store.get('loop', false);
  let ambientOn = store.get('ambient', true);
  let theaterOn = store.get('theater', false);
  let showRemaining = store.get('showRemaining', false);
  let fillCrop = false;
  let screenLocked = false;
  let statsVisible = false;
  let statsTimer = 0;
  let sleepMode = 0; // 0 = off, >0 = minutes, -1 = end of video
  let sleepEndAt = 0;
  let sleepTimer = 0;
  let watchedState = !!it.watched;

  // ---------- Video & Stage DOM ----------
  const video = h('video', { playsInline: true, preload: 'auto' });
  video.volume = store.get('volume', 1);
  video.muted = store.get('muted', false);
  video.playbackRate = playbackRate;
  video.loop = looping;

  const subs = h('div.subs', { 'aria-live': 'off' });
  const spinner = h('div.spinner', { role: 'status', 'aria-label': 'Loading' });
  const flashEl = h('div.p-flash', { 'aria-hidden': 'true' });
  const center = h('div.p-center', spinner, flashEl);
  const errorBox = h('div.player-error', { hidden: true, 'aria-live': 'polite' });

  // YouTube Mobile gesture overlays: double-tap side ripples, 2x hold pill, zoom pill, lock overlay, stats.
  const rippleLeft = h('div.p-ripple.left', { 'aria-hidden': 'true' });
  const rippleRight = h('div.p-ripple.right', { 'aria-hidden': 'true' });
  const speedBadge = h('div.p-pill-badge.speed-2x', { hidden: true, 'aria-live': 'polite' }, '2x »');
  const statusPill = h('div.p-pill-badge.status-pill', { hidden: true, 'aria-live': 'polite' });
  const statsOverlay = h('div.p-stats', { hidden: true });
  const unlockBtn = h('button.p-unlock-btn', {
    type: 'button',
    'aria-label': 'Unlock screen',
    onclick: (e) => {
      e.stopPropagation();
      setScreenLocked(false);
    },
  }, icon('unlock'), 'Screen locked  Tap to unlock');
  const lockOverlay = h('div.p-lock-overlay', { hidden: true }, unlockBtn);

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

  const miniBtn = h('button.icon-btn.p-minimize', {
    type: 'button',
    'aria-label': 'Miniplayer',
    title: 'Miniplayer (i)',
    onclick: minimizeToMiniplayer,
  }, icon('minimize'));

  const title = it.kind === 'episode'
    ? h('div.t', h('div.series', [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  ')), h('div.name', it.title))
    : h('div.t', h('div.name', it.title));
  const top = h('div.p-top',
    h('button.icon-btn', { type: 'button', 'aria-label': 'Back', onclick: leave }, icon('back')),
    miniBtn,
    title,
    menuBtns.options,
  );

  const fillBar = h('div.fill');
  const buf = h('div.buf');
  const knob = h('div.knob');
  const hoverTime = h('div.hover-time', { hidden: true });
  const seek = h('div.seek', { role: 'slider', tabIndex: 0, 'aria-label': 'Seek', 'aria-valuemin': '0', 'aria-valuemax': String(Math.floor(duration)) },
    h('div.track', buf, fillBar), knob, hoverTime);
  const timeLabel = h('button.time', {
    type: 'button',
    title: 'Click to toggle remaining time',
    onclick: () => {
      showRemaining = !showRemaining;
      store.set('showRemaining', showRemaining);
      syncUi(true);
    },
  }, '0:00 / ' + clock(duration));
  const modeLabel = h('span.p-mode');
  const playBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Play', onclick: togglePlay }, icon('play'));
  const prevBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': it.previous ? `Previous video: ${it.previous.title}` : 'Previous video',
    title: it.previous ? `Previous: ${it.previous.title}` : 'No previous video',
    disabled: !it.previous,
    onclick: () => playItem(it.previous),
  }, icon('prev'));
  const rewBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Back 10 seconds', title: 'Back 10 seconds', onclick: () => skipBy(-10) }, icon('rew10'));
  const fwdBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Forward 10 seconds', title: 'Forward 10 seconds', onclick: () => skipBy(10) }, icon('fwd10'));
  const nextBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': it.next ? `Next video: ${it.next.title}` : 'Next video',
    title: it.next ? `Next: ${it.next.title}` : 'No next video',
    disabled: !it.next,
    onclick: () => playItem(it.next),
  }, icon('next'));
  const muteBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Mute', onclick: () => { video.muted = !video.muted; } }, icon(video.muted ? 'mute' : 'vol'));
  const vol = h('input.p-vol', { type: 'range', min: 0, max: 1, step: 0.05, value: video.volume, 'aria-label': 'Volume' });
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

  const pipBtn = h('button.icon-btn.p-pip', {
    type: 'button',
    'aria-label': 'Picture in picture',
    title: 'Picture in picture (i)',
    onclick: togglePiP,
  }, icon('pip'));
  const speedBtn = h('button.icon-btn.p-speed-btn', {
    type: 'button',
    'aria-label': 'Playback speed',
    title: 'Playback speed (< / >)',
    onclick: () => openMenu('speed'),
  }, icon('speed'));
  const theaterBtn = h('button.icon-btn.p-theater', {
    type: 'button',
    'aria-label': 'Theater mode',
    title: 'Theater mode (t)',
    'aria-pressed': String(theaterOn),
    onclick: toggleTheater,
  }, icon('theater'));
  const fsBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Full screen', onclick: toggleFullscreen }, icon('full'));

  for (const b of [muteBtn, autoplayBtn, speedBtn, menuBtns.audio, menuBtns.subs, menuBtns.quality, pipBtn, theaterBtn]) {
    b?.classList.add('p-desktop');
  }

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
      speedBtn,
      menuBtns.audio, menuBtns.subs, menuBtns.quality,
      pipBtn,
      theaterBtn,
      fsBtn,
    ),
  );
  const menuHost = h('div');
  const upNextHost = h('div');
  const root = h('div.player',
    video, subs, rippleLeft, rippleRight, speedBadge, statusPill, statsOverlay,
    center, errorBox, lockOverlay, top, bottom, menuHost, upNextHost,
  );
  const pipOverlay = h('div.p-pip-overlay', { hidden: true },
    icon('pip'),
    h('div.p-pip-title', 'Playing in Picture-in-Picture'),
    h('div.actions',
      h('button.btn.primary.small', { type: 'button', onclick: () => minimizeToMiniplayer({ navigateBack: true }) }, 'Browse other videos'),
      h('button.btn.small', { type: 'button', onclick: togglePiP }, 'Back to player'),
    ),
  );
  root.append(pipOverlay);
  const controlsSize = new ResizeObserver(() => {
    root.style.setProperty('--controls-height', `${bottom.offsetHeight}px`);
    if (menuOpen === 'options' && menuTrigger() === menuBtns.quality) closeMenu();
    else if (menuOpen) syncMenuTriggers();
  });
  controlsSize.observe(bottom);

  // ---------- YouTube Watch Page Chrome (below & beside the player) ----------
  const ambientGlow = h('div.yt-ambient', it.image ? h('img', { src: it.image, alt: '' }) : null);
  const stage = h('div.watch-stage', ambientGlow, root);

  const pipPill = h('button.yt-pill', { type: 'button', onclick: togglePiP }, icon('pip'), h('span', 'PiP'));
  const miniPill = h('button.yt-pill', { type: 'button', onclick: minimizeToMiniplayer }, icon('minimize'), h('span', 'Miniplayer'));
  const speedPillLabel = h('span', formatSpeed(playbackRate));
  const speedPill = h('button.yt-pill', { type: 'button', onclick: () => openMenu('speed') }, icon('speed'), speedPillLabel);
  const subsPill = subTracks.length
    ? h('button.yt-pill', { type: 'button', onclick: () => openMenu('subs') }, icon('cc'), h('span', 'Captions'))
    : null;
  const loopPill = h('button.yt-pill', { type: 'button', 'aria-pressed': String(looping), onclick: toggleLoop }, icon('loop'), h('span', 'Loop'));
  const sleepPillLabel = h('span', 'Sleep');
  const sleepPill = h('button.yt-pill', { type: 'button', onclick: () => openMenu('sleep') }, icon('sleep'), sleepPillLabel);
  const lockPill = h('button.yt-pill', { type: 'button', onclick: () => setScreenLocked(true) }, icon('lock'), h('span', 'Lock'));
  const watchedPillLabel = h('span', watchedState ? 'Watched' : 'Mark watched');
  const watchedPill = h('button.yt-pill', {
    type: 'button',
    'aria-pressed': String(watchedState),
    onclick: async () => {
      try {
        const next = !watchedState;
        await api(`/api/items/${it.id}/watched`, { method: 'POST', body: { watched: next } });
        watchedState = next;
        watchedPill.setAttribute('aria-pressed', String(watchedState));
        watchedPill.classList.toggle('active', watchedState);
        watchedPillLabel.textContent = watchedState ? 'Watched' : 'Mark watched';
        toast(watchedState ? 'Marked as watched' : 'Marked as unwatched');
      } catch (err) {
        toast(err.message, 'error');
      }
    },
  }, icon('check'), watchedPillLabel);
  watchedPill.classList.toggle('active', watchedState);
  loopPill.classList.toggle('active', looping);

  const channelTitle = it.kind === 'episode' && it.seriesTitle ? it.seriesTitle : (it.year ? `Movies • ${it.year}` : 'Rubicon Library');
  const channelHref = it.kind === 'episode' && it.seriesId
    ? `#/series/${it.seriesId}?season=${it.season ?? ''}`
    : (it.libraryId ? `#/library/${it.libraryId}` : '#/');
  const avatarChar = (it.seriesTitle || it.title || 'R').trim().charAt(0).toUpperCase();
  const modeChip = h('span.yt-badge', 'Loading');

  const m = it.media ?? { video: null, audio: [], subtitles: [] };
  const audioList = (m.audio ?? []).map((a) => [languageName(a.language), a.title, a.codec?.toUpperCase(), a.channels ? channelsLabel(a.channels) : null].filter(Boolean).join(', '));
  const subList = (m.subtitles ?? []).map((s) => [languageName(s.language) ?? 'Unknown', s.title, s.forced ? 'forced' : null, s.external ? 'file' : null, s.kind === 'bitmap' ? 'picture' : null].filter(Boolean).join(', '));
  const summaryFacts = [
    it.year ? String(it.year) : null,
    runtime(duration),
    resolutionLabel(m.video?.height),
    m.video?.codec?.toUpperCase(),
    m.size ? bytes(m.size) : null,
  ].filter(Boolean).join('  •  ');

  const descDetails = h('dl.yt-tech', { hidden: true },
    it.path || it.fileName ? [h('dt', 'File'), h('dd', it.path ?? it.fileName)] : null,
    m.size ? [h('dt', 'Size'), h('dd', bytes(m.size))] : null,
    h('dt', 'Video'), h('dd', m.video ? [m.video.codec?.toUpperCase(), m.video.width && `${m.video.width}×${m.video.height}`, m.video.pixFmt?.includes('10') ? '10-bit' : null].filter(Boolean).join(', ') : 'None'),
    h('dt', 'Audio'), h('dd', audioList.length ? audioList.join(' / ') : 'None'),
    h('dt', 'Subtitles'), h('dd', subList.length ? subList.join(' / ') : 'None'),
  );
  const descToggle = h('span.yt-desc-more', 'more');
  const descBox = h('div.yt-desc-box', {
    role: 'button',
    tabIndex: 0,
    'aria-expanded': 'false',
    onclick: toggleDesc,
    onkeydown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleDesc();
      }
    },
  },
    h('div.yt-desc-head', h('span', summaryFacts || 'Media details'), modeChip, descToggle),
    descDetails,
  );
  function toggleDesc() {
    const open = descDetails.hidden;
    descDetails.hidden = !open;
    descBox.setAttribute('aria-expanded', String(open));
    descToggle.textContent = open ? 'Show less' : 'more';
  }

  const watchMeta = h('section.watch-meta',
    h('h1.watch-title', it.kind === 'episode' && episodeCode(it) ? `${episodeCode(it)}  ${it.title}` : it.title),
    h('div.yt-channel-row',
      h('a.yt-channel', { href: channelHref },
        h('span.yt-avatar', { 'aria-hidden': 'true' }, avatarChar),
        h('div.yt-channel-text',
          h('div.yt-channel-name', channelTitle),
          h('div.yt-channel-sub', [it.kind === 'episode' ? `Season ${it.season ?? 1}` : null, runtime(duration), resolutionLabel(m.video?.height)].filter(Boolean).join(' • ')),
        ),
      ),
      h('div.yt-actions', pipPill, miniPill, speedPill, subsPill, loopPill, sleepPill, lockPill, watchedPill),
    ),
    descBox,
  );

  const queueList = h('div.yt-queue-list');
  const queueHeading = h('h2', it.kind === 'episode' ? 'Episodes' : 'Up next');
  const queueAutoToggle = h('button.yt-queue-auto', {
    type: 'button',
    'aria-pressed': String(autoplay),
    onclick: () => {
      toggleAutoplay();
      syncQueueAuto();
    },
  }, h('span', 'Autoplay'), h('span.yt-switch', h('i')));
  function syncQueueAuto() {
    queueAutoToggle.setAttribute('aria-pressed', String(autoplay));
    queueAutoToggle.classList.toggle('on', autoplay);
  }
  syncQueueAuto();
  const watchSidebar = h('aside.watch-sidebar',
    h('div.yt-queue-head', queueHeading, queueAutoToggle),
    queueList,
  );

  const miniTitleText = it.kind === 'episode' && it.seriesTitle
    ? `${it.seriesTitle} • ${episodeCode(it)} ${it.title}`.trim()
    : it.title;
  const miniBarFill = h('i', { style: { width: '0%' } });
  const miniSubEl = h('div.yt-mini-sub');
  const miniPlayBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': 'Play',
    onclick: (e) => {
      e.stopPropagation();
      togglePlay();
    },
  }, icon('play'));
  const miniPipBtn = h('button.icon-btn', {
    type: 'button',
    'aria-label': 'Picture in picture',
    title: 'Picture in picture',
    'aria-pressed': 'false',
    onclick: (e) => { e.stopPropagation(); void togglePiP(); },
  }, icon('pip'));
  const miniExpandBtn = h('button.icon-btn.yt-mini-expand', {
    type: 'button',
    'aria-label': 'Expand player',
    title: 'Expand player',
    onclick: (e) => { e.stopPropagation(); expandFromMiniplayer(); },
  }, icon('expand'));
  const miniChrome = h('div.yt-mini-chrome', { role: 'region', 'aria-label': 'Miniplayer' },
    h('div.yt-mini-footer',
      h('button.yt-mini-info', { type: 'button', onclick: expandFromMiniplayer },
        h('div.yt-mini-title', miniTitleText),
        miniSubEl,
      ),
      h('div.yt-mini-actions',
        miniPlayBtn,
        miniPipBtn,
        miniExpandBtn,
        h('button.icon-btn', { type: 'button', 'aria-label': 'Close miniplayer', onclick: (e) => { e.stopPropagation(); closeMiniplayer(); } }, icon('close')),
      ),
    ),
    h('div.yt-mini-bar', miniBarFill),
  );
  const miniPipBadge = h('div.yt-mini-pip-badge', { 'aria-hidden': 'true' }, icon('pip'), h('span', 'PiP'));
  root.append(miniPipBadge);

  const watchPrimary = h('div.watch-primary', stage, watchMeta);
  const page = h('div.watch-page', { class: theaterOn ? 'theater' : undefined }, watchPrimary, watchSidebar, miniChrome);

  // Touch swipe down or sideways on the mobile miniplayer dismisses it smoothly without touching <video>.
  let miniDragStart = null;
  page.addEventListener('pointerdown', (e) => {
    if (!minimized || e.pointerType === 'mouse' || e.target.closest('button')) return;
    miniDragStart = { x: e.clientX, y: e.clientY };
  });
  page.addEventListener('pointermove', (e) => {
    if (!minimized || !miniDragStart) return;
    const dx = e.clientX - miniDragStart.x;
    const dy = Math.max(0, e.clientY - miniDragStart.y);
    if (Math.abs(dx) > 12 || dy > 12) {
      page.style.transform = dy > Math.abs(dx) ? `translateY(${dy}px)` : `translateX(${dx}px)`;
      page.style.opacity = String(Math.max(0.25, 1 - Math.max(dy / 110, Math.abs(dx) / 220)));
    }
  });
  const endMiniDrag = (e) => {
    if (!miniDragStart) return;
    const dx = e.clientX - miniDragStart.x;
    const dy = e.clientY - miniDragStart.y;
    miniDragStart = null;
    if (minimized && (dy > 55 || Math.abs(dx) > 110)) {
      closeMiniplayer();
    } else {
      page.style.transform = '';
      page.style.opacity = '';
    }
  };
  page.addEventListener('pointerup', endMiniDrag);
  page.addEventListener('pointercancel', endMiniDrag);

  function syncAmbient() {
    ambientGlow.hidden = !ambientOn;
    page.classList.toggle('ambient-on', ambientOn);
  }
  syncAmbient();

  // Populate YouTube "Up next" / Series episode queue asynchronously.
  void loadQueue();
  async function loadQueue() {
    try {
      let items = [];
      if (it.seriesId) {
        const s = await api(`/api/series/${it.seriesId}`);
        if (destroyed) return;
        items = s?.episodes ?? [];
        queueHeading.textContent = s?.series?.title ? `${s.series.title} • Episodes` : 'Episodes';
      } else if (it.libraryId) {
        const lib = await api(`/api/libraries/${it.libraryId}`);
        if (destroyed) return;
        items = (lib?.items ?? []).slice(0, 24);
        queueHeading.textContent = lib?.library?.name ? `More from ${lib.library.name}` : 'Up next';
      }
      if (!items.length) {
        watchSidebar.hidden = true;
        return;
      }
      watchSidebar.hidden = false;
      // Put the next item first if it's a movie library, or preserve episode order for shows.
      let ordered = items;
      if (!it.seriesId) {
        const idx = items.findIndex((x) => x.id === it.id);
        if (idx >= 0) ordered = [...items.slice(idx + 1), ...items.slice(0, idx)];
        else ordered = items.filter((x) => x.id !== it.id);
      }
      fill(queueList, ...ordered.map((x) => {
        const isCurrent = x.id === it.id;
        const pct = x.duration && x.position ? Math.min(100, (x.position / x.duration) * 100) : 0;
        const href = `#/watch/${x.id}${x.position && !x.watched ? `?t=${Math.floor(x.position)}` : ''}`;
        const label = x.kind === 'episode' ? [episodeCode(x), x.title].filter(Boolean).join(' ') : x.title;
        const sub = x.kind === 'episode'
          ? [x.seriesTitle, runtime(x.duration), x.watched ? 'Watched' : null].filter(Boolean).join(' • ')
          : [x.year, runtime(x.duration), resolutionLabel(x.height)].filter(Boolean).join(' • ');
        return h('a.yt-queue-card', {
          href,
          class: isCurrent ? 'current' : undefined,
          'aria-current': isCurrent ? 'true' : undefined,
        },
          h('div.yt-q-thumb',
            h('img', { src: x.image, alt: '', loading: 'lazy', decoding: 'async' }),
            x.duration ? h('span.yt-dur', clock(x.duration)) : null,
            pct > 0 && pct < 100 ? h('div.bar', h('i', { style: { width: `${pct.toFixed(1)}%` } })) : null,
            isCurrent ? h('span.yt-now-badge', 'Playing') : null,
          ),
          h('div.yt-q-info',
            h('div.yt-q-title', label),
            sub ? h('div.yt-q-meta', sub) : null,
          ),
        );
      }));
    } catch {
      // Optional queue: keep player working cleanly even in minimal/mocked environments.
      watchSidebar.hidden = true;
    }
  }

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

  function startHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (destroyed || !plan?.statusUrl) return;
      // Keep the server's HLS/direct playback session alive across long pauses during 3+ hour movies.
      api(plan.statusUrl).catch(() => {});
    }, HEARTBEAT_MS);
  }

  async function load(at) {
    const id = ++loadId;
    planning = true;
    awaitingGesture = false;
    clearStall();
    clearMidStall();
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
    const desc = describeMode(plan);
    modeLabel.textContent = desc;
    modeChip.textContent = desc;
    startHeartbeat();

    if (plan.transport === 'hls-mse') {
      watchForStall(stallBudget(plan));
      hlsController = attachHlsMse(video, plan.url, {
        fallbackMime: plan.mimeType,
        onReady: () => {
          if (destroyed || id !== loadId) return;
          video.playbackRate = playbackRate;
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
    video.playbackRate = playbackRate;
    watchForStall(stallBudget(plan));
    void attemptPlay(id);
  }

  function clearStall() {
    clearTimeout(stallTimer);
    stallTimer = 0;
  }

  function clearMidStall() {
    clearTimeout(midStallTimer);
    midStallTimer = 0;
    midStallNudged = false;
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

  /** Guard against silent mid-movie freezes on direct play or native HLS after network blips. */
  function armMidPlaybackStall() {
    if (plan?.transport === 'hls-mse' || midStallTimer || video.paused || video.ended) return;
    const id = loadId;
    const stuckPos = video.currentTime;
    midStallTimer = setTimeout(() => {
      midStallTimer = 0;
      if (destroyed || planning || id !== loadId || video.paused || video.ended || !errorBox.hidden) return;
      if (Math.abs(video.currentTime - stuckPos) > 0.1) return;
      if (!navigator.onLine) return connectionLost(position());
      if (!midStallNudged) {
        midStallNudged = true;
        try {
          video.currentTime = stuckPos + 0.05;
        } catch {}
        armMidPlaybackStall();
      } else {
        void load(position());
      }
    }, 12_000);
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

  let statusPillTimer = 0;
  function showStatusPill(text, ms = 1400) {
    clearTimeout(statusPillTimer);
    statusPill.textContent = text;
    statusPill.hidden = false;
    statusPillTimer = setTimeout(() => { statusPill.hidden = true; }, ms);
  }

  function toggleAutoplay() {
    autoplay = !autoplay;
    store.set('autoplay', autoplay);
    syncAutoplayBtn();
    syncQueueAuto();
    if (!autoplay && upNextTimer) {
      clearInterval(upNextTimer);
      upNextTimer = 0;
      fill(upNextHost);
    }
  }

  function setSpeed(rate, announce = true) {
    playbackRate = rate;
    video.playbackRate = rate;
    store.set('playbackRate', rate);
    speedPillLabel.textContent = formatSpeed(rate);
    speedPill.classList.toggle('active', rate !== 1);
    updateMediaPositionState();
    if (announce) showStatusPill(`Speed: ${formatSpeed(rate)}`);
  }

  function toggleLoop() {
    looping = !looping;
    video.loop = looping;
    store.set('loop', looping);
    loopPill.setAttribute('aria-pressed', String(looping));
    loopPill.classList.toggle('active', looping);
    showStatusPill(looping ? 'Loop on' : 'Loop off');
  }

  function toggleTheater() {
    theaterOn = !theaterOn;
    store.set('theater', theaterOn);
    page.classList.toggle('theater', theaterOn);
    theaterBtn.setAttribute('aria-pressed', String(theaterOn));
    theaterBtn.classList.toggle('active', theaterOn);
  }

  function toggleFillCrop(next = !fillCrop) {
    fillCrop = next;
    video.classList.toggle('fill-crop', fillCrop);
    showStatusPill(fillCrop ? 'Zoomed to fill' : 'Original');
  }

  function setScreenLocked(on) {
    screenLocked = on;
    root.classList.toggle('locked', on);
    lockOverlay.hidden = !on;
    if (on) {
      closeMenu(false);
      root.classList.add('idle');
      flashLockHint();
    } else {
      showControls();
      kickIdle();
    }
  }

  let lockHintTimer = 0;
  function flashLockHint() {
    if (!screenLocked) return;
    lockOverlay.classList.add('show-hint');
    clearTimeout(lockHintTimer);
    lockHintTimer = setTimeout(() => lockOverlay.classList.remove('show-hint'), 2600);
  }

  function setSleepTimer(minutes) {
    clearInterval(sleepTimer);
    sleepTimer = 0;
    sleepMode = minutes;
    sleepEndAt = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
    syncSleepLabel();
    if (minutes > 0) {
      showStatusPill(`Sleep timer: ${minutes} min`);
      sleepTimer = setInterval(() => {
        if (destroyed) return clearInterval(sleepTimer);
        if (Date.now() >= sleepEndAt) {
          clearInterval(sleepTimer);
          sleepTimer = 0;
          sleepMode = 0;
          sleepEndAt = 0;
          syncSleepLabel();
          video.pause();
          toast('Sleep timer paused playback');
        } else {
          syncSleepLabel();
        }
      }, 15_000);
    } else if (minutes === -1) {
      showStatusPill('Sleep timer: End of video');
    } else {
      showStatusPill('Sleep timer off');
    }
  }

  function syncSleepLabel() {
    if (sleepMode > 0 && sleepEndAt) {
      const minsLeft = Math.max(1, Math.ceil((sleepEndAt - Date.now()) / 60_000));
      sleepPillLabel.textContent = `${minsLeft}m`;
      sleepPill.classList.add('active');
    } else if (sleepMode === -1) {
      sleepPillLabel.textContent = 'End';
      sleepPill.classList.add('active');
    } else {
      sleepPillLabel.textContent = 'Sleep';
      sleepPill.classList.remove('active');
    }
  }

  function toggleStats(on = !statsVisible) {
    statsVisible = on;
    statsOverlay.hidden = !on;
    clearInterval(statsTimer);
    if (on) {
      renderStats();
      statsTimer = setInterval(renderStats, 1000);
    }
  }

  function renderStats() {
    if (!statsVisible) return;
    const st = hlsController?.stats?.();
    let bufAhead = st?.bufferedAhead;
    if (bufAhead === undefined) {
      const t = video.currentTime || 0;
      let end = t;
      for (let i = 0; i < video.buffered.length; i++) {
        if (t >= video.buffered.start(i) - 0.5 && t <= video.buffered.end(i)) {
          end = Math.max(end, video.buffered.end(i));
        }
      }
      bufAhead = Number(Math.max(0, end - t).toFixed(1));
    }
    const q = video.getVideoPlaybackQuality?.();
    const lines = [
      ['Transport', plan?.transport ?? 'initializing'],
      ['Mode', plan ? describeMode(plan) : '—'],
      ['Resolution', video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : '—'],
      ['Buffer ahead', `${bufAhead}s${st ? ` (target ${st.bufferAheadTarget}s)` : ''}`],
      ['Speed', formatSpeed(video.playbackRate)],
      ...(q ? [['Dropped frames', `${q.droppedVideoFrames} / ${q.totalVideoFrames}`]] : []),
      ...(st ? [['HLS window', `${st.playlistSegments} segs (seq ${st.mediaSequence})`]] : []),
    ];
    fill(statsOverlay,
      h('div.p-stats-head',
        h('strong', 'Stats for nerds'),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Close stats', onclick: () => toggleStats(false) }, icon('close')),
      ),
      h('dl', ...lines.flatMap(([k, v]) => [h('dt', k), h('dd', String(v))])),
    );
  }

  // ---------- Picture-in-Picture & Persistent Zero-Detach Miniplayer ----------
  function isNativePiP() {
    return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
  }

  function syncPiPButtons() {
    const active = isNativePiP();
    pipBtn.classList.toggle('active', active);
    pipBtn.setAttribute('aria-pressed', String(active));
    pipPill.classList.toggle('active', active);
    pipPill.setAttribute('aria-pressed', String(active));
    pipOverlay.hidden = !active;
    page.classList.toggle('pip-active', active);
    miniPipBtn.classList.toggle('active', active);
    miniPipBtn.setAttribute('aria-pressed', String(active));
    syncMiniSubtitle();
  }

  /**
   * Toggle Picture-in-Picture. Entering PiP keeps <video> mounted in place (never detaching it from DOM,
   * so browsers never pause playback or close PiP), shrinks the watch page into the floating miniplayer,
   * and navigates back so the viewer can browse other videos immediately.
   */
  async function togglePiP() {
    let entered = false;
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
        syncPiPButtons();
        return;
      }
      if (video.webkitPresentationMode === 'picture-in-picture') {
        video.webkitSetPresentationMode('inline');
        syncPiPButtons();
        return;
      }
      if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
        if (fullscreenElement()) exitFullscreen();
        await video.requestPictureInPicture();
        entered = true;
      } else if (typeof video.webkitSetPresentationMode === 'function' && video.webkitSupportsPresentationMode?.('picture-in-picture')) {
        video.webkitSetPresentationMode('picture-in-picture');
        entered = true;
      }
    } catch {
      entered = false;
    }
    syncPiPButtons();
    if (!minimized && !destroyed) {
      minimizeToMiniplayer({ navigateBack: true });
      if (!entered) toast('Playing in miniplayer while you browse');
    }
  }

  video.addEventListener('enterpictureinpicture', syncPiPButtons);
  video.addEventListener('leavepictureinpicture', syncPiPButtons);
  video.addEventListener('webkitpresentationmodechanged', syncPiPButtons);

  function syncMiniSubtitle() {
    const t = clock(position());
    const tot = duration ? clock(duration) : '';
    const timeStr = tot ? `${t} / ${tot}` : t;
    miniSubEl.textContent = isNativePiP() ? `Picture in picture • ${timeStr}` : timeStr;
  }

  function minimizeToMiniplayer({ navigateBack = true } = {}) {
    if (minimized || destroyed) return;
    if (fullscreenElement()) exitFullscreen();
    if (videoFs) video.webkitExitFullscreen?.();
    closeMenu(false);
    minimized = true;

    // Keep <video> in place inside `page` and flip CSS to `.is-mini` so playback and native PiP never interrupt.
    page.classList.add('is-mini');
    page.classList.toggle('pip-active', isNativePiP());
    page.closest('#watch-layer')?.classList.add('is-mini');
    document.body.classList.add('has-miniplayer');
    fill(miniPlayBtn, icon(video.paused ? 'play' : 'pause'));
    miniPlayBtn.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    syncMiniSubtitle();
    syncUi(true);

    activeMini = {
      itemId: it.id,
      item: it,
      isMinimized: () => minimized,
      restore: () => {
        minimized = false;
        page.classList.remove('is-mini');
        page.style.transform = '';
        page.style.opacity = '';
        page.closest('#watch-layer')?.classList.remove('is-mini');
        document.body.classList.remove('has-miniplayer');
        syncPiPButtons();
        syncUi(true);
        kickIdle();
        return { el: page, cleanup, title: it.title };
      },
      destroy: () => {
        minimized = false;
        page.classList.remove('is-mini');
        page.style.transform = '';
        page.style.opacity = '';
        page.closest('#watch-layer')?.classList.remove('is-mini');
        document.body.classList.remove('has-miniplayer');
        fullCleanup();
        page.remove();
      },
    };

    if (navigateBack) {
      if (canGoBack()) history.back();
      else go('/', { replace: true });
    }
  }

  function expandFromMiniplayer() {
    if (!minimized) return;
    go(`/watch/${it.id}`);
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
    const rel = t - offset;
    for (let i = 0; i < video.buffered.length; i++) {
      if (rel >= video.buffered.start(i) && rel <= video.buffered.end(i) - 1) {
        pendingSeek = null;
        video.currentTime = rel;
        syncUi(true);
        return;
      }
    }
    // Fast in-playlist HLS seek when ffmpeg already produced that segment.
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
    clearMidStall();
    if (hlsController) {
      hlsController.destroy();
      hlsController = null;
    }
    video.pause();
    fail('Check that you’re on a network that can reach Rubicon, then resume from your place.', { connection: true });
  }

  function fail(message, { connection = false, retryAction = 'convert' } = {}) {
    clearStall();
    clearMidStall();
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
    clearStall();
    clearMidStall();
    clearTimeout(playbackResetTimer);
    playbackResetTimer = setTimeout(() => {
      retries = 0;
      expiredRetries = 0;
    }, 4000);
    fill(playBtn, icon('pause'));
    playBtn.setAttribute('aria-label', 'Pause');
    if (miniPlayBtn) {
      fill(miniPlayBtn, icon('pause'));
      miniPlayBtn.setAttribute('aria-label', 'Pause');
    }
    startRaf();
    updateMediaPositionState();
    kickIdle();
  });
  video.addEventListener('pause', () => {
    stopRaf();
    clearMidStall();
    fill(playBtn, icon('play'));
    playBtn.setAttribute('aria-label', 'Play');
    if (miniPlayBtn) {
      fill(miniPlayBtn, icon('play'));
      miniPlayBtn.setAttribute('aria-label', 'Play');
    }
    if (!screenLocked) showControls();
    syncUi(true);
    updateMediaPositionState();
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
    armMidPlaybackStall();
  });
  video.addEventListener('canplay', () => {
    if (!planning) {
      spinner.hidden = true;
      clearMidStall();
    }
  });
  video.addEventListener('seeked', () => {
    if (planning || !errorBox.hidden) return;
    pendingSeek = null;
    syncUi(true);
    updateMediaPositionState();
    report();
  });
  video.addEventListener('timeupdate', () => syncUi(false));
  video.addEventListener('progress', () => syncUi(false));
  video.addEventListener('volumechange', () => {
    fill(muteBtn, icon(video.muted ? 'mute' : 'vol'));
    vol.value = video.muted ? 0 : video.volume;
    store.set('volume', video.volume);
    store.set('muted', video.muted);
  });
  video.addEventListener('loadedmetadata', () => {
    clearStall();
    video.playbackRate = playbackRate;
    syncUi(true);
    updateMediaPositionState();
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
    clearMidStall();
    const id = loadId;
    const activePlan = plan;
    const at = position();
    if (!navigator.onLine || hint?.kind === 'network' || video.error?.code === MediaError.MEDIA_ERR_NETWORK) {
      return connectionLost(at);
    }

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
    if (status === 404 && expiredRetries < 2) {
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
    stopRaf();
    const at = position();
    if (!navigator.onLine && duration && at < duration - 5) return connectionLost(at);
    if (plan?.mode === 'transcode' && duration && at < duration - 5 && retries < 3) {
      retries++;
      return load(at);
    }
    if (looping) {
      if (plan?.mode === 'direct') {
        video.currentTime = 0;
        void video.play().catch(() => {});
      } else {
        void load(0);
      }
      return;
    }
    report(duration || at, true);
    if (sleepMode === -1) {
      sleepMode = 0;
      syncSleepLabel();
      toast('Sleep timer paused at end of video');
      showControls();
      return;
    }
    if (it.next && autoplay) showUpNext();
    else showControls();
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
    const pct = duration ? Math.min(100, (t / duration) * 100) : 0;
    const pctStr = pct.toFixed(2) + '%';
    if (miniBarFill && (force || pctStr !== lastPct)) {
      miniBarFill.style.width = pctStr;
    }
    const secNow = Math.floor(t);
    if (miniSubEl && (force || secNow !== lastSec)) {
      syncMiniSubtitle();
    }
    if (force || !root.classList.contains('idle')) {
      if (!seek.classList.contains('dragging') && (force || pctStr !== lastPct)) {
        lastPct = pctStr;
        fillBar.style.width = pctStr;
        knob.style.left = pctStr;
      }
      const sec = Math.floor(t);
      if (force || sec !== lastSec) {
        lastSec = sec;
        const formatted = clock(t);
        const total = clock(duration);
        const left = duration ? `-${clock(Math.max(0, duration - t))}` : formatted;
        timeLabel.textContent = showRemaining && duration ? `${left} / ${total}` : `${formatted} / ${total}`;
        seek.setAttribute('aria-valuenow', String(sec));
        seek.setAttribute('aria-valuetext', `${formatted} of ${total}`);
      }
      let end = 0;
      for (let i = 0; i < video.buffered.length; i++) end = Math.max(end, video.buffered.end(i));
      const bufAbs = plan?.mode === 'transcode' ? offset + end : end;
      const startPct = plan?.mode === 'transcode' && duration ? (offset / duration) * 100 : 0;
      const bufLeftStr = startPct.toFixed(2) + '%';
      const bufWidthStr = duration ? Math.max(0, Math.min(100 - startPct, (bufAbs / duration) * 100 - startPct)).toFixed(2) + '%' : '0%';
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
  function tick() {
    raf = 0;
    if (destroyed) return;
    syncUi(false);
    if (!video.paused) raf = requestAnimationFrame(tick);
  }
  function startRaf() {
    if (!raf && !destroyed) raf = requestAnimationFrame(tick);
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
    hoverTime.hidden = false;
    hoverTime.style.left = pctStr;
    hoverTime.textContent = clock(ratio * duration);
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
    hoverTime.hidden = false;
    hoverTime.style.left = pctStr;
    hoverTime.textContent = clock(ratio * duration);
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
  async function selectSubtitle(key) {
    const track = subTracks.find((s) => s.key === key) ?? null;
    store.set('subLang', track ? track.language ?? 'und' : null);
    const wasBurning = opts.burn;
    subKey = key;
    subCues = [];
    fill(subs);
    subsPill?.classList.toggle('active', !!track);
    menuBtns.subs?.classList.toggle('active', !!track);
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
      if (lastCueText) fill(subs);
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
      const entry = (label, onclick, detail = null) =>
        h('button', { type: 'button', role: 'menuitem', onclick },
          detail ? [h('span', label), h('small.menu-val', detail)] : label);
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
        // Keep exact textContent "Quality" for compact menu accessibility & test stability.
        entry('Quality', () => openMenu('quality')),
        entry('Playback speed', () => openMenu('speed'), formatSpeed(playbackRate)),
        menuBtns.audio ? entry('Audio track', () => openMenu('audio')) : null,
        menuBtns.subs ? entry('Subtitles', () => openMenu('subs')) : null,
        entry('Picture in picture', () => { closeMenu(); void togglePiP(); }),
        entry('Miniplayer', () => { closeMenu(); minimizeToMiniplayer(); }),
        entry('Lock screen', () => { closeMenu(); setScreenLocked(true); }),
        entry('Sleep timer', () => openMenu('sleep'), sleepMode === 0 ? 'Off' : sleepMode === -1 ? 'End' : `${sleepMode}m`),
        entry('Loop video', () => { toggleLoop(); closeMenu(); }, looping ? 'On' : 'Off'),
        entry('Ambient mode', () => { ambientOn = !ambientOn; store.set('ambient', ambientOn); syncAmbient(); closeMenu(); }, ambientOn ? 'On' : 'Off'),
        entry('Zoom to fill', () => { toggleFillCrop(); closeMenu(); }, fillCrop ? 'Fill' : 'Fit'),
        entry('Stats for nerds', () => { toggleStats(); closeMenu(); }, statsVisible ? 'On' : 'Off'),
        entry(video.muted ? 'Unmute' : 'Mute', () => { video.muted = !video.muted; closeMenu(); }),
      ];
    } else if (kind === 'speed') {
      heading = 'Playback speed';
      items = SPEEDS.map((r) =>
        choice(playbackRate === r, r === 1 ? 'Normal (1x)' : `${r}x`, null, () => setSpeed(r)));
    } else if (kind === 'sleep') {
      heading = 'Sleep timer';
      items = SLEEP_OPTIONS.map(([mins, label]) =>
        choice(sleepMode === mins, label, null, () => setSleepTimer(mins)));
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
      const srcH = it.media?.video?.height ?? 0;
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
    if (menuOpen === 'speed') return speedBtn;
    return menuOpen === 'options' || menuOpen === 'sleep' ? menuBtns.quality : menuBtns[menuOpen];
  }
  function syncMenuTriggers() {
    const trigger = menuTrigger();
    for (const b of Object.values(menuBtns)) b?.setAttribute('aria-expanded', String(b === trigger));
  }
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
          h('button.btn', { type: 'button', onclick: () => { clearInterval(upNextTimer); upNextTimer = 0; fill(upNextHost); } }, 'Cancel'),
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
    go(`/watch/${target.id}${target.position && !target.watched ? `?t=${Math.floor(target.position)}` : ''}`, { replace: true });
  }

  // ---------- YouTube Mobile Gestures: Double-Tap Seek, Hold 2x, Swipe Down/Up, Pinch ----------
  let rippleTimerLeft = 0;
  let rippleTimerRight = 0;
  let tapSide = null;
  let tapCount = 0;
  let tapTime = 0;
  let singleTapTimer = 0;

  function triggerSideRipple(side, totalSec) {
    const el = side === 'left' ? rippleLeft : rippleRight;
    fill(el,
      h('div.p-ripple-inner',
        h('span.p-ripple-arrows', side === 'left' ? '«' : '»'),
        h('span.p-ripple-label', `${Math.abs(totalSec)} seconds`),
      ),
    );
    el.classList.remove('active');
    void el.offsetWidth;
    el.classList.add('active');
    if (side === 'left') {
      clearTimeout(rippleTimerLeft);
      rippleTimerLeft = setTimeout(() => el.classList.remove('active'), 650);
    } else {
      clearTimeout(rippleTimerRight);
      rippleTimerRight = setTimeout(() => el.classList.remove('active'), 650);
    }
  }

  let holdTimer = 0;
  let holding2x = false;
  let preHoldRate = 1;
  let suppressNextClick = false;
  let gestureStart = null;
  const activeTouches = new Map();
  let pinchStartDist = 0;

  function endHold2x() {
    clearTimeout(holdTimer);
    holdTimer = 0;
    if (holding2x) {
      holding2x = false;
      video.playbackRate = preHoldRate;
      speedBadge.hidden = true;
    }
  }

  video.addEventListener('pointerdown', (e) => {
    if (screenLocked) {
      flashLockHint();
      return;
    }
    if (e.pointerType !== 'mouse') {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouches.size === 2) {
        endHold2x();
        const pts = [...activeTouches.values()];
        pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        return;
      }
    }
    gestureStart = { x: e.clientX, y: e.clientY, time: performance.now(), pointerType: e.pointerType };
    if (!video.paused && plan && errorBox.hidden) {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (destroyed || video.paused || screenLocked) return;
        holding2x = true;
        suppressNextClick = true;
        preHoldRate = playbackRate;
        video.playbackRate = 2;
        speedBadge.hidden = false;
      }, 450);
    }
  });

  video.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' && activeTouches.has(e.pointerId)) {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouches.size === 2 && pinchStartDist > 20) {
        const pts = [...activeTouches.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (dist > pinchStartDist * 1.18 && !fillCrop) {
          toggleFillCrop(true);
          pinchStartDist = dist;
        } else if (dist < pinchStartDist * 0.84 && fillCrop) {
          toggleFillCrop(false);
          pinchStartDist = dist;
        }
        return;
      }
    }
    if (gestureStart && Math.hypot(e.clientX - gestureStart.x, e.clientY - gestureStart.y) > 14) {
      clearTimeout(holdTimer);
      holdTimer = 0;
    }
  });

  function onVideoPointerEnd(e) {
    if (e.pointerType !== 'mouse') {
      activeTouches.delete(e.pointerId);
      if (activeTouches.size < 2) pinchStartDist = 0;
    }
    const wasHolding = holding2x;
    endHold2x();
    const start = gestureStart;
    gestureStart = null;
    if (wasHolding || screenLocked || !start) return;

    if (e.pointerType !== 'mouse') {
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      // Vertical swipe gestures: swipe down to exit fullscreen / minimize to miniplayer; swipe up for fullscreen.
      if (Math.abs(dy) > 70 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        suppressNextClick = true;
        if (dy > 0) {
          if (fullscreenElement() || videoFs) toggleFullscreen();
          else minimizeToMiniplayer();
        } else if (!fullscreenElement() && !videoFs) {
          toggleFullscreen();
        }
        return;
      }
      // Double-tap left / right 35% zones to seek ±10s (stacking rapid taps).
      if (Math.hypot(dx, dy) < 16 && plan && errorBox.hidden) {
        const rect = video.getBoundingClientRect();
        const relX = rect.width ? (e.clientX - rect.left) / rect.width : 0.5;
        const side = relX < 0.35 ? 'left' : relX > 0.65 ? 'right' : 'center';
        const now = performance.now();
        if (side !== 'center' && side === tapSide && now - tapTime < 340) {
          clearTimeout(singleTapTimer);
          suppressNextClick = true;
          tapCount++;
          tapTime = now;
          const step = side === 'left' ? -10 : 10;
          triggerSideRipple(side, tapCount * step);
          seekTo(position() + step, { immediate: false });
          return;
        }
        tapSide = side;
        tapCount = 1;
        tapTime = now;
      }
    }
  }
  video.addEventListener('pointerup', onVideoPointerEnd);
  video.addEventListener('pointercancel', onVideoPointerEnd);

  // ---------- Chrome: idle hiding, full screen, keys ----------
  let idleTimer;
  function showControls() {
    if (screenLocked) return flashLockHint();
    const wasIdle = root.classList.contains('idle');
    root.classList.remove('idle');
    clearTimeout(idleTimer);
    if (wasIdle) syncUi(true);
  }
  function kickIdle() {
    if (screenLocked) return;
    showControls();
    idleTimer = setTimeout(() => {
      if (!video.paused && !menuOpen && !seek.classList.contains('dragging')) root.classList.add('idle');
    }, 3000);
  }
  root.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') kickIdle();
  });
  root.addEventListener('touchstart', () => {
    if (screenLocked) flashLockHint();
    else kickIdle();
  }, { passive: true });

  // Hidden controls can't be seen on a touch screen, so the first tap only brings them back.
  let revealTap = false;
  root.addEventListener('pointerdown', (e) => {
    if (screenLocked && !lockOverlay.contains(e.target)) {
      flashLockHint();
      return;
    }
    revealTap = e.pointerType !== 'mouse' && root.classList.contains('idle');
  }, true);
  root.addEventListener('click', (e) => {
    if (screenLocked && !lockOverlay.contains(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      flashLockHint();
      return;
    }
    const swallow = revealTap && e.detail > 0;
    revealTap = false;
    if (swallow) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (menuOpen && !menuHost.contains(e.target) && !Object.values(menuBtns).some((b) => b?.contains(e.target)) && !speedBtn.contains(e.target)) {
      closeMenu(false);
    }
  }, true);

  video.addEventListener('click', (e) => {
    if (minimized) {
      e.stopPropagation();
      expandFromMiniplayer();
      return;
    }
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    if (screenLocked) return flashLockHint();
    if (menuOpen) return closeMenu();
    if (!plan) return;
    if (e.pointerType && e.pointerType !== 'mouse') {
      // On touch screens, a single tap toggles overlay controls (like YouTube Mobile); play button controls playback.
      clearTimeout(singleTapTimer);
      singleTapTimer = setTimeout(() => {
        if (!video.paused) root.classList.toggle('idle');
        else showControls();
      }, 220);
      return;
    }
    flash(icon(video.paused ? 'play' : 'pause'));
    togglePlay();
  });
  video.addEventListener('dblclick', (e) => {
    if (screenLocked) return;
    if (e.pointerType && e.pointerType !== 'mouse') return;
    toggleFullscreen();
  });

  // Full screen.
  let videoFs = false;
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
    } catch {}
  }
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
    fsBackTimer = setTimeout(() => {
      if (destroyed || minimized || fullscreenElement() || videoFs || document.hidden || video.ended) return;
      if (isNativePiP()) return;
      if (hiddenAt > exitAt - 1000) return;
      if (!native && (!document.hasFocus() || blurAt > exitAt - 1000)) return;
      leave();
    }, 300);
  }
  const onFs = () => {
    const on = !!fullscreenElement() || videoFs;
    root.classList.toggle('is-fullscreen', on);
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
    if (minimized) return;
    if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return;
    if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key;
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
    else if (k === 'i') minimizeToMiniplayer();
    else if (k === 't') toggleTheater();
    else if (k === 'c' && subTracks.length) {
      if (subKey) selectSubtitle(null);
      else selectSubtitle(subTracks[0].key);
    } else if (k === '<') {
      const idx = SPEEDS.indexOf(playbackRate);
      if (idx > 0) setSpeed(SPEEDS[idx - 1]);
    } else if (k === '>') {
      const idx = SPEEDS.indexOf(playbackRate);
      if (idx >= 0 && idx < SPEEDS.length - 1) setSpeed(SPEEDS[idx + 1]);
    } else if (/^[0-9]$/.test(k) && duration > 0) {
      e.preventDefault();
      seekTo((Number(k) / 10) * duration, { immediate: true });
    } else if (k === 'n' && it.next) playItem(it.next);
    else if (k === 'p' && it.previous) playItem(it.previous);
    else if (k === 'Escape') {
      if (menuOpen) closeMenu();
      else if (screenLocked) setScreenLocked(false);
      else if (!fullscreenElement()) leave();
      return;
    } else return;
    kickIdle();
  };
  document.addEventListener('keydown', onKey);

  let leaving = false;
  function leave() {
    if (leaving) return;
    leaving = true;
    if (canGoBack()) history.back();
    else go(it.kind === 'episode' && it.seriesId ? `/series/${it.seriesId}` : `/item/${it.id}`, { replace: true });
  }

  // ---------- Media Session ----------
  const msActions = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'];
  function updateMediaPositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    if (!duration || !Number.isFinite(duration) || duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: video.playbackRate || 1,
        position: Math.max(0, Math.min(duration, position())),
      });
    } catch {}
  }

  if ('mediaSession' in navigator) {
    try {
      if (typeof MediaMetadata !== 'undefined') {
        const artwork = it.image ? [{ src: new URL(it.image, location.href).href, sizes: '640x360', type: 'image/jpeg' }] : [];
        navigator.mediaSession.metadata = new MediaMetadata({
          title: it.title,
          artist: it.seriesTitle ? [it.seriesTitle, episodeCode(it)].filter(Boolean).join(' ') : 'Rubicon',
          artwork,
        });
      }
      navigator.mediaSession.setActionHandler('play', () => { if (video.paused) togglePlay(); });
      navigator.mediaSession.setActionHandler('pause', () => { if (!video.paused) togglePlay(); });
      navigator.mediaSession.setActionHandler('seekbackward', (d) => skipBy(-(d?.seekOffset || 10)));
      navigator.mediaSession.setActionHandler('seekforward', (d) => skipBy(d?.seekOffset || 10));
      navigator.mediaSession.setActionHandler('seekto', (d) => {
        if (typeof d?.seekTime === 'number') seekTo(d.seekTime, { immediate: true });
      });
      navigator.mediaSession.setActionHandler('previoustrack', it.previous ? () => playItem(it.previous) : null);
      navigator.mediaSession.setActionHandler('nexttrack', it.next ? () => playItem(it.next) : null);
    } catch {}
  }

  // ---------- Start ----------
  const preferredSub = store.get('subLang', null);
  const autoSub = preferredSub ? subTracks.find((s) => s.kind === 'text' && (s.language ?? 'und') === preferredSub && !s.forced) : null;
  syncUi(true);
  load(wanted);
  if (autoSub) selectSubtitle(autoSub.key);
  kickIdle();

  function fullCleanup() {
    destroyed = true;
    clearSeekTimer();
    clearStall();
    clearMidStall();
    clearInterval(heartbeatTimer);
    clearInterval(sleepTimer);
    clearInterval(statsTimer);
    clearTimeout(playbackResetTimer);
    clearTimeout(statusPillTimer);
    clearTimeout(lockHintTimer);
    clearTimeout(rippleTimerLeft);
    clearTimeout(rippleTimerRight);
    clearTimeout(singleTapTimer);
    endHold2x();
    controlsSize.disconnect();
    report();
    stopRaf();
    clearTimeout(idleTimer);
    clearInterval(upNextTimer);
    if ('mediaSession' in navigator) {
      for (const action of msActions) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch {}
      }
    }
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onFs);
    document.removeEventListener('webkitfullscreenchange', onFs);
    document.removeEventListener('visibilitychange', markHidden);
    window.removeEventListener('blur', markBlur);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('pagehide', onPageHide);
    clearTimeout(fsBackTimer);
    if (document.pictureInPictureElement === video) {
      try { void document.exitPictureInPicture(); } catch {}
    }
    if (fullscreenElement()) exitFullscreen();
    if (videoFs) video.webkitExitFullscreen?.();
    unlockOrientation();
    video.pause();
    detachMedia();
    if (!stoppingSession) stopSession(plan);
  }

  const cleanup = () => {
    // If minimized to the YouTube miniplayer, keep the live video and stream running across routes.
    if (minimized) return;
    // If the user is in native OS PiP and navigated elsewhere, dock silently without triggering another navigation.
    if (isNativePiP() && !destroyed) {
      minimizeToMiniplayer({ navigateBack: false });
      return;
    }
    fullCleanup();
  };
  return { el: page, cleanup, title: it.title };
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

function formatSpeed(r) {
  return r === 1 ? '1x' : `${r}x`;
}

function channelsLabel(n) {
  return { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] ?? `${n} ch`;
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
