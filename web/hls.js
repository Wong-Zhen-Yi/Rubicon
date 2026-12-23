// Zero-dependency fMP4-HLS playback over MediaSource Extensions (MSE).
// Used on Android Chrome/Firefox, Samsung Internet, and desktop browsers that support MSE,
// giving segmented playback, sliding-window support for 3+ hour streams, segment prefetching,
// adaptive buffer eviction, proactive gap recovery, and automatic network retries.

const INITIAL_BUFFER_AHEAD_S = 60;
const MIN_BUFFER_AHEAD_S = 10;
const BUFFER_BEHIND_KEEP_S = 20;
const RETRY_DELAYS_MS = [300, 800, 1500, 2500, 4000];
const SEGMENT_TIMEOUT_MS = 15_000;
const PLAYLIST_TIMEOUT_MS = 12_000;
const FIRST_PLAYLIST_TIMEOUT_MS = 65_000;

/** Whether this browser can decode fMP4 HLS through MediaSource Extensions (H.264, and AV1/VP9 where available). */
export function supportsMseHls(hasAudio = true) {
  if (typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') return false;
  const video = [
    'avc1.640029', 'avc1.640028', 'avc1.4d401f',
    'hvc1.1.6.L120.90', 'av01.0.08M.08', 'vp09.00.40.08',
  ];
  const candidates = hasAudio
    ? video.map((c) => `video/mp4; codecs="${c}, mp4a.40.2"`)
    : video.map((c) => `video/mp4; codecs="${c}"`);
  return candidates.some((mime) => {
    try {
      return MediaSource.isTypeSupported(mime);
    } catch {
      return false;
    }
  });
}

/** Parse an HLS media playlist into its init segment URI, media sequence, ordered segments, and end flag.
 * @param {string} text
 * @param {string} baseUrl
 */
export function parseM3u8(text, baseUrl) {
  const base = typeof location !== 'undefined' ? new URL(baseUrl, location.href) : new URL(baseUrl, 'http://localhost/');
  const resolve = (uri) => new URL(uri, base).href;
  let initUrl = null;
  let mediaSequence = 0;
  /** @type {{ uri: string, duration: number, seq: number }[]} */
  const segments = [];
  let pendingDur = 4;
  let ended = false;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = parseInt(line.slice(22), 10);
      if (Number.isFinite(seq) && seq >= 0) mediaSequence = seq;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) initUrl = resolve(m[1]);
    } else if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8));
      pendingDur = Number.isFinite(d) && d > 0 ? d : 4;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (!line.startsWith('#')) {
      segments.push({ uri: resolve(line), duration: pendingDur, seq: mediaSequence + segments.length });
    }
  }
  return { initUrl, mediaSequence, segments, ended };
}

/** Read RFC 6381 codec strings from an fMP4 init segment so MSE gets the exact codecs and track layout. */
export function extractInitMime(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.byteLength;
  const boxType = (off) => String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
  const boxHeader = (off) => (view.getUint32(off) === 1 ? 16 : 8);
  const boxEnd = (off, limit) => {
    if (off + 8 > limit) return -1;
    let size = view.getUint32(off);
    let header = 8;
    if (size === 1) {
      if (off + 16 > limit) return -1;
      size = Number(view.getBigUint64(off + 8));
      header = 16;
    } else if (size === 0) {
      size = limit - off;
    }
    if (size < header || off + size > limit) return -1;
    return off + size;
  };
  const findChild = (start, end, target) => {
    for (let pos = start; pos + 8 <= end; ) {
      const next = boxEnd(pos, end);
      if (next < 0) break;
      if (boxType(pos) === target) return [pos + boxHeader(pos), next];
      pos = next;
    }
    return null;
  };
  const hex2 = (n) => n.toString(16).padStart(2, '0');

  let video = null;
  let audio = null;
  const moov = findChild(0, len, 'moov');
  if (moov) {
    for (let pos = moov[0]; pos + 8 <= moov[1]; ) {
      const next = boxEnd(pos, moov[1]);
      if (next < 0) break;
      if (boxType(pos) === 'trak') {
        const mdia = findChild(pos + boxHeader(pos), next, 'mdia');
        const minf = mdia ? findChild(mdia[0], mdia[1], 'minf') : null;
        const stbl = minf ? findChild(minf[0], minf[1], 'stbl') : null;
        const stsd = stbl ? findChild(stbl[0], stbl[1], 'stsd') : null;
        if (stsd && stsd[0] + 8 <= stsd[1]) {
          const count = view.getUint32(stsd[0] + 4);
          let cur = stsd[0] + 8;
          for (let i = 0; i < count && cur + 8 <= stsd[1]; i++) {
            const entryNext = boxEnd(cur, stsd[1]);
            if (entryNext < 0) break;
            const type = boxType(cur);
            const body = cur + boxHeader(cur);
            if (type === 'avc1' || type === 'avc3') {
              const avcC = findChild(body + 78, entryNext, 'avcC');
              if (avcC && avcC[0] + 4 <= avcC[1]) {
                video ??= `${type}.${hex2(bytes[avcC[0] + 1])}${hex2(bytes[avcC[0] + 2])}${hex2(bytes[avcC[0] + 3])}`;
              } else {
                video ??= 'avc1.640028';
              }
            } else if (type === 'hvc1' || type === 'hev1') {
              video ??= 'hvc1.1.6.L120.90';
            } else if (type === 'vp09') {
              video ??= 'vp09.00.40.08';
            } else if (type === 'av01') {
              video ??= 'av01.0.08M.08';
            } else if (type === 'mp4a') {
              audio ??= 'mp4a.40.2';
            } else if (type === 'ac-3' || type === 'ec-3') {
              audio ??= type;
            } else if (type === 'Opus') {
              audio ??= 'opus';
            } else if (type === 'fLaC') {
              audio ??= 'flac';
            }
            cur = entryNext;
          }
        }
      }
      pos = next;
    }
  }
  const codecs = [video, audio].filter(Boolean);
  return codecs.length ? `video/mp4; codecs="${codecs.join(', ')}"` : null;
}

class HlsHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Attach an fMP4-HLS playlist to a <video> element through MediaSource Extensions.
 * Returns a controller with destroy() and seekTo(relSeconds).
 */
export function attachHlsMse(video, playlistUrl, { fallbackMime, onError, onReady } = {}) {
  const abort = new AbortController();
  let closed = false;
  let pumping = false;
  let pollTimer = 0;
  let watchdogTimer = 0;
  let objectUrl = null;
  let ms = null;
  let sb = null;
  let playlist = { initUrl: null, mediaSequence: 0, segments: [], ended: false };
  let nextSeq = 0;
  // Set when the server pruned segments this player had not loaded yet, leaving a hole in the buffer to jump over.
  let skippedAhead = false;
  let appendedFirst = false;
  let bufferAheadTarget = INITIAL_BUFFER_AHEAD_S;
  let prefetched = null; // { seq, promise }
  const segTimeline = new Map(); // seq -> { start, end }
  let lastWatchTime = -1;
  let stuckTicks = 0;

  const fail = (info) => {
    if (closed) return;
    destroy();
    onError?.(info);
  };

  const sleep = (msWait) => new Promise((resolve) => {
    if (closed) return resolve();
    const t = setTimeout(resolve, msWait);
    abort.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

  function updateTimeline(pl) {
    if (!pl.segments.length) return;
    let cursor = 0;
    const first = pl.segments[0];
    const known = segTimeline.get(first.seq);
    if (known) cursor = known.start;
    else if (first.seq > 0) {
      const prev = segTimeline.get(first.seq - 1);
      if (prev) cursor = prev.end;
      else cursor = first.seq * first.duration;
    }
    for (const seg of pl.segments) {
      const start = cursor;
      const end = cursor + seg.duration;
      segTimeline.set(seg.seq, { start, end });
      cursor = end;
    }
  }

  async function fetchOnceWithTimeout(url, asBinary, timeoutMs) {
    const reqAbort = new AbortController();
    const onOuterAbort = () => reqAbort.abort();
    abort.signal.addEventListener('abort', onOuterAbort, { once: true });
    const timer = setTimeout(() => reqAbort.abort(new Error('timeout')), timeoutMs);
    try {
      const res = await fetch(url, { credentials: 'same-origin', signal: reqAbort.signal });
      if (!res.ok) {
        let message = `Request failed (${res.status}).`;
        try {
          const j = await res.json();
          if (j?.error) message = j.error;
        } catch {}
        throw new HlsHttpError(res.status, message);
      }
      return asBinary ? new Uint8Array(await res.arrayBuffer()) : await res.text();
    } catch (err) {
      if (closed || abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (err instanceof HlsHttpError) throw err;
      throw new TypeError(reqAbort.signal.aborted ? 'Request timed out' : (err?.message || 'Network error'));
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener('abort', onOuterAbort);
    }
  }

  async function fetchChecked(url, asBinary, timeoutMs = asBinary ? SEGMENT_TIMEOUT_MS : PLAYLIST_TIMEOUT_MS) {
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (closed) throw new DOMException('Aborted', 'AbortError');
      try {
        return await fetchOnceWithTimeout(url, asBinary, timeoutMs);
      } catch (err) {
        if (closed || err?.name === 'AbortError' || err instanceof HlsHttpError) throw err;
        lastErr = err;
        if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastErr ?? new TypeError('Network error');
  }

  function runBufferOp(op) {
    return new Promise((resolve, reject) => {
      if (closed || !sb || ms?.readyState !== 'open') return resolve();
      // destroy() clears sb while an operation can still be finishing, so hold this buffer's own reference.
      const buf = sb;
      const finish = () => {
        buf.removeEventListener('updateend', onEnd);
        buf.removeEventListener('error', onErr);
        buf.removeEventListener('abort', onEnd);
      };
      const onEnd = () => { finish(); resolve(); };
      const onErr = () => { finish(); reject(new Error('SourceBuffer error')); };
      buf.addEventListener('updateend', onEnd);
      buf.addEventListener('error', onErr);
      buf.addEventListener('abort', onEnd);
      try {
        op(buf);
      } catch (err) {
        finish();
        reject(err);
      }
    });
  }

  /** Total buffered seconds ahead of currentTime, bridging tiny PTS gaps (< 0.75s) between segments. */
  function bufferedAhead() {
    if (!sb || !sb.buffered.length) return 0;
    const t = video.currentTime || 0;
    let end = -1;
    for (let i = 0; i < sb.buffered.length; i++) {
      const s = sb.buffered.start(i);
      const e = sb.buffered.end(i);
      if (end < 0) {
        if (t >= s - 0.75 && t <= e) {
          end = e;
        } else if (t < s && s - t < 2 && i === 0) {
          end = e;
        }
      } else if (s - end <= 0.75) {
        end = Math.max(end, e);
      } else {
        break;
      }
    }
    return end >= 0 ? Math.max(0, end - t) : 0;
  }

  async function evictBehind(keepSeconds) {
    if (closed || !sb || ms?.readyState !== 'open' || !sb.buffered.length) return;
    const cutoff = (video.currentTime || 0) - keepSeconds;
    const start = sb.buffered.start(0);
    if (cutoff > start + 2) {
      try {
        await runBufferOp((buf) => buf.remove(start, cutoff));
      } catch {}
    }
  }

  /** Append segment bytes, shrinking buffer targets and waiting gracefully if browser MSE quota is tight. */
  async function appendSegment(bytes) {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (closed || !sb || ms?.readyState !== 'open') return;
      try {
        await runBufferOp((buf) => buf.appendBuffer(bytes));
        return;
      } catch (err) {
        if (err?.name !== 'QuotaExceededError') throw err;
        await evictBehind(attempt === 0 ? 4 : 1);
        bufferAheadTarget = Math.max(MIN_BUFFER_AHEAD_S, Math.floor(bufferAheadTarget * 0.65));
        if (attempt >= 1) {
          // Wait briefly for the player to consume buffered data before retrying the append.
          await sleep(800);
        }
      }
    }
    throw new Error('Browser video buffer is full.');
  }

  /** Jump tiny PTS/keyframe gaps at segment boundaries so playback never freezes on copy-remuxed streams. */
  function nudgeGap(maxJump = 3.5) {
    if (closed || !sb || !sb.buffered.length) return false;
    const t = video.currentTime;
    for (let i = 0; i < sb.buffered.length; i++) {
      const s = sb.buffered.start(i);
      const e = sb.buffered.end(i);
      if (t >= s && t < e - 0.08) return false;
      if (s > t && s - t <= maxJump) {
        try {
          video.currentTime = s + 0.02;
          return true;
        } catch {}
      }
    }
    return false;
  }

  /** How far a stall may jump ahead: any distance after pruned segments were skipped, otherwise a small gap. */
  function gapLimit(normal) {
    return skippedAhead ? Infinity : normal;
  }

  function jumpGap(normal) {
    if (!nudgeGap(gapLimit(normal))) return false;
    skippedAhead = false;
    return true;
  }

  function findNextSegment() {
    for (let i = 0; i < playlist.segments.length; i++) {
      if (playlist.segments[i].seq >= nextSeq) return i;
    }
    return -1;
  }

  function clearPrefetch() {
    prefetched = null;
  }

  function startPrefetch(idx) {
    const next = playlist.segments[idx];
    if (!next || closed) return;
    if (prefetched && prefetched.seq === next.seq) return;
    const p = fetchChecked(next.uri, true);
    // Prevent unhandled rejections if the controller is destroyed before the prefetched promise is consumed.
    p.catch(() => {});
    prefetched = { seq: next.seq, promise: p };
  }

  function schedulePump(delayMs = 0) {
    if (closed) return;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => { void pump(); }, delayMs);
  }

  async function pump() {
    if (closed || pumping || !sb || ms?.readyState !== 'open') return;
    pumping = true;
    try {
      while (!closed && ms?.readyState === 'open') {
        await evictBehind(BUFFER_BEHIND_KEEP_S);
        if (closed || ms?.readyState !== 'open') break;

        const segIdx = findNextSegment();
        if (segIdx >= 0) {
          if (appendedFirst && bufferedAhead() >= bufferAheadTarget) {
            schedulePump(1000);
            break;
          }
          const seg = playlist.segments[segIdx];
          if (seg.seq > nextSeq) {
            if (appendedFirst) skippedAhead = true;
            nextSeq = seg.seq;
          }

          // Pipeline: start downloading the following segment while appending the current one.
          let bytesPromise;
          if (prefetched && prefetched.seq === seg.seq) {
            bytesPromise = prefetched.promise;
            prefetched = null;
          } else {
            clearPrefetch();
            bytesPromise = fetchChecked(seg.uri, true);
          }
          const bytes = await bytesPromise;
          if (closed || ms?.readyState !== 'open') break;

          if (segIdx + 1 < playlist.segments.length && bufferedAhead() + seg.duration < bufferAheadTarget) {
            startPrefetch(segIdx + 1);
          }

          await appendSegment(bytes);
          if (closed || ms?.readyState !== 'open') break;
          nextSeq = seg.seq + 1;

          if (!appendedFirst) {
            appendedFirst = true;
            if (sb.buffered.length && video.currentTime < sb.buffered.start(0) && sb.buffered.start(0) < 5) {
              try {
                video.currentTime = sb.buffered.start(0);
              } catch {}
            }
            onReady?.();
          } else {
            jumpGap(2.5);
          }
          continue;
        }

        if (playlist.ended) {
          if (ms.readyState === 'open' && !sb.updating) {
            try {
              ms.endOfStream();
            } catch {}
          }
          break;
        }

        // More segments are still being written by ffmpeg; wait briefly then refresh the playlist.
        const ahead = bufferedAhead();
        const waitMs = ahead < 6 ? 350 : ahead < 16 ? 750 : 1400;
        await sleep(waitMs);
        if (closed) break;
        const text = await fetchChecked(playlistUrl, false, PLAYLIST_TIMEOUT_MS);
        if (closed) break;
        playlist = parseM3u8(text, playlistUrl);
        updateTimeline(playlist);
      }
    } catch (err) {
      if (closed || err?.name === 'AbortError') return;
      if (err instanceof HlsHttpError) {
        return fail({ kind: 'http', status: err.status, message: err.message });
      }
      if (err instanceof TypeError || !navigator.onLine) {
        return fail({ kind: 'network', message: 'Connection lost while loading the video stream.' });
      }
      return fail({ kind: 'decode', message: err?.message || 'Could not append video segment.' });
    } finally {
      pumping = false;
    }
  }

  /**
   * Jump directly to a relative timestamp if ffmpeg has already produced that segment in the active
   * playlist, avoiding an expensive ffmpeg restart. Returns true if handled locally.
   */
  function seekTo(relSeconds) {
    if (closed || !sb || ms?.readyState !== 'open' || !playlist.segments.length) return false;
    const hit = playlist.segments.find((s) => {
      const span = segTimeline.get(s.seq);
      return span && relSeconds >= span.start - 0.1 && relSeconds < span.end;
    });
    if (!hit) return false;
    const span = segTimeline.get(hit.seq);
    if (!span) return false;
    clearPrefetch();
    skippedAhead = false;
    nextSeq = hit.seq;
    try {
      video.currentTime = Math.max(span.start, relSeconds);
    } catch {}
    schedulePump(0);
    return true;
  }

  const onTimeUpdate = () => {
    if (!closed && !pumping && findNextSegment() >= 0 && bufferedAhead() < bufferAheadTarget) {
      schedulePump(0);
    }
  };
  const onWaiting = () => {
    jumpGap(3.5);
    if (!closed && !pumping) schedulePump(0);
  };
  video.addEventListener('timeupdate', onTimeUpdate);
  video.addEventListener('waiting', onWaiting);

  // Lightweight stall watchdog: runs only while playing to avoid idle timer wakeups when paused.
  function stopWatchdog() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = 0;
    }
    stuckTicks = 0;
    lastWatchTime = -1;
  }
  function startWatchdog() {
    if (closed || watchdogTimer || video.paused || video.ended) return;
    watchdogTimer = setInterval(() => {
      if (closed || video.paused || video.ended) {
        stopWatchdog();
        return;
      }
      if (!appendedFirst) return;
      const now = video.currentTime;
      if (Math.abs(now - lastWatchTime) < 0.01) {
        stuckTicks++;
        if (stuckTicks >= 2) {
          if (jumpGap(3.5)) {
            stuckTicks = 0;
          } else if (stuckTicks >= 5 && bufferedAhead() > 1.5) {
            // Decoder wedged at a frame boundary while data is buffered ahead: nudge forward slightly.
            try {
              video.currentTime = now + 0.08;
              stuckTicks = 0;
            } catch {}
          }
          if (!pumping) schedulePump(0);
        }
      } else {
        stuckTicks = 0;
        lastWatchTime = now;
      }
    }, 500);
  }
  video.addEventListener('playing', startWatchdog);
  video.addEventListener('pause', stopWatchdog);
  video.addEventListener('ended', stopWatchdog);
  if (!video.paused && !video.ended) startWatchdog();

  (async () => {
    try {
      const text = await fetchChecked(playlistUrl, false, FIRST_PLAYLIST_TIMEOUT_MS);
      if (closed) return;
      playlist = parseM3u8(text, playlistUrl);
      updateTimeline(playlist);
      if (!playlist.initUrl || !playlist.segments.length) {
        return fail({ kind: 'decode', message: 'The playlist did not contain any playable segments.' });
      }
      nextSeq = playlist.segments[0].seq;
      const initBytes = await fetchChecked(playlist.initUrl, true);
      if (closed) return;

      const detectedMime = extractInitMime(initBytes);
      const mimeCandidates = [
        detectedMime,
        fallbackMime,
        'video/mp4; codecs="avc1.640029, mp4a.40.2"',
        'video/mp4; codecs="avc1.640028, mp4a.40.2"',
        'video/mp4; codecs="avc1.640028"',
      ].filter(Boolean);
      const mime = mimeCandidates.find((m) => {
        try {
          return MediaSource.isTypeSupported(m);
        } catch {
          return false;
        }
      });
      if (!mime) {
        return fail({ kind: 'unsupported', message: 'This browser cannot decode the fMP4 stream via MediaSource.' });
      }

      ms = new MediaSource();
      objectUrl = URL.createObjectURL(ms);
      await new Promise((resolve, reject) => {
        if (closed) return resolve();
        const onOpen = () => {
          ms.removeEventListener('sourceopen', onOpen);
          resolve();
        };
        ms.addEventListener('sourceopen', onOpen);
        abort.signal.addEventListener('abort', () => {
          ms.removeEventListener('sourceopen', onOpen);
          resolve();
        }, { once: true });
        try {
          video.src = objectUrl;
        } catch (err) {
          reject(err);
        }
      });
      if (closed || ms.readyState !== 'open') return;
      sb = ms.addSourceBuffer(mime);
      await runBufferOp((buf) => buf.appendBuffer(initBytes));
      if (closed) return;
      await pump();
    } catch (err) {
      if (closed || err?.name === 'AbortError') return;
      if (err instanceof HlsHttpError) {
        return fail({ kind: 'http', status: err.status, message: err.message });
      }
      if (err instanceof TypeError || !navigator.onLine) {
        return fail({ kind: 'network', message: 'Connection lost while starting the video stream.' });
      }
      return fail({ kind: 'decode', message: err?.message || 'Could not start HLS playback.' });
    }
  })();

  function destroy() {
    if (closed) return;
    closed = true;
    clearTimeout(pollTimer);
    stopWatchdog();
    clearPrefetch();
    abort.abort();
    video.removeEventListener('timeupdate', onTimeUpdate);
    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('playing', startWatchdog);
    video.removeEventListener('pause', stopWatchdog);
    video.removeEventListener('ended', stopWatchdog);
    if (ms && ms.readyState === 'open') {
      try {
        if (sb && !sb.updating) ms.endOfStream();
      } catch {}
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    sb = null;
    ms = null;
  }

  return { destroy, seekTo };
}
