// Small helpers shared by every view. No framework: views build DOM with h() and return it.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body, keepalive } = {}) {
  const res = await fetch(path, {
    method,
    keepalive,
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'rubicon', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/me' && !path.startsWith('/api/pair/redeem')) {
      window.dispatchEvent(new CustomEvent('rubicon:signed-out'));
    }
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status}).`);
  }
  return data;
}

/** h('a.card', {href}, child, ...) — tag with optional .classes, attributes, then children. */
export function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

/** Replace an element's children; skips null/false and flattens arrays like h() does. */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : String(c));
  }
}

const ICONS = {
  home: 'M4 11 12 4l8 7v9h-5v-6H9v6H4z',
  film: 'M4 4h16v16H4zM8 4v16M16 4v16M4 8h4M4 12h4M4 16h4M16 8h4M16 12h4M16 16h4',
  tv: 'M3 6h18v12H3zM8 21h8M12 18v3',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  out: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  play: 'M7 4v16l13-8z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  back: 'M15 18l-6-6 6-6',
  check: 'M5 12l5 5L20 7',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  up: 'M12 19V5M5 12l7-7 7 7',
  prev: 'M11 7 4 12l7 5zM20 7l-7 5 7 5z',
  next: 'M13 7l7 5-7 5zM4 7l7 5-7 5z',
  rew: 'M11 7 4 12l7 5zM20 7l-7 5 7 5z',
  fwd: 'M13 7l7 5-7 5zM4 7l7 5-7 5z',
  rew10: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  fwd10: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  autoplayOn: 'M7 6h10a6 6 0 0 1 0 12H7a6 6 0 0 1 0-12z',
  autoplayOff: 'M7 6h10a6 6 0 0 1 0 12H7a6 6 0 0 1 0-12z',
  vol: 'M4 9h4l5-4v14l-5-4H4zM16 8a5 5 0 0 1 0 8',
  mute: 'M4 9h4l5-4v14l-5-4H4zM17 9l5 6M22 9l-5 6',
  cc: 'M3 5h18v14H3zM10 10.5a2 2 0 1 0 0 3M16 10.5a2 2 0 1 0 0 3',
  audio: 'M9 18V6l11-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  quality: 'M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M11 16v4',
  full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  exitfull: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2M14 18v2h2M18 18h2v2',
  phone: 'M8 2h8a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM11 18h2',
  laptop: 'M5 5h14v10H5zM2 19h20',
  close: 'M6 6l12 12M18 6 6 18',
  left: 'M15 18l-6-6 6-6',
  right: 'M9 18l6-6-6-6',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01',
  menu: 'M3 6h18M3 12h18M3 18h18',
  pip: 'M3 5h18v14H3zM12 11h7v6h-7z',
  minimize: 'M6 9l6 6 6-6',
  expand: 'M18 15l-6-6-6 6',
  speed: 'M12 4a8 8 0 1 0 8 8M12 12l4-4M12 8v1',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  unlock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 7.5-2',
  sleep: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  loop: 'M17 2l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3',
  theater: 'M3 6h18v12H3z',
  stats: 'M4 20V10M10 20V4M16 20v-7M22 20v-4',
  dots: 'M12 6h.01M12 12h.01M12 18h.01',
  crop: 'M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3',
  ambient: 'M12 3v3M12 18v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M3 12h3M18 12h3M4.9 19.1 7 17M17 7l2.1-2.1M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  playNext: 'M4 6h12M4 12h12M4 18h8M16 15l5 3-5 3z',
  grid2: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list1: 'M3 5h18v5H3zM3 14h18v5H3z',
};

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name] ?? '');
  if (name === 'play') p.setAttribute('fill', 'currentColor');
  svg.append(p);
  if (name === 'rew10' || name === 'fwd10') {
    const label = document.createElementNS(ns, 'text');
    label.setAttribute('x', '12');
    label.setAttribute('y', '15.2');
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('font-size', '8.2');
    label.setAttribute('font-weight', '700');
    label.setAttribute('fill', 'currentColor');
    label.setAttribute('stroke', 'none');
    label.textContent = '10';
    svg.append(label);
  } else if (name === 'autoplayOn' || name === 'autoplayOff') {
    const knob = document.createElementNS(ns, 'circle');
    knob.setAttribute('cx', name === 'autoplayOn' ? '16.5' : '7.5');
    knob.setAttribute('cy', '12');
    knob.setAttribute('r', '3.2');
    knob.setAttribute('fill', 'currentColor');
    knob.setAttribute('stroke', 'none');
    svg.append(knob);
  }
  return svg;
}

export function clock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function runtime(sec) {
  if (!sec) return null;
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim();
}

export function bytes(n) {
  if (!n) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i > 1 ? 1 : 0)} ${units[i]}`;
}

export function resolutionLabel(height) {
  if (!height) return null;
  if (height >= 2000) return '4K';
  if (height >= 1400) return '1440p';
  if (height >= 1000) return '1080p';
  if (height >= 700) return '720p';
  if (height >= 560) return '576p';
  return `${height}p`;
}

export function episodeCode(item) {
  if (item.season == null && item.episode == null) return '';
  const s = item.season != null ? `S${String(item.season).padStart(2, '0')}` : '';
  const e = item.episode != null ? `E${String(item.episode).padStart(2, '0')}` : '';
  return s + e;
}

const LANGS = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });
const ISO2 = { eng: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', pol: 'pl', tur: 'tr', ara: 'ar', hin: 'hi', tha: 'th', vie: 'vi', ind: 'id', may: 'ms', msa: 'ms', heb: 'he', gre: 'el', ell: 'el', cze: 'cs', ces: 'cs', hun: 'hu', rum: 'ro', ron: 'ro', ukr: 'uk' };
export function languageName(code) {
  if (!code || code === 'und') return null;
  try {
    return LANGS.of(ISO2[code] ?? code) ?? code;
  } catch {
    return code;
  }
}

// ---------- Announcements and toasts ----------
const canPopover = Object.hasOwn(HTMLElement.prototype, 'popover');

/** Read a message out to screen readers without moving focus. */
export function announce(message) {
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
    return;
  }
  const live = document.getElementById('announcer');
  if (!live) return;
  // Clear first so the same message twice in a row is still announced.
  live.textContent = '';
  setTimeout(() => (live.textContent = message), 50);
}

let toastRegion = null;
function toastHost() {
  if (toastRegion?.isConnected) return toastRegion;
  // One named region, always in the same place, so assistive tech users can find past messages.
  toastRegion = h('div.toasts', { role: 'region', 'aria-label': 'Notifications' });
  if (canPopover) toastRegion.setAttribute('popover', 'manual');
  document.body.append(toastRegion);
  return toastRegion;
}

/** Raise the region above anything else in the top layer (dialogs, the full-screen player). */
function raiseToasts(host) {
  if (!canPopover) return;
  if (host.matches(':popover-open')) host.hidePopover();
  if (host.childElementCount) host.showPopover();
}

export function toast(message, kind = '') {
  // Never toast behind a modal: it would be inert and missed. Wait until it closes.
  const modal = document.querySelector('dialog:modal');
  if (modal) {
    modal.addEventListener('close', () => toast(message, kind), { once: true });
    return;
  }
  const host = toastHost();
  let timer = 0;
  const dismiss = () => {
    clearTimeout(timer);
    const hadFocus = el.contains(document.activeElement);
    const next = el.nextElementSibling ?? el.previousElementSibling;
    el.remove();
    if (hadFocus) next?.querySelector('button')?.focus();
    if (!host.childElementCount && canPopover && host.matches(':popover-open')) host.hidePopover();
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Wait while the pointer or focus is on the toast.
      if (el.matches(':hover, :focus-within')) arm();
      else dismiss();
    }, kind === 'error' ? 8000 : 4500);
  };
  const el = h('div.toast', { class: kind || undefined },
    h('span.toast-text', message),
    h('button.toast-close', { type: 'button', 'aria-label': 'Dismiss notification', onclick: dismiss }, icon('close')),
  );
  host.append(el);
  while (host.childElementCount > 3) host.firstElementChild.remove();
  raiseToasts(host);
  announce(message);
  arm();
}

// ---------- Confirm ----------
let dialogSeq = 0;
/** Unique id for aria-labelledby. */
export function uid(prefix = 'rubicon') {
  return `${prefix}-${++dialogSeq}`;
}

/** A styled replacement for window.confirm(). Resolves true when the user confirms. */
export function confirmDialog({ title, text, confirm = 'Confirm', cancel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const titleId = uid('confirm');
    const textId = uid('confirm-text');
    const dialog = h('dialog.confirm', { 'aria-labelledby': titleId, 'aria-describedby': text ? textId : undefined, closedby: 'any' },
      h('form.form', { method: 'dialog' },
        h('h1', { id: titleId }, title),
        text ? h('p.muted', { id: textId, style: { margin: 0 } }, text) : null,
        h('div.dialog-actions',
          // The safe choice gets focus, so a stray Enter doesn't destroy anything.
          h('button.btn.ghost', { value: 'cancel', autofocus: true }, cancel),
          h(danger ? 'button.btn.danger-solid' : 'button.btn.primary', { value: 'confirm' }, confirm),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      const ok = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      dialog.remove();
      resolve(ok);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export const store = {
  get(key, fallback) {
    try {
      // ovs.*: settings saved before the rename to Rubicon.
      const v = localStorage.getItem('rubicon.' + key) ?? localStorage.getItem('ovs.' + key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('rubicon.' + key, JSON.stringify(value));
    } catch {}
  },
};
