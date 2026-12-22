// Shared artwork, card, shelf and spotlight UI primitives.
import { clock, episodeCode, h, icon, runtime, store } from './lib.js';
import { liveCard } from './live.js';
import { interactiveCard } from './browse.js';

const IMAGE_RETRY_MS = [2000, 6000, 15000];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const previewControls = new WeakMap();

export function wantsPreviews() {
  return store.get('previews', true) && !store.get('reduceMotion', false) && !reducedMotion.matches;
}

export function watchHref(it) {
  return `#/watch/${it.id}${it.position && !it.watched ? `?t=${Math.floor(it.position)}` : ''}`;
}

function bindPreview(cardEl, artEl) {
  const ctrl = previewControls.get(artEl);
  if (!ctrl) return cardEl;
  let hovered = false;
  let focused = false;
  let timer = 0;

  const schedule = () => {
    if (!wantsPreviews() || timer || ctrl.isShowing()) return;
    timer = setTimeout(() => {
      timer = 0;
      if ((hovered || focused) && cardEl.isConnected && wantsPreviews()) ctrl.show();
    }, 180);
  };
  const stop = () => {
    clearTimeout(timer);
    timer = 0;
    if (!hovered && !focused) ctrl.hide();
  };

  cardEl.addEventListener('pointerenter', () => { hovered = true; schedule(); });
  cardEl.addEventListener('pointerleave', () => { hovered = false; stop(); });
  cardEl.addEventListener('focusin', () => { focused = true; schedule(); });
  cardEl.addEventListener('focusout', () => { focused = false; stop(); });
  return cardEl;
}

export function art(src, label, { wide = false, progress = 0, watched = false, badge = null, playable = false, eager = false, animated = false, deferImage } = {}) {
  const animatedSrc = `${src}${src.includes('?') ? '&' : '?'}animated=1&v=2`;
  let showingPreview = false;
  const img = h('img', { alt: '', loading: eager || deferImage ? 'eager' : 'lazy', decoding: 'async' });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  // The server makes a thumbnail the first time it is asked for one, which can take a while on a slow disk
  // with a page full of cards waiting, and a phone drops requests when it locks or switches apps. Try again
  // a few times before settling for the title card. A changed address makes the browser really refetch.
  let tries = 0;
  let retryNumber = 0;
  const retry = () => {
    if (showingPreview) return;
    img.src = `${src}${src.includes('?') ? '&' : '?'}retry=${++retryNumber}`;
  };
  img.addEventListener('error', () => {
    if (showingPreview) {
      showingPreview = false;
      img.src = src;
      return;
    }
    if (tries >= IMAGE_RETRY_MS.length) {
      if (!deferImage) return img.remove();
      tries = 0;
      deferImage(img, retry, { afterRedraw: true });
      return;
    }
    setTimeout(() => {
      if (showingPreview) return;
      if (deferImage) deferImage(img, retry);
      else if (img.isConnected) retry();
    }, IMAGE_RETRY_MS[tries++]);
  });
  if (deferImage) deferImage(img, () => { if (!showingPreview) img.src = src; });
  else img.src = src;

  const el = h('div.art', { class: wide ? 'wide' : undefined },
    h('div.fallback', label),
    img,
    playable ? h('span.play-hint', { 'aria-hidden': 'true' }, icon('play')) : null,
    watched ? h('span.seen', { title: 'Watched', role: 'img', 'aria-label': 'Watched' }, icon('check')) : null,
    badge ? h('span.badge-count', { title: `${badge} unwatched`, 'aria-label': `${badge} unwatched` }, String(badge)) : null,
    progress > 0 && progress < 1
      ? h('div.bar', { role: 'img', 'aria-label': `${Math.round(progress * 100)}% watched` }, h('i', { style: { width: `${(progress * 100).toFixed(1)}%` } }))
      : null,
  );

  if (animated) {
    previewControls.set(el, {
      isShowing: () => showingPreview,
      show() {
        if (!img.isConnected) return;
        showingPreview = true;
        img.src = animatedSrc;
      },
      hide() {
        if (!showingPreview) return;
        showingPreview = false;
        if (img.isConnected) img.src = src;
      },
    });
  }
  return el;
}

export function movieCard(m, deferImage, opts) {
  return liveCard(m, (it, defer) => interactiveCard(it, drawMovieCard(it, defer, opts), watchHref), deferImage);
}

function drawMovieCard(m, deferImage, { showRuntime = false } = {}) {
  const meta = [m.year, showRuntime ? runtime(m.duration) : null].filter(Boolean).join(' · ');
  const artEl = art(m.image, m.title, { progress: m.duration ? m.position / m.duration : 0, watched: m.watched, animated: true, deferImage });
  const card = h('a.card', { href: `#/item/${m.id}` },
    artEl,
    h('div.card-title', m.title),
    h('div.card-meta', meta || '\u00a0'),
  );
  return bindPreview(card, artEl);
}

export function seriesCard(s, deferImage) {
  const left = s.episodes - s.watched;
  const artEl = art(s.image, s.title, { animated: true, watched: left === 0 && s.episodes > 0, badge: left > 0 && s.watched > 0 ? left : null, deferImage });
  const card = bindPreview(h('a.card', { href: `#/series/${s.id}` },
    artEl,
    h('div.card-title', s.title),
    h('div.card-meta', [s.year, `${s.episodes} episode${s.episodes === 1 ? '' : 's'}`].filter(Boolean).join(', ')),
  ), artEl);
  return interactiveCard(s, card, watchHref);
}

/** 16:9 card that plays straight away: used for continue watching, next up and episodes. */
export function frameCard(it, opts) {
  return liveCard(it, (x, defer) => interactiveCard(x, drawFrameCard(x, defer, opts), watchHref));
}

function drawFrameCard(it, deferImage, { play = true } = {}) {
  const isEp = it.kind === 'episode';
  const title = isEp ? it.seriesTitle ?? it.title : it.title;
  const meta = isEp ? [episodeCode(it), it.title].filter(Boolean).join('  ') : [it.year, runtime(it.duration)].filter(Boolean).join(', ');
  const left = it.duration && it.position ? `${clock(it.duration - it.position)} left` : null;
  const artEl = art(it.image, title, { wide: true, progress: it.duration ? it.position / it.duration : 0, watched: it.watched, playable: play, animated: true, deferImage });
  const card = h('a.card', { href: play ? watchHref(it) : `#/item/${it.id}` },
    artEl,
    h('div.card-title', title),
    h('div.card-meta', [meta, left].filter(Boolean).join(', ')),
  );
  return bindPreview(card, artEl);
}

let shelfSeq = 0;
/** A horizontal row of cards with Previous and Next buttons. The row itself stays natively scrollable. */
export function shelf(title, link, cards, frames = false, cleanups = null, seeAllName = null) {
  const headingId = `shelf-${++shelfSeq}`;
  const track = h('div.row', { class: frames ? 'frames' : undefined, role: 'list', 'aria-labelledby': headingId });
  // Wrap rather than set role on the card itself, which would hide that it is a link.
  for (const c of cards) track.append(h('div.slot', { role: 'listitem' }, c));
  const prev = h('button.shelf-btn', { type: 'button', 'aria-label': `Previous: ${title}`, disabled: true, onclick: () => page(-1) }, icon('left'));
  const next = h('button.shelf-btn', { type: 'button', 'aria-label': `Next: ${title}`, onclick: () => page(1) }, icon('right'));
  const nav = h('div.shelf-nav', prev, next);

  // Scroll to the first card that is cut off, measured from the cards themselves rather than a fixed width.
  function page(dir) {
    const box = track.getBoundingClientRect();
    const items = [...track.children];
    const target = dir > 0
      ? items.find((c) => c.getBoundingClientRect().right > box.right + 1)
      : items.findLast((c) => c.getBoundingClientRect().left < box.left - 1);
    if (!target) return;
    const r = target.getBoundingClientRect();
    track.scrollBy({ left: dir > 0 ? r.left - box.left : r.right - box.right, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }

  let frame = 0;
  function sync() {
    frame = 0;
    const max = track.scrollWidth - track.clientWidth;
    const atStart = track.scrollLeft <= 1;
    const atEnd = track.scrollLeft >= max - 1;
    nav.hidden = max <= 1;
    track.classList.toggle('fade-start', !atStart);
    track.classList.toggle('fade-end', !atEnd && max > 1);
    // A button that disables under focus would drop focus to the page; hand it to its partner.
    if (atStart && document.activeElement === prev) next.focus();
    if (atEnd && document.activeElement === next) prev.focus();
    prev.disabled = atStart;
    next.disabled = atEnd;
  }
  const schedule = () => (frame ||= requestAnimationFrame(sync));
  track.addEventListener('scroll', schedule, { passive: true });
  const observer = new ResizeObserver(schedule);
  observer.observe(track);
  cleanups?.push(() => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  });

  return h('section.shelf',
    h('div.shelf-head',
      h('h2', { id: headingId }, title),
      h('div.shelf-tools', link ? h('a.see-all', { href: link, 'aria-label': `See all ${seeAllName || title}` }, 'See all') : null, nav),
    ),
    track,
  );
}

/** A heading over a wrapping grid of cards, laid out like a library page. Used for search results. */
export function gridSection(title, cards, frames = false) {
  return h('section.shelf',
    h('div.shelf-head', h('h2', title)),
    h('div.grid', { class: frames ? 'frames' : undefined }, cards),
  );
}

/** The large panel at the top of Home: whatever the viewer is most likely to want next. */
export function spotlight(it, eyebrow) {
  if (!it.kind) return drawSpotlight(it, null, eyebrow);
  return liveCard(it, (x, defer) => drawSpotlight(x, defer, eyebrow));
}

function drawSpotlight(it, deferImage, eyebrow) {
  const isEp = it.kind === 'episode';
  const title = isEp ? it.seriesTitle ?? it.title : it.title;
  const sub = !it.kind ? `${it.episodes} episodes` : isEp ? [episodeCode(it), it.title].filter(Boolean).join('  ') : [it.year, runtime(it.duration)].filter(Boolean).join(', ');
  const progress = it.duration && it.position ? Math.min(1, it.position / it.duration) : 0;
  const resume = progress > 0 && !it.watched;
  return h('section.spotlight', { 'aria-label': eyebrow },
    h('div.backdrop', h('img', { src: it.image, alt: '' })),
    h('div.spotlight-info',
      h('div.eyebrow', eyebrow),
      h('h2.spotlight-title', title),
      sub ? h('div.spotlight-sub', sub) : null,
      resume
        ? h('div.spotlight-progress',
            h('div.meter', { role: 'img', 'aria-label': `${Math.round(progress * 100)}% watched` }, h('i', { style: { width: `${(progress * 100).toFixed(1)}%` } })),
            h('span', `${clock(it.duration - it.position)} left`))
        : null,
      h('div.actions',
        it.kind ? h('a.btn.primary.large', { href: watchHref(it) }, icon('play'), resume ? 'Resume' : 'Play') : null,
        h('a.btn.large.glass', { href: !it.kind ? `#/series/${it.id}` : isEp && it.seriesId ? `#/series/${it.seriesId}` : `#/item/${it.id}` }, icon('info'), isEp ? 'Show details' : 'Details'),
      ),
    ),
    h('a.spotlight-art', { href: it.kind ? watchHref(it) : `#/series/${it.id}`, tabIndex: -1, 'aria-hidden': 'true' }, art(it.image, title, { wide: true, playable: true, eager: true, deferImage })),
  );
}
