// Building blocks for Settings: titled sections of divided rows, with each row's control on the right.
// Controls apply as they change; a row away from its default shows an undo arrow beside its title.
import { h, icon, uid } from './lib.js';

const SCOPES = {
  device: { label: 'Saved on this device', glyph: 'laptop' },
  server: { label: 'Applies to the whole server', glyph: 'server' },
  both: { label: 'Server and this device', glyph: 'server' },
  local: { label: 'Server computer only', glyph: 'lock' },
};

/** Quiet note on whether a setting affects only this browser or the whole server. */
export function scopeBadge(scope) {
  const m = SCOPES[scope];
  return m ? h('span.s-scope', icon(m.glyph), m.label) : null;
}

/** Small tinted badge: `ok`, `bad`, `warn`, `accent`, `info` or `muted`. */
export function statusPill(kind, text) {
  return h(`span.s-pill.${kind}`, text);
}

/** A page's introduction and its actions. The breadcrumb above already shows the title. */
export function sectionHeader({ title, subtitle, scope, actions }) {
  return h('header.s-head', { role: 'group', 'aria-label': title },
    h('div.s-head-copy',
      subtitle ? h('p.s-head-sub', subtitle) : null,
      scopeBadge(scope),
    ),
    actions ? h('div.s-head-actions', actions) : null,
  );
}

/** A titled section. Each child of its bordered group is a row, divided from the next. */
export function settingCard({ title, description, scope, badge, action, id, className } = {}, ...body) {
  return h('section.s-card', { id, class: className, tabIndex: id ? -1 : undefined },
    title || action ? h('div.s-card-head',
      h('div.s-card-title-row', title ? h('h2', title) : null, badge, scopeBadge(scope)),
      action ? h('div.s-card-action', action) : null,
      description ? h('p.s-card-desc', description) : null,
    ) : null,
    h('div.s-group', ...body),
  );
}

/**
 * One setting: title and description on the left, control on the right, anything wider in `below`.
 * `reset` is `{ isDefault, run }`; call the returned `sync` after the value changes to show or hide its arrow.
 */
export function settingRow({ title, description, status, control, below, reset, badge, id, labelFor, descId }) {
  const resetBtn = reset ? h('button.s-reset', {
    type: 'button',
    title: 'Reset to default',
    'aria-label': `Reset ${title} to default`,
    onclick() {
      // The arrow hides once the value is back to default, so keep keyboard focus on the row.
      el.focus({ preventScroll: true });
      reset.run();
    },
  }, icon('undo')) : null;
  const el = h('div.s-row', { id, tabIndex: -1 },
    h('div.s-row-main',
      h('div.s-row-copy',
        h('div.s-row-title', labelFor ? h('label', { for: labelFor }, title) : h('h3', title), badge, resetBtn),
        description ? h('p.s-row-desc', { id: descId }, description) : null,
        status ? h('div.s-row-status', status) : null,
      ),
      control ? h('div.s-row-control', control) : null,
    ),
    below,
  );
  const sync = () => {
    if (!resetBtn) return;
    const isDef = reset.isDefault();
    resetBtn.hidden = isDef;
    if (isDef) el.removeAttribute('data-modified');
    else el.dataset.modified = 'true';
  };
  sync();
  return { row: el, sync };
}

/** A setting that is on or off. The whole row toggles it. */
export function switchRow({ label, description, status, checked = false, disabled = false, onchange, badge, id, reset }) {
  const inputId = uid('sw');
  const descId = description ? `${inputId}-desc` : undefined;
  const input = h('input.s-switch', {
    id: inputId, type: 'checkbox', role: 'switch', checked, disabled, 'aria-describedby': descId, onchange,
  });
  const { row, sync } = settingRow({
    title: label, description, status, badge, id, labelFor: inputId, descId, control: input,
    reset: reset && { isDefault: () => reset.isDefault(input.checked), run: reset.run },
  });
  row.classList.add('s-row-switch');
  input.addEventListener('change', sync);
  return { row, input, sync };
}

/** A native select with the app's trigger styling. `options` are `[value, label]` pairs. */
export function selectControl({ options, value, label, disabled = false, onchange }) {
  const select = h('select', { 'aria-label': label, disabled, onchange: () => onchange(select.value) },
    options.map(([v, text]) => h('option', { value: String(v) }, text)));
  select.value = String(value);
  return { el: h('span.s-select', select, icon('chevron')), select };
}

/** A few choices side by side, with one chosen. */
export function segmented({ options, value, label, onchange }) {
  const buttons = options.map((opt) => h('button.s-segment', {
    type: 'button',
    onclick() { set(opt); onchange(opt); },
  }, opt));
  const set = (next) => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i] === next)));
  set(value);
  return { el: h('div.s-segmented', { role: 'group', 'aria-label': label }, buttons), set };
}

/**
 * A text or number field that saves when the user leaves it or presses Enter. `commit(value)` returns whether
 * it was saved; if not, the field goes back to the last saved value. Escape does the same.
 */
export function draftInput({ value, commit, ...attrs }) {
  let saved = String(value);
  const input = h('input', { spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', ...attrs, value: saved });
  const restore = () => { input.value = saved; };
  input.addEventListener('change', async () => {
    if (!input.reportValidity()) return;
    const next = input.value.trim();
    if (next === saved) return restore();
    if (await commit(next)) saved = next;
    else restore();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    else if (e.key === 'Escape' && input.value !== saved) {
      e.preventDefault();
      restore();
    }
  });
  return { input, set(next) { saved = String(next); restore(); } };
}

/** Number field with − and + buttons. Quick presses are gathered into one `onchange`. */
export function stepper({ min = 1, max = 64, value = 1, label, onchange }) {
  let current = value;
  let timer;
  const input = h('input.s-stepper-input', { type: 'number', min, max, step: 1, value: String(value), 'aria-label': label });
  const step = (by, name, glyph) => h('button.s-stepper-btn', {
    type: 'button', 'aria-label': `${name} ${label}`, onclick: () => change(current + by),
  }, glyph);
  const dec = step(-1, 'Decrease', '−');
  const inc = step(1, 'Increase', '+');
  const show = (next) => {
    current = next;
    input.value = String(next);
    dec.disabled = next <= min;
    inc.disabled = next >= max;
  };
  const flush = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    onchange(current);
  };
  const change = (next) => {
    show(Math.min(max, Math.max(min, Math.round(next) || min)));
    clearTimeout(timer);
    timer = setTimeout(flush, 350);
  };
  input.addEventListener('change', () => change(Number(input.value)));
  show(value);
  return {
    el: h('div.s-stepper', dec, input, inc),
    /** Shows a value without reporting it, dropping a press not yet reported. */
    set(next) { clearTimeout(timer); timer = undefined; show(next); },
    flush,
  };
}

/** Command or path in monospace with one-click copy. */
export function copyChip(text, ariaLabel = 'Copy to clipboard') {
  let timer;
  const glyph = h('span', icon('copy'));
  const said = h('span.visually-hidden', { role: 'status' });
  const show = (name, message) => { glyph.replaceChildren(icon(name)); said.textContent = message; };
  const btn = h('button.s-copy-btn', {
    type: 'button',
    'aria-label': ariaLabel,
    title: 'Copy',
    async onclick() {
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        // The clipboard API needs HTTPS, which a server on the home network often lacks.
        const area = h('textarea', { value: text, style: { position: 'fixed', opacity: '0' } });
        document.body.append(area);
        area.select();
        try { ok = document.execCommand('copy'); } catch {}
        area.remove();
      }
      if (!ok) return;
      clearTimeout(timer);
      show('check', 'Copied');
      timer = setTimeout(() => show('copy', ''), 1800);
    },
  }, glyph);
  return h('div.s-copy-chip', h('code', text), btn, said);
}
