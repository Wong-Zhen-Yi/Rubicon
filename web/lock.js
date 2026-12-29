// Folders locked with a PIN (src/lock.ts). Each locked folder has its own 6-digit PIN. Entering it shows that folder
// on this device only, until the device is idle for 15 minutes, "Lock now" is pressed or the browser closes. The
// server hides locked folders; nothing on disk changes. This device only ever hears about folders it has unlocked.
import { api, confirmDialog, fill, forgetListings, h, icon, store, toast, uid } from './lib.js';
import { chooseStorage } from './storage.js';
import { copyChip, sectionHeader, settingCard, settingRow, statusPill, switchRow } from './settings-ui.js';

export const lockState = { unlocked: [], lockedCount: 0, expiresIn: null, retryAfter: 0, pausedForEveryone: false, canReset: false };
const listeners = new Set();
const statusListeners = new Set();
let expiryTimer;

export const LOCK_REMINDERS_DEFAULT = true;

/** Whether subtle locked-folder reminders are shown in the sidebar, Home, Libraries, and Search. */
export function lockRemindersEnabled() {
  return Boolean(store.get('lockReminders', LOCK_REMINDERS_DEFAULT));
}

export function setLockReminders(enabled) {
  store.set('lockReminders', Boolean(enabled));
  notifyStatus();
}

/** `fn('unlocked' | 'locked')` runs when folders show or hide on this device. */
export function onLockChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** `fn(lockState)` runs whenever lock status or reminder visibility refreshes (no full page redraw). */
export function onLockStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function notifyStatus() {
  for (const fn of [...statusListeners]) {
    try { fn(lockState); } catch {}
  }
}

function changed(kind) {
  forgetListings();
  for (const fn of listeners) {
    try { fn(kind); } catch {}
  }
  notifyStatus();
}

export async function refreshLock() {
  try {
    const data = await api('/api/lock');
    Object.assign(lockState, { lockedCount: 0 }, data);
  } catch {
    return lockState;
  }
  clearTimeout(expiryTimer);
  // The server renews the unlock while the device is used, so look again when it would end rather than trusting a clock.
  if (lockState.expiresIn !== null) expiryTimer = setTimeout(checkExpiry, (lockState.expiresIn + 1) * 1000);
  notifyStatus();
  return lockState;
}

async function checkExpiry() {
  const had = lockState.unlocked.length;
  await refreshLock();
  if (had && !lockState.unlocked.length) {
    toast('Locked folders are hidden again.');
    changed('locked');
  }
}

/**
 * Six boxes for a PIN, with the numeric keyboard on phones. Pasting fills them all. `submit(pin)` runs when all six
 * are entered; what it throws is shown in the dialog. Resolves to what `submit` returned, or null when cancelled.
 */
export function pinDialog({ title, text = '', confirm = 'Unlock', submit }) {
  return new Promise((resolve) => {
    const titleId = uid('pin');
    const textId = uid('pin-text');
    const issue = h('p.error-text', { role: 'alert', hidden: true });
    const boxes = Array.from({ length: 6 }, (_, i) => h('input.pin-box', {
      type: 'password', inputmode: 'numeric', autocomplete: 'off', maxLength: 1, pattern: '[0-9]*',
      'aria-label': `Digit ${i + 1} of 6`,
    }));
    const pin = () => boxes.map((b) => b.value).join('');
    const put = (from, digits) => {
      let i = from;
      for (const d of digits) {
        if (i >= boxes.length) break;
        boxes[i++].value = d;
      }
      boxes[Math.min(i, boxes.length - 1)].focus();
      if (pin().length === 6) form.requestSubmit();
    };
    boxes.forEach((box, i) => {
      box.addEventListener('input', () => {
        const digits = box.value.replace(/\D/g, '');
        box.value = '';
        if (digits) put(i, digits);
      });
      box.addEventListener('paste', (e) => {
        e.preventDefault();
        put(i, (e.clipboardData?.getData('text') ?? '').replace(/\D/g, '').slice(0, 6));
      });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !box.value && i > 0) {
          e.preventDefault();
          boxes[i - 1].value = '';
          boxes[i - 1].focus();
        } else if (e.key === 'ArrowLeft' && i > 0) boxes[i - 1].focus();
        else if (e.key === 'ArrowRight' && i < 5) boxes[i + 1].focus();
      });
    });
    let result = null;
    let busy = false;
    const go = h('button.btn.primary', { type: 'submit' }, confirm);
    const cancel = h('button.btn.ghost', { type: 'button', onclick: () => dialog.close() }, 'Cancel');
    const form = h('form.form.pin-form', {
      async onsubmit(e) {
        e.preventDefault();
        if (busy) return;
        const value = pin();
        if (value.length !== 6) {
          issue.textContent = 'Enter all 6 digits.';
          issue.hidden = false;
          return;
        }
        busy = go.disabled = true;
        issue.hidden = true;
        try {
          result = await submit(value);
          dialog.close();
        } catch (err) {
          issue.textContent = err.message;
          issue.hidden = false;
          for (const b of boxes) b.value = '';
          boxes[0].focus();
        } finally {
          busy = go.disabled = false;
        }
      },
    },
      h('h1', { id: titleId }, title),
      text ? h('p.muted', { id: textId, style: { margin: 0 } }, text) : null,
      h('div.pin-boxes', { role: 'group', 'aria-label': 'PIN' }, boxes),
      issue,
      h('div.dialog-actions', cancel, go),
    );
    const dialog = h('dialog.confirm.pin-dialog', { 'aria-labelledby': titleId, 'aria-describedby': text ? textId : undefined }, form);
    dialog.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    boxes[0].focus();
  });
}

/** Asks for a new PIN twice, then hands it to `save`. */
async function newPin({ title, text, save }) {
  let first = '';
  const typed = await pinDialog({ title, text, confirm: 'Next', submit: async (pin) => (first = pin) });
  if (!typed) return null;
  return pinDialog({
    title: 'Enter the PIN again', text: 'To be sure it’s the one you meant.', confirm: 'Save PIN',
    async submit(pin) {
      if (pin !== first) throw new Error('The PINs don’t match. Enter it again.');
      return (await save(pin)) ?? true;
    },
  });
}

/** Asks for a PIN and shows every folder it opens, on this device. */
export async function openUnlock() {
  await refreshLock();
  if (lockState.pausedForEveryone) return toast('Too many wrong PINs. Unlocking is paused for an hour.', 'error');
  const out = await pinDialog({
    title: 'Unlock a folder',
    text: 'Enter a locked folder’s PIN to show it on this device.',
    submit: (pin) => api('/api/lock/unlock', { method: 'POST', body: { pin } }),
  });
  if (!out) return;
  await refreshLock();
  toast(out.opened === 1 ? 'Unlocked 1 folder on this device.' : `Unlocked ${out.opened} folders on this device.`);
  changed('unlocked');
}

/** Hides every folder this device unlocked. */
export async function lockNow() {
  try {
    await api('/api/lock/lock', { method: 'POST', body: {} });
  } catch (err) {
    return toast(err.message, 'error');
  }
  await refreshLock();
  toast('Locked folders are hidden again.');
  changed('locked');
}

/** "Lock this folder" on a movie, show or album page. `what` names it for the API: `{ item }`, `{ series }` or `{ album }`. */
export async function lockThis(what, noun = 'folder') {
  const done = await newPin({
    title: `Lock this ${noun}`,
    text: `Choose a 6-digit PIN. The ${noun} is hidden on every device until someone enters it. The files on disk don’t change.`,
    save: (pin) => api('/api/lock/folders', { method: 'POST', body: { ...what, pin } }),
  });
  if (!done) return;
  toast(`Locked. Enter its PIN from Unlock to see it again.`);
  await refreshLock();
  changed('locked');
}

/** Lock a whole library from Settings → Libraries, or re-lock it immediately if it is already PIN-locked and currently unlocked. */
export async function lockLibrary(lib) {
  if (lib.locked) {
    try {
      await api('/api/lock/lock', { method: 'POST', body: { library: lib.id } });
    } catch (err) {
      return toast(err.message, 'error');
    }
    toast(`Locked ${lib.name}.`);
    await refreshLock();
    changed('locked');
    return;
  }
  const done = await newPin({
    title: `Lock ${lib.name}`,
    text: 'Choose a 6-digit PIN. This library is hidden on every device until someone enters it. The files on disk don’t change.',
    save: (pin) => api('/api/lock/folders', { method: 'POST', body: { library: lib.id, pin } }),
  });
  if (!done) return;
  toast(`Locked ${lib.name}. Enter its PIN from Unlock to see it again.`);
  await refreshLock();
  changed('locked');
}

/** The button for a page's actions. */
export function lockButton(what, noun) {
  return h('button.btn', { type: 'button', onclick: () => lockThis(what, noun) }, icon('lock'), `Lock this ${noun}`);
}

const lockRelative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

function lockedAge(ms) {
  if (!ms) return '';
  const sec = Math.max(0, (Date.now() - ms) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return lockRelative.format(-Math.round(sec / 60), 'minute');
  if (sec < 86400) return lockRelative.format(-Math.round(sec / 3600), 'hour');
  const days = Math.round(sec / 86400);
  if (days < 30) return lockRelative.format(-days, 'day');
  return new Date(ms).toLocaleDateString();
}

export function formatCountdown(sec) {
  if (sec == null || sec <= 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function pluralLocked(n, noun = 'folder') {
  return `${n} locked ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * Quiet, live-updating notice bar shown on Libraries, Search, Files, or Settings → Libraries
 * when one or more folders are locked and reminders are enabled. Auto-unsubscribes once removed from DOM.
 */
export function lockedNote({ context = 'library', showManage = true } = {}) {
  const el = h('div.lock-notice', { role: 'status', hidden: true });
  const draw = () => {
    if (!el.isConnected && el.dataset.mounted === '1') {
      unsub();
      return;
    }
    if (el.isConnected) el.dataset.mounted = '1';
    const n = lockState.lockedCount || 0;
    if (!n || !lockRemindersEnabled()) {
      el.hidden = true;
      fill(el);
      return;
    }
    const verb = n === 1 ? 'is' : 'are';
    const copy = context === 'search'
      ? `${pluralLocked(n)} ${verb} excluded from search results.`
      : context === 'files'
        ? `${pluralLocked(n)} ${verb} hidden from file browsing.`
        : context === 'libraries'
          ? `${pluralLocked(n, 'folder or library')} ${verb} hidden from this list until unlocked.`
          : `${pluralLocked(n)} ${verb} hidden on this device.`;
    el.hidden = false;
    fill(el,
      h('span.lock-notice-icon', icon('lock')),
      h('span.lock-notice-text', copy),
      h('span.lock-notice-actions',
        h('button.btn.small', { type: 'button', onclick: () => openUnlock() }, icon('unlock'), 'Unlock'),
        showManage ? h('a.btn.small.ghost', { href: '#/settings/locks' }, 'Locked folders') : null,
      ),
    );
  };
  const unsub = onLockStatus(draw);
  draw();
  return el;
}

/**
 * Compact header status chip for Home when folders are locked (with reminders on) or currently unlocked.
 */
export function lockedStatusChip() {
  const host = h('span.lock-chip-host', { hidden: true });
  const draw = () => {
    if (!host.isConnected && host.dataset.mounted === '1') {
      unsub();
      return;
    }
    if (host.isConnected) host.dataset.mounted = '1';
    const open = lockState.unlocked.length;
    const locked = lockState.lockedCount || 0;
    if (open > 0) {
      host.hidden = false;
      fill(host, h('a.btn.lock-chip.is-open', {
        href: '#/settings/locks',
        title: `${open} unlocked folder${open === 1 ? '' : 's'} — manage locks`,
      }, icon('unlock'), `${open} unlocked`));
    } else if (locked > 0 && lockRemindersEnabled()) {
      host.hidden = false;
      fill(host, h('button.btn.lock-chip.is-locked', {
        type: 'button',
        title: `${pluralLocked(locked)} hidden — click to unlock`,
        onclick: () => openUnlock(),
      }, icon('lock'), `${locked} locked`));
    } else {
      host.hidden = true;
      fill(host);
    }
  };
  const unsub = onLockStatus(draw);
  draw();
  return host;
}

/** Settings → Locked folders. */
export async function lockedFoldersTab({ libraries = [], canManage = false } = {}) {
  const panel = h('div.panel.s-stack');
  let tickTimer;
  let remainingSec = null;
  let countdownEl = null;
  let disposed = false;

  const stopTick = () => {
    clearInterval(tickTimer);
    tickTimer = undefined;
  };
  const startTick = () => {
    stopTick();
    if (disposed || document.hidden || remainingSec == null || !countdownEl) return;
    tickTimer = setInterval(() => {
      if (disposed || document.hidden || remainingSec == null) return stopTick();
      remainingSec = Math.max(0, remainingSec - 1);
      if (countdownEl) countdownEl.textContent = remainingSec > 0 ? `Auto-locks in ${formatCountdown(remainingSec)}` : 'Locking…';
      if (remainingSec === 0) stopTick();
    }, 1000);
  };
  const onVisibility = () => {
    if (disposed) return;
    if (document.hidden) stopTick();
    else void draw();
  };
  document.addEventListener('visibilitychange', onVisibility);

  const draw = async () => {
    stopTick();
    await refreshLock();
    if (disposed) return;
    const s = lockState;
    const lockedCount = s.lockedCount || 0;
    const openCount = s.unlocked.length;
    remainingSec = openCount && s.expiresIn !== null ? s.expiresIn : null;

    countdownEl = remainingSec !== null
      ? statusPill('accent', `Auto-locks in ${formatCountdown(remainingSec)}`)
      : null;

    const statusBadge = openCount
      ? [
          statusPill('ok', `${openCount} unlocked`),
          lockedCount ? statusPill('warn', `${lockedCount} locked`) : null,
          countdownEl,
        ]
      : lockedCount
        ? statusPill('warn', `${lockedCount} locked`)
        : statusPill('muted', 'No locks active');

    const reminders = switchRow({
      id: 'set-lock-reminders',
      label: 'Show locked-folder reminders',
      description: 'Show a subtle indicator in the sidebar, Home, Libraries, and Search when folders are locked so you don’t forget they are hidden. Turn off for a discreet interface.',
      checked: lockRemindersEnabled(),
      reset: {
        isDefault: (v) => v === LOCK_REMINDERS_DEFAULT,
        run() {
          reminders.input.checked = LOCK_REMINDERS_DEFAULT;
          setLockReminders(LOCK_REMINDERS_DEFAULT);
          reminders.sync();
        },
      },
      onchange: (e) => setLockReminders(e.target.checked),
    });

    fill(panel,
      sectionHeader({
        title: 'Locked folders',
        subtitle: 'Hide specific folders or libraries behind a 6-digit PIN. Unlocking reveals a folder only on this device until 15 minutes of inactivity or until you lock it again.',
        scope: 'both',
        actions: h('div.toolbar',
          openCount ? h('button.btn', { type: 'button', onclick: async () => { await lockNow(); draw(); } }, icon('lock'), 'Lock now') : null,
          h('button.btn', { type: 'button', onclick: async () => { await openUnlock(); draw(); } }, icon('unlock'), 'Unlock a folder'),
          canManage && h('button.btn.primary', { type: 'button', onclick: () => lockByPath(draw, libraries) }, icon('plus'), 'Lock a folder'),
        ),
      }),
      s.retryAfter ? h('div.s-alert.bad', { role: 'alert' }, icon('info'), `Too many wrong PINs. This device can try again in ${s.retryAfter} seconds.`) : null,
      !openCount && lockedCount > 0 ? h('div.s-alert.warn', { role: 'status' },
        icon('lock'),
        h('div.grow',
          h('strong', `${pluralLocked(lockedCount)} currently hidden`),
          h('div.muted.small', 'Names and paths stay private until you enter their PIN. Locked folders are hidden from Home, Libraries, Search, and file browsing.'),
        ),
        h('button.btn.small.primary', { type: 'button', onclick: async () => { await openUnlock(); draw(); } }, icon('unlock'), 'Unlock'),
      ) : null,
      settingCard({
        title: 'Unlocked on this device',
        badge: statusBadge,
      },
        openCount
          ? h('div.list.s-list', s.unlocked.map((f) => h('div.list-item.s-list-item',
              h('div.s-icon-tile.is-accent', icon('unlock')),
              h('div.grow.s-item-body',
                h('div.s-item-title', f.name),
                f.path ? h('div.paths.s-mono', f.path) : null,
                h('div.muted.small', ['Unlocked on this device', f.addedAt ? `Locked ${lockedAge(f.addedAt)}` : null].filter(Boolean).join(' · ')),
              ),
              h('div.toolbar.s-item-actions',
                h('button.btn.small', { type: 'button', 'aria-label': `Lock ${f.name} again`, async onclick() {
                  await api('/api/lock/lock', { method: 'POST', body: { id: f.id } }).catch((err) => toast(err.message, 'error'));
                  changed('locked');
                  draw();
                } }, 'Lock'),
                h('button.btn.small', { type: 'button', 'aria-label': `Change the PIN of ${f.name}`, async onclick() {
                  const done = await newPin({
                    title: 'Choose a new PIN', text: `For ${f.name}.`,
                    save: (pin) => api(`/api/lock/folders/${f.id}`, { method: 'PUT', body: { pin } }),
                  });
                  if (done) toast('PIN changed.');
                } }, 'Change PIN'),
                h('button.btn.small.danger', { type: 'button', 'aria-label': `Remove the lock from ${f.name}`, async onclick() {
                  const ok = await confirmDialog({
                    title: `Remove the lock from ${f.name}?`, text: 'It will show on every device again.', confirm: 'Remove lock', danger: true,
                  });
                  if (!ok) return;
                  try {
                    await api(`/api/lock/folders/${f.id}`, { method: 'DELETE' });
                    toast('Lock removed.');
                    changed('unlocked');
                  } catch (err) {
                    toast(err.message, 'error');
                  }
                  draw();
                } }, 'Remove lock'),
              ),
            )))
          : h('p.s-card-desc', lockedCount > 0
              ? `Enter a folder’s 6-digit PIN with Unlock a folder above to view it here, change its PIN, or remove the lock.`
              : `No folders are currently locked. ${canManage ? 'Use Lock a folder above, or open' : 'To lock one, open'} any movie, show or album and choose Lock.`),
        h('p.muted.small.s-local-note', icon('info'), 'Locking hides folders inside Rubicon only — files stay untouched on disk and other programs on this computer can still open them.'),
      ),
      settingCard({ title: 'Visibility & auto-lock', scope: 'device' },
        reminders.row,
        settingRow({
          title: 'Inactivity timeout',
          description: 'Unlocked folders lock automatically after 15 minutes of inactivity or when you close the browser.',
          control: statusPill('muted', '15 min idle'),
        }).row,
      ),
      s.canReset ? forgotten(draw) : null,
    );
    startTick();
  };
  await draw();
  const unsubLock = onLockChange(() => draw());
  return {
    el: panel,
    cleanup() {
      disposed = true;
      stopTick();
      document.removeEventListener('visibilitychange', onVisibility);
      unsubLock();
    },
  };
}

/** Lock any folder chosen from the server's storage browser (this computer, and devices that may manage the server). */
async function lockByPath(draw, libraries = []) {
  const folder = await chooseStorage({ title: 'Lock a folder', button: 'Choose folder', libraries, onChoose: (path) => path });
  if (!folder) return;
  const label = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folder;
  const done = await newPin({
    title: 'Choose a PIN',
    text: `Set a 6-digit PIN for “${label}”. It will be hidden on every device until someone enters it. The files on disk don’t change.`,
    save: (pin) => api('/api/lock/folders', { method: 'POST', body: { path: folder, pin } }),
  });
  if (!done) return;
  toast('Locked. Enter its PIN from Unlock to see it again.');
  changed('locked');
  draw();
}

/** A forgotten PIN: only on this computer, and only for a folder whose location is typed in, so nothing is listed. */
function forgotten(draw) {
  const id = uid('forgot');
  const input = h('input', { id, type: 'text', placeholder: 'Full path of the locked folder', autocomplete: 'off', spellcheck: false });
  return settingCard({
    title: 'Forgot a PIN?',
    description: 'On the computer running Rubicon you can remove a lock without its PIN. Locked folders are never listed, so enter the folder’s full path.',
    scope: 'local',
    className: 's-card-danger',
  },
    h('form.form-row', {
      async onsubmit(e) {
        e.preventDefault();
        const path = input.value.trim();
        if (!path) return;
        const ok = await confirmDialog({ title: 'Remove this lock?', text: 'The folder will show on every device again.', confirm: 'Remove lock', danger: true });
        if (!ok) return;
        try {
          const { removed } = await api('/api/lock/reset', { method: 'POST', body: { path } });
          toast(removed ? 'Lock removed.' : 'No locked folder is at that location.', removed ? '' : 'error');
          if (removed) {
            input.value = '';
            changed('unlocked');
            draw();
          }
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    },
      h('label.visually-hidden', { for: id }, 'Locked folder path'),
      h('div.grow', input),
      h('button.btn.danger', { type: 'submit', style: { flex: '0 0 auto' } }, 'Remove lock'),
    ),
    h('div.s-helper-box',
      h('span.muted.small', 'To remove every lock from Rubicon’s install folder, run:'),
      copyChip('npm run reset-locks', 'Copy reset-locks command'),
    ),
  );
}
