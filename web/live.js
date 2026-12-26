// Watch state pushed from the server, so this page follows what other devices do. If the stream can't be
// opened, pages simply show what they loaded, as they always have.

/**
 * Listens while the page is on screen: a hidden tab or a phone in a pocket holds no connection, and catches up
 * when it is looked at again. `onChange` gets a list of { itemId, position, resume, watched, updatedAt }.
 * `jobs` (pageStream in live-jobs.js) gets the build jobs that come on the same stream, and hears when it opens
 * and drops.
 */
export function watchLive(onChange, jobs) {
  let source = null;
  let wanted = false;
  // Server time of the last event, to ask for what was missed. Null when just starting: the page is about to
  // load everything anyway.
  let since = null;

  function open() {
    if (!wanted || source || document.hidden || !window.EventSource) return;
    const es = new EventSource(`/api/events${since === null ? '' : `?since=${since}`}`);
    source = es;
    since ??= 0; // If this is interrupted before the first event, ask for everything.
    const on = (type, fn) => es.addEventListener(type, (e) => {
      if (source !== es) return;
      let data;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      since = e.lastEventId || since;
      fn(data);
    });
    on('ready', (data) => jobs.opened(data.jobs === true));
    on('watch', (data) => onChange(data.items));
    on('jobs', (data) => jobs.received(data));
    // After a dropped connection the browser reconnects by itself. After a refusal it gives up, and this
    // waits for the page to be looked at again.
    es.onerror = () => {
      if (source !== es) return;
      const refused = es.readyState === EventSource.CLOSED;
      if (refused) source = null;
      jobs.dropped(refused);
    };
  }

  function close() {
    source?.close();
    source = null;
    jobs.dropped(false);
  }

  document.addEventListener('visibilitychange', () => (document.hidden ? close() : open()));
  return {
    start() {
      wanted = true;
      open();
    },
    stop() {
      wanted = false;
      since = null;
      close();
    },
  };
}

// ---------- Redrawing in place ----------
const cards = new WeakMap(); // element → { it, build, drawn }
const noImage = () => {}; // The redrawn card keeps the artwork already on screen.
const stateOf = (it) => `${it.position}|${it.watched}`;

/** Builds an element that shows an item with `build(it, deferImage)`, and lets live changes redraw it. */
export function liveCard(it, build, deferImage) {
  const el = build(it, deferImage);
  el.dataset.item = it.id;
  cards.set(el, { it, build, drawn: stateOf(it) });
  return el;
}

/** Runs `redraw`, which replaces what is inside `el`, and puts keyboard focus back where it was. */
export function keepFocus(el, redraw) {
  const controls = () => [...el.querySelectorAll('a, button, input, summary')];
  const at = controls().indexOf(document.activeElement);
  redraw();
  if (at >= 0) controls()[at]?.focus({ preventScroll: true });
}

/** Copies a change onto the item a view is holding. */
export function applyChange(it, change) {
  it.position = change.resume;
  it.watched = !!change.watched;
  it.lastWatchedAt = it.watched || it.position ? change.updatedAt : null;
}

/** Redraws every card on the page that shows one of these items. */
export function redrawCards(changes) {
  for (const change of changes) {
    for (const el of document.querySelectorAll(`[data-item="${Number(change.itemId)}"]`)) {
      const card = cards.get(el);
      if (!card) continue;
      applyChange(card.it, change);
      // A menu that is open stays open; the card catches up with the next change.
      if (card.drawn === stateOf(card.it) || el.querySelector('details[open]')) continue;
      card.drawn = stateOf(card.it);
      const fresh = card.build(card.it, noImage);
      const images = [...el.querySelectorAll('img')];
      fresh.querySelectorAll('img').forEach((img, i) => (images[i] ? img.replaceWith(images[i]) : img.remove()));
      keepFocus(el, () => el.replaceChildren(...fresh.childNodes));
      if (fresh.hasAttribute('href')) el.setAttribute('href', fresh.getAttribute('href'));
    }
  }
}

/**
 * For views that list items by watch state. Calls `refresh` soon after an item is started, finished or
 * unmarked, and not for every few seconds of progress after that. `items` is what the view already shows.
 */
export function onStateChange(items, refresh) {
  const kind = (position, watched) => (watched ? 'watched' : position > 0 ? 'started' : 'unwatched');
  const seen = new Map(items.map((it) => [it.id, kind(it.position, it.watched)]));
  let timer = 0;
  return {
    handle(changes) {
      let changed = false;
      for (const c of changes) {
        const now = kind(c.resume, c.watched);
        if (seen.get(c.itemId) !== now) changed = true;
        seen.set(c.itemId, now);
      }
      if (!changed) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 500);
    },
    cancel: () => clearTimeout(timer),
  };
}
