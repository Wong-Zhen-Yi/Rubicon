import { api, clock, fill, h, store } from './lib.js';
import { ENHANCE_LABELS } from './enhance.js';

export function seekPreview(host, id, duration) {
  const image = h('img', { alt: '', hidden: true });
  const time = h('div');
  host.append(image, time);
  let timer, current = -1;
  image.onload = () => { image.hidden = false; };
  image.onerror = () => { image.hidden = true; };
  function show(ratio) {
    host.hidden = false;
    host.style.left = 'clamp(78px, ' + ratio * 100 + '%, 100% - 78px)';
    time.textContent = clock(ratio * duration);
    const slot = Math.min(119, Math.floor(ratio * 120));
    if (!duration || slot === current) return;
    current = slot;
    clearTimeout(timer);
    image.hidden = true;
    timer = setTimeout(() => {
      if (host.isConnected && !host.hidden) image.src = '/api/items/' + id + '/frames/' + slot;
      else current = -1;
    }, 130);
  }
  return { show, stop() { clearTimeout(timer); image.removeAttribute('src'); } };
}

export function subtitleStyle(subs, update) {
  const settings = store.get('textStyle', { size: 100, background: 72, lift: 0 });
  let delay = 0;
  function apply() {
    subs.style.setProperty('--text-scale', settings.size / 100);
    subs.style.setProperty('--text-bg', settings.background + '%');
    subs.style.transform = 'translateY(-' + settings.lift + 'vh)';
  }
  apply();
  function control(name, key, min, max, step, unit) {
    const initial = key === 'delay' ? delay : settings[key];
    const value = h('output', initial + unit);
    const input = h('input', { type: 'range', min, max, step, value: initial, 'aria-label': name, oninput() {
      const n = input.valueAsNumber;
      value.textContent = n + unit;
      if (key === 'delay') delay = n;
      else {
        settings[key] = n;
        store.set('textStyle', settings);
        apply();
      }
      update();
    } });
    return h('label.field', name, value, input);
  }
  return {
    offset: () => delay,
    panel: () => h('div.text-controls',
      control('Size', 'size', 75, 175, 5, '%'),
      control('Background', 'background', 0, 100, 1, '%'),
      control('Raise by', 'lift', 0, 40, 1, '%'),
      control('Delay for this video', 'delay', -10, 10, 0.1, 's'),
      h('p.small.muted', 'Applies to text subtitles. Positive delay shows dialogue later.')),
  };
}

export async function chapterList(host, id, seek) {
  fill(host, 'Reading chapters…');
  try {
    const chapters = await api('/api/items/' + id + '/chapters');
    fill(host, chapters.length ? chapters.map(({ start, title }, i) =>
      h('button', { type: 'button', role: 'menuitem', onclick: () => seek(start) }, clock(start), '  ', title || 'Chapter ' + (i + 1)))
      : 'No chapters in this video.');
  } catch { fill(host, 'Could not read chapters.'); }
}

export function statsPanel(video, plan, media, status, { enhanceMode = 'off' } = {}) {
  const panel = h('dl.kv');
  function row(label, value) { panel.append(h('dt', label), h('dd', String(value ?? '—'))); }
  row('Playback', plan?.mode);
  row('Transport', plan?.transport);
  row('Source', [media.video?.codec, media.video?.height && media.video.height + 'p'].filter(Boolean).join(' ') || '—');
  row('Output', video.videoWidth ? video.videoWidth + ' × ' + video.videoHeight : '—');
  if (enhanceMode && enhanceMode !== 'off') row('Enhancement', ENHANCE_LABELS[enhanceMode] ?? enhanceMode);
  const quality = video.getVideoPlaybackQuality?.();
  row('Dropped frames', quality?.droppedVideoFrames);
  let buffered = 0;
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) buffered = video.buffered.end(i) - video.currentTime;
  }
  row('Buffered', buffered.toFixed(1) + ' s');
  status.then((s) => {
    if (s?.hwAccel) row('Encoder', s.hwFallback ? 'Software fallback' : s.hwAccel);
    if (plan?.reasons?.includes('upscale') || s?.upscaleFallback) {
      row('Server upscaling', s?.upscaleFallback ? 'Fallback (off)' : 'Active (libplacebo)');
    }
  });
  return panel;
}
