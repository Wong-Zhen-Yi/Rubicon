// Folders locked with a PIN (src/lock.ts). Each locked folder has its own 6-digit PIN. Entering it shows that folder
// on this device only, until the device is idle for 15 minutes, "Lock now" is pressed or the browser closes. The
// server hides locked folders; nothing on disk changes. This device only ever hears about folders it has unlocked.
import { api, confirmDialog, fill, h, icon, toast, uid } from './lib.js';
import { chooseStorage } from './storage.js';

export const lockState = { unlocked: [], expiresIn: null, retryAfter: 0, pausedForEveryone: false, canReset: false };
const listeners = new Set();
let expiryTimer;

/** `fn('unlocked' | 'locked')` runs when folders show or hide on this device. */
export function onLockChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed(kind) {
  for (const fn of listeners) {
    try { fn(kind); } catch {}
  }
}

export async function refreshLock() {
  try {
    Object.assign(lockState, await api('/api/lock'));
  } catch {
    return lockState;
  }
  clearTimeout(expiryTimer);
  // The server renews the unlock while the device is used, so look again when it would end rather than trusting a clock.
  if (lockState.expiresIn !== null) expiryTimer = setTimeout(checkExpiry, (lockState.expiresIn + 1) * 1000);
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

/** The button for a page's actions. */
export function lockButton(what, noun) {
  return h('button.btn', { type: 'button', onclick: () => lockThis(what, noun) }, icon('lock'), `Lock this ${noun}`);
}

/** Settings → Locked folders. */
export async function lockedFoldersTab() {
  const panel = h('div.panel');
  const draw = async () => {
    await refreshLock();
    const s = lockState;
    fill(panel,
      h('div.form-row', { style: { justifyContent: 'space-between' } },
        h('p.muted', { style: { margin: 0, flex: '1 1 300px' } },
          'A locked folder is hidden in Rubicon on every device until its PIN is entered, and each folder has its own PIN. '
          + 'Unlocking shows it on that device only, until it’s idle for 15 minutes or you lock it again. '
          + 'This doesn’t protect the files: they stay as they are on disk, and other programs and people using this computer can still open them.'),
        h('div.toolbar', { style: { flex: '0 0 auto' } },
          s.unlocked.length ? h('button.btn', { type: 'button', onclick: async () => { await lockNow(); draw(); } }, icon('lock'), 'Lock now') : null,
          h('button.btn', { type: 'button', onclick: async () => { await openUnlock(); draw(); } }, icon('unlock'), 'Unlock a folder'),
          s.canReset ? h('button.btn.primary', { type: 'button', onclick: () => lockByPath(draw) }, icon('plus'), 'Lock a folder') : null,
        ),
      ),
      s.retryAfter ? h('p.error-text', `Too many wrong PINs. This device can try again in ${s.retryAfter} seconds.`) : null,
      s.unlocked.length
        ? h('div.list', s.unlocked.map((f) => h('div.list-item',
            h('div', { style: { color: 'var(--dim)' } }, icon('unlock')),
            h('div.grow',
              h('div', { style: { fontWeight: 600 } }, f.name),
              f.path ? h('div.paths', f.path) : null,
              h('div.muted.small', 'Unlocked on this device'),
            ),
            h('div.toolbar',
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
        : h('p.muted', 'Locked folders you unlock on this device are listed here, so you can change their PIN or remove the lock. '
          + 'To lock a folder, open it in a library and choose Lock this folder.'),
      s.canReset ? forgotten(draw) : null,
    );
  };
  await draw();
  return { el: panel, cleanup: onLockChange(() => draw()) };
}

/** On this computer: lock any folder chosen from the disk. */
async function lockByPath(draw) {
  const folder = await chooseStorage({ title: 'Lock a folder', button: 'Choose folder', onChoose: (path) => path });
  if (!folder) return;
  const done = await newPin({
    title: 'Choose a PIN',
    text: 'The folder is hidden on every device until someone enters it. The files on disk don’t change.',
    save: (pin) => api('/api/lock/folders', { method: 'POST', body: { path: folder, pin } }),
  });
  if (!done) return;
  toast('Locked.');
  changed('locked');
  draw();
}

/** A forgotten PIN: only on this computer, and only for a folder whose location is typed in, so nothing is listed. */
function forgotten(draw) {
  const id = uid('forgot');
  const input = h('input', { id, type: 'text', placeholder: 'Full path of the locked folder', autocomplete: 'off', spellcheck: false });
  return h('section', { style: { display: 'grid', gap: '8px', marginTop: '24px' } },
    h('h2', 'Forgot a PIN?'),
    h('p.muted.small', { style: { margin: 0 } },
      'On the computer running Rubicon you can remove the lock from a folder without its PIN. Locked folders aren’t listed anywhere, so type where it is. '
      + 'From Rubicon’s own folder, npm run reset-locks removes every lock.'),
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
  );
}
