// Small helpers shared by every view. No framework: views build DOM with h() and return it.

import { ISO2 } from './languages.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Listings already loaded, as the bytes that came, so asking again costs one small answer while nothing has changed.
 * The server is always asked, and it never tags what an unlocked folder shows, so none of that is kept (src/lock.ts).
 */
let held = new Map(); // path → { tag, json }, longest unused first
/** For all of them together. A library of 20,000 movies is 7.6 MB. */
const HELD_MAX_BYTES = 8_000_000;

function hold(store, path, tag, json) {
  store.delete(path);
  store.set(path, { tag, json });
  let bytes = 0;
  for (const x of store.values()) bytes += x.json.byteLength;
  for (const [old, x] of store) {
    if (bytes <= HELD_MAX_BYTES) break;
    store.delete(old);
    bytes -= x.json.byteLength;
  }
}

const parseJson = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

/** Drops them all, and what is still on its way: for when folders lock or unlock, or this device is unpaired. */
export function forgetListings() {
  held = new Map();
}

/** `background` marks automatic page requests so they do not keep folders unlocked. */
export async function api(path, { method = 'GET', body, keepalive, signal, background } = {}) {
  const store = held;
  const had = method === 'GET' ? store.get(path) : undefined;
  const res = await fetch(path, {
    method,
    keepalive,
    signal,
    credentials: 'same-origin',
    headers: {
      'X-Requested-With': 'rubicon',
      ...(background ? { 'X-Rubicon-Background': '1' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(had ? { 'If-None-Match': had.tag } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (had && res.status === 304) {
    hold(store, path, res.headers.get('ETag') ?? had.tag, had.json);
    return parseJson(had.json);
  }
  if (had) store.delete(path);
  let data = null;
  try {
    const tag = method === 'GET' && res.ok ? res.headers.get('ETag') : null;
    if (tag) {
      const json = await res.arrayBuffer();
      data = parseJson(json);
      hold(store, path, tag, json);
    } else data = await res.json();
  } catch {}
  if (!res.ok) {
    if (res.status === 401) forgetListings();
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
  file: 'M6 3h8l4 4v14H6zM14 3v5h4',
  drive: 'M5 4h14l3 10v6H2v-6zM2 14h20M6 17h2',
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
  mini: 'M3 5h18v14H3zM12 11h7v6h-7z',
  sort: 'M7 4v16M3 8l4-4 4 4M17 20V4m-4 12 4 4 4-4',
  expand: 'M15 4h5v5M20 4l-6 6M9 20H4v-5M4 20l6-6',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  translate: 'M3 5h11M8.5 3v2M5 5c1 4 3.5 6.5 7 8M12 5c-1 4-3.5 6.5-7 8M12 21l4.5-10 4.5 10M13.5 18h6',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  list: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2M14 18v2h2M18 18h2v2',
  phone: 'M8 2h8a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM11 18h2',
  laptop: 'M5 5h14v10H5zM2 19h20',
  close: 'M6 6l12 12M18 6 6 18',
  left: 'M15 18l-6-6 6-6',
  right: 'M9 18l6-6-6-6',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9h.01',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  cube: 'M12 2.5 20.5 7v10L12 21.5 3.5 17V7zM3.5 7 12 11.5 20.5 7M12 11.5v10',
  wire: 'M4 19 12 4l8 15zM8 11.5h8M12 4v15M4 19l8-7.5 8 7.5',
  rig: 'M12 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 7v5M6 9.5h12M12 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM10.6 15.4 6.5 21M13.4 15.4 17.5 21',
  recenter: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eyeOff: 'M4 4l16 16M9.9 5.2A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.8M6.5 6.7A16 16 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 5-1.3M10 10a3 3 0 0 0 4 4',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4M12 15v2',
  unlock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 7.5-2M12 15v2',
  palette: 'M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h5a4 4 0 0 0 4-4 5 5 0 0 0-9-5zM7.5 11.5h.01M10 8h.01M14.5 8h.01',
  server: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
  copy: 'M9 9h10v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  chevron: 'M9 6l6 6-6 6',
  spark: 'M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9z',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  reset: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  scissors: 'M6 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  video: 'M3 6h12v12H3zM15 10l6-4v12l-6-4',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6',
  broadcast: 'M12 12m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M16.24 7.76a6 6 0 0 1 0 8.48M7.76 16.24a6 6 0 0 1 0-8.48M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14',
  panelLeft: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 3v18',
  panelRight: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM15 3v18',
  chevronsLeft: 'M11 17l-5-5 5-5M18 17l-5-5 5-5',
  chevronsRight: 'M13 17l5-5-5-5M6 17l5-5-5-5',
};

/** The icon for a library of this type. */
export function libraryIcon(type) {
  return type === 'movies' ? 'film' : type === 'photos' ? 'image' : type === 'models' ? 'cube' : 'tv';
}

/** "1 movie", "3 shows", "120 photos", "8 models". */
export function libraryCount(lib) {
  const noun = { movies: ['movie', 'movies'], shows: ['show', 'shows'], photos: ['photo', 'photos'], models: ['model', 'models'] }[lib.type] ?? ['item', 'items'];
  return `${lib.count.toLocaleString()} ${noun[lib.count === 1 ? 0 : 1]}`;
}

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

/** @param {number | null | undefined} sec */
export function runtime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  if (sec < 60) return `${Math.max(1, Math.floor(sec))} sec`;
  const m = Math.round(sec / 60);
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

/** Read a message out to screen readers without moving focus. Use assertive for failures. */
export function announce(message, { assertive = false } = {}) {
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message, assertive ? { priority: 'high' } : undefined);
    return;
  }
  const live = document.getElementById(assertive ? 'announcer-assertive' : 'announcer');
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

/** Shows a passing message. `action` adds a button to it: `{ label, run }`. */
export function toast(message, kind = '', action = null) {
  // Never toast behind a modal: it would be inert and missed. Wait until it closes.
  const modal = document.querySelector('dialog:modal');
  if (modal) {
    modal.addEventListener('close', () => toast(message, kind, action), { once: true });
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
    }, kind === 'error' || action ? 8000 : 4500);
  };
  const el = h('div.toast', {
    class: kind || undefined,
    ...(kind === 'error' ? { role: 'alert' } : {}),
  },
    h('span.toast-text', message),
    action ? h('button.toast-action', { type: 'button', onclick: () => { dismiss(); action.run(); } }, action.label) : null,
    h('button.toast-close', { type: 'button', 'aria-label': 'Dismiss notification', onclick: dismiss }, icon('close')),
  );
  host.append(el);
  while (host.childElementCount > 3) host.firstElementChild.remove();
  raiseToasts(host);
  // Error toasts use role=alert (assertive); success stays on the polite announcer.
  if (kind !== 'error') announce(message);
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

/**
 * View choices kept on the server for the whole household (library sort, list or grid), so they survive a
 * window that was closed by force or cleared browser data, and follow you between devices. This browser's
 * copy is the fallback while the server is unreachable, and for choices made before they were kept there.
 */
let serverPrefs = null;
let prefsLoading = null;
export const prefs = {
  load() {
    prefsLoading ??= api('/api/prefs').then((p) => { serverPrefs = p ?? {}; }, () => { prefsLoading = null; });
    return prefsLoading;
  },
  get(key, fallback) {
    if (serverPrefs && Object.hasOwn(serverPrefs, key)) return serverPrefs[key];
    return store.get(key, fallback);
  },
  set(key, value) {
    store.set(key, value);
    if (serverPrefs) serverPrefs[key] = value;
    api(`/api/prefs/${encodeURIComponent(key)}`, { method: 'PUT', body: { value } }).catch(() => {});
  },
};

export function emptyState(title, text, ...actions) {
  return h('div.empty', h('span.empty-symbol', icon('info')), h('h2', title), text ? h('p', { style: { margin: 0 } }, text) : null, ...actions);
}

export function tileSizePicker(page, key) {
  const picker = h('select.tile-size', { 'aria-label': 'Thumbnail size', title: 'Thumbnail size' },
    h('option', { value: 'small' }, 'Small tiles'),
    h('option', { value: 'medium' }, 'Medium tiles'),
    h('option', { value: 'large' }, 'Large tiles'));
  picker.value = store.get(key, 'medium');
  page.dataset.tiles = picker.value;
  picker.addEventListener('change', () => {
    page.dataset.tiles = picker.value;
    store.set(key, picker.value);
  });
  return picker;
}

const storeCache = new Map();
const STORE_MISSING = Symbol('missing');
if (typeof window !== 'undefined') {
  window.addEventListener('storage', () => storeCache.clear());
}

export const store = {
  get(key, fallback) {
    if (storeCache.has(key)) {
      const cached = storeCache.get(key);
      return cached === STORE_MISSING ? fallback : cached;
    }
    try {
      // ovs.*: settings saved before the rename to Rubicon.
      const v = localStorage.getItem('rubicon.' + key) ?? localStorage.getItem('ovs.' + key);
      if (v === null) {
        storeCache.set(key, STORE_MISSING);
        return fallback;
      }
      const parsed = JSON.parse(v);
      storeCache.set(key, parsed);
      return parsed;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    storeCache.set(key, value);
    try {
      localStorage.setItem('rubicon.' + key, JSON.stringify(value));
    } catch {}
  },
};

/** Orders names the way people do ("Part 2" before "Part 10"). localeCompare with options sets up a collator for every pair. */
export const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

/** Cards added to a long list at a time, and how far below the screen, in pixels, its end is kept. */
const LIST_BATCH = 80;
const LIST_AHEAD = 800;

/**
 * A long list in `host`, built as its end nears the screen, so a library of thousands of folders opens and sorts at
 * once. `show` takes its sections: each has an element `el` and, for one with cards, the `items`, the element inside
 * it that holds their cards (`body`), and `card(item)`, which makes one. `onAdd` runs after cards are added.
 */
export function longList(host, onAdd = () => {}) {
  const end = h('div.photo-more', { 'aria-hidden': 'true' });
  let sections = [];
  let at = 0; // the section being filled, and how many of its cards are there
  let added = 0;

  const add = (room = LIST_BATCH) => {
    while (at < sections.length && room > 0) {
      const { el, body, items = [], card } = sections[at];
      if (!added) end.before(el);
      const next = items.slice(added, added + room);
      body?.append(...next.map(card));
      added += next.length;
      room -= next.length + 1;
      if (added < items.length) break;
      at++;
      added = 0;
    }
    end.hidden = at >= sections.length;
    // Watching it afresh reports an end that is still near the screen, as on a very tall one.
    observer.unobserve(end);
    if (!end.hidden) observer.observe(end);
    onAdd();
  };
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) add();
  }, { rootMargin: `${LIST_AHEAD}px 0px` });

  /** Builds enough to scroll to `y`. A list that isn't on the page has no height to go by, and is left as it is. */
  const reach = (y) => {
    while (!end.hidden && end.getClientRects().length && end.getBoundingClientRect().top + scrollY < y + innerHeight + LIST_AHEAD) add();
  };
  // End goes to the end of the whole list, not of the part built so far.
  const onKey = (e) => {
    if (e.key === 'End' && !e.defaultPrevented && !end.hidden && !e.target.closest?.('input, select, textarea')) add(Infinity);
  };
  addEventListener('keydown', onKey);

  return {
    reach,
    show(next) {
      // A folder pinned or a project closed far down the page leaves the scroll alone: the page keeps its height
      // meanwhile, and the browser doesn't follow the cards as they come back.
      const { style: page } = document.documentElement;
      page.overflowAnchor = 'none';
      host.style.minHeight = `${host.offsetHeight}px`;
      sections = next;
      at = 0;
      added = 0;
      host.replaceChildren(end);
      add();
      reach(scrollY);
      host.style.minHeight = '';
      page.overflowAnchor = '';
    },
    stop() {
      observer.disconnect();
      removeEventListener('keydown', onKey);
    },
  };
}
