// Libraries hidden to tidy up: left out of the side bar, Home, Search and Watchlist on every device, and shown again
// from Settings → Libraries. Unlike a lock (lock.js) this keeps nothing private: there is no PIN.
import { api, h, icon, toast } from './lib.js';
import { go, redraw, refreshLibraries } from './nav.js';

async function save(lib, hidden) {
  try {
    await api(`/api/libraries/${lib.id}/hidden`, { method: 'PUT', body: { hidden } });
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
  await refreshLibraries().catch(() => {});
  return true;
}

/**
 * Hides or shows a library and offers Undo. Hiding from the library's own page goes Home, and Undo goes back.
 * `after` redraws the page it was called from; without one the whole page is drawn again.
 */
export async function setLibraryHidden(lib, hidden, { after } = {}) {
  const from = location.hash;
  const leaves = hidden && from.split('?')[0] === `#/library/${lib.id}`;
  if (!await save(lib, hidden)) return;
  const refresh = () => (after && location.hash === from ? after() : redraw());
  if (leaves) go('/');
  else await refresh();
  toast(hidden ? `${lib.name} is hidden on every device.` : `${lib.name} is showing again.`, '', {
    label: 'Undo',
    async run() {
      if (!await save(lib, !hidden)) return;
      if (leaves) go(from.slice(1));
      else await refresh();
    },
  });
}

/** "Hide library" for a library page's toolbar, or nothing when it's hidden already. */
export function hideButton(lib) {
  return lib.hidden ? null : h('button.btn', { type: 'button', onclick: () => setLibraryHidden(lib, true) }, icon('eyeOff'), 'Hide library');
}

/** Says a library page opened by its address is hidden, with a way to show it. */
export function hiddenNote(lib) {
  return lib.hidden ? h('div.hidden-note', icon('eyeOff'), h('span', `${lib.name} is hidden on every device.`),
    h('button.btn.small', { type: 'button', onclick: () => setLibraryHidden(lib, false) }, 'Show library')) : null;
}
