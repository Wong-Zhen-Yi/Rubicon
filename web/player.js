import { attachHlsMse, supportsMseHls } from './hls.js';

function formatTime(value) {
  const whole = Math.max(0, Math.floor(value));
  const seconds = String(whole % 60).padStart(2, '0');
  const minutes = Math.floor(whole / 60);
  return minutes < 60 ? minutes + ':' + seconds
    : Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') + ':' + seconds;
}

export function openPlayer(root, item, request, { next }) {
  const layout = document.createElement('div');
  layout.className = 'player';
  layout.innerHTML = `
    <video controls playsinline preload="metadata"></video>
    <div class="player-controls">
      <input type="range" min="0" max="1" value="0" step="0.1" aria-label="Playback position">
      <small></small>
    </div>
    <div class="row">
      <label>Audio<select data-audio></select></label>
      <label>Subtitles<select data-subtitles></select></label>
      <button type="button" data-restart>Start over</button>
      <button type="button" data-convert hidden>Try compatible playback</button>
      <button type="button" data-next hidden>Next episode</button>
    </div>
    <p role="status"></p>
  `;
  root.replaceChildren(layout);
  const video = layout.querySelector('video');
  const slider = layout.querySelector('input');
  const time = layout.querySelector('small');
  const audio = layout.querySelector('[data-audio]');
  const subtitles = layout.querySelector('[data-subtitles]');
  const restart = layout.querySelector('[data-restart]');
  const retry = layout.querySelector('[data-convert]');
  const nextButton = layout.querySelector('[data-next]');
  const status = layout.querySelector('[role=status]');
  const nativeHls = !!video.canPlayType('application/vnd.apple.mpegurl');
  const preferNative = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    || (navigator.vendor === 'Apple Computer, Inc.' && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent));
  let session;
  let mse;
  let pending = false;
  let closed = false;
  let dragging = false;
  let converted = false;
  let choice = null;
  let lastStart = item.position;
  let lastSaved = Date.now();
  let final = false;

  const position = () => (session?.offset || 0) + video.currentTime;
  const sessionUrl = (id) => '/api/play/' + id;

  function save(finished = false) {
    if (!session || pending || !Number.isFinite(video.currentTime) || (position() < 1 && !finished)) return;
    if (final && !finished) return;
    lastSaved = Date.now();
    void request('/api/items/' + item.id + '/progress', {
      method: 'POST', keepalive: true,
      body: { position: position(), duration: session.duration, finished },
    }).catch(() => {});
  }

  function playCurrent() {
    video.play().catch(() => {
      if (!closed && !pending && video.paused && !video.error) status.textContent = 'Press play to start.';
    });
  }

  function updateTime() {
    if (!session || pending || dragging) return;
    slider.value = position();
    time.textContent = formatTime(position()) + ' / ' + formatTime(session.duration);
  }

  function loadSubtitles() {
    for (const track of video.querySelectorAll('track')) track.remove();
    if (!session || !subtitles.value) return;
    const option = session.subtitles.find((track) => track.key === subtitles.value);
    if (!option) return;
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = option.label;
    track.srclang = option.language;
    track.src = sessionUrl(session.id) + '/subtitles/' + option.key;
    track.default = true;
    video.append(track);
    track.track.mode = 'showing';
    track.addEventListener('error', () => { status.textContent = 'This subtitle could not be loaded.'; });
  }

  function showOptions() {
    audio.replaceChildren(...session.audio.map((track) => new Option(track.label, String(track.id))));
    audio.parentElement.hidden = session.audio.length < 2;
    if (session.selected !== null) audio.value = String(session.selected);
    subtitles.replaceChildren(new Option('Off', ''), ...session.subtitles.map((track) => new Option(track.label, track.key)));
    subtitles.parentElement.hidden = !session.subtitles.length;
    const forced = session.subtitles.find((track) => track.forced);
    subtitles.value = choice ?? forced?.key ?? '';
    loadSubtitles();
  }

  function playbackError(detail) {
    if (closed || pending) return;
    status.textContent = detail?.message || video.error?.message || 'This video could not play in this browser.';
    retry.textContent = converted ? 'Retry playback' : 'Try compatible playback';
    retry.hidden = false;
  }

  async function start(at, track) {
    if (pending || closed) return;
    pending = true;
    final = false;
    lastStart = at;
    video.pause();
    status.textContent = 'Opening video…';
    slider.disabled = true;
    audio.disabled = true;
    restart.disabled = true;
    retry.hidden = true;
    try {
      const result = await request('/api/items/' + item.id + '/play', {
        method: 'POST', body: { start: at, audio: track ?? undefined, convert: converted },
      });
      if (closed) {
        void request(sessionUrl(result.id), { method: 'DELETE', keepalive: true }).catch(() => {});
        return;
      }
      mse?.destroy();
      mse = undefined;
      session = result;
      for (const trackElement of video.querySelectorAll('track')) trackElement.remove();
      video.removeAttribute('src');
      const url = sessionUrl(session.id);
      slider.max = session.duration;
      slider.value = at;
      time.textContent = formatTime(at) + ' / ' + formatTime(session.duration);
      if (session.mode === 'direct') {
        video.addEventListener('loadedmetadata', () => {
          if (session?.id !== result.id || closed) return;
          if (at > 0) video.currentTime = Math.min(at, Math.max(0, video.duration - 0.1));
          playCurrent();
        }, { once: true });
        video.src = url + '/direct';
      } else if (nativeHls && (preferNative || !supportsMseHls(session.audio.length > 0))) {
        video.src = url + '/index.m3u8';
        playCurrent();
      } else if (supportsMseHls(session.audio.length > 0)) {
        mse = attachHlsMse(video, url + '/index.m3u8', {
          onReady: playCurrent,
          onError: playbackError,
        });
      } else {
        video.load();
        throw new Error('This browser cannot play the converted stream.');
      }
      showOptions();
    } catch (error) {
      if (!closed) {
        status.textContent = error.message;
        retry.textContent = 'Retry playback';
        retry.hidden = false;
      }
    } finally {
      pending = false;
      slider.disabled = !session;
      audio.disabled = false;
      restart.disabled = false;
    }
  }

  async function seek(to) {
    if (!session || pending) return;
    const relative = to - session.offset;
    if (session.mode === 'direct' && video.readyState) {
      video.currentTime = to;
      return;
    }
    if (relative >= 0 && mse?.seekTo(relative)) return;
    for (let i = 0; i < video.seekable.length; i++) {
      if (relative >= video.seekable.start(i) && relative < video.seekable.end(i)) {
        video.currentTime = relative;
        return;
      }
    }
    await start(to, session.selected);
  }

  audio.addEventListener('change', () => { void start(position(), Number(audio.value)); });
  subtitles.addEventListener('change', () => { choice = subtitles.value; loadSubtitles(); });
  restart.addEventListener('click', () => { void seek(0); });
  retry.addEventListener('click', () => {
    if (video.error || session?.mode === 'remux') converted = true;
    void start(session && video.currentTime > 0 ? position() : lastStart, session?.selected);
  });
  slider.addEventListener('input', () => {
    dragging = true;
    time.textContent = formatTime(Number(slider.value)) + ' / ' + formatTime(session?.duration ?? 0);
  });
  slider.addEventListener('change', () => {
    dragging = false;
    void seek(Number(slider.value));
  });
  video.addEventListener('loadeddata', () => { if (!closed) status.textContent = ''; });
  video.addEventListener('playing', () => { if (!closed) status.textContent = ''; });
  video.addEventListener('timeupdate', () => {
    updateTime();
    if (!video.paused && Date.now() - lastSaved >= 5000) save();
  });
  video.addEventListener('pause', () => save());
  video.addEventListener('ended', () => {
    final = true;
    save(true);
    if (next) nextButton.hidden = false;
  });
  if (next) nextButton.addEventListener('click', next);
  video.addEventListener('error', playbackError);
  const leave = () => {
    if (closed) return;
    save();
    closed = true;
    window.removeEventListener('pagehide', leave);
    mse?.destroy();
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (session) void request(sessionUrl(session.id), { method: 'DELETE', keepalive: true }).catch(() => {});
  };
  window.addEventListener('pagehide', leave);
  void start(item.position);
  return leave;
}
