// Reusable building blocks for Settings sections: cards, toggle switches, status pills, copyable chips, and sticky save bars.
import { h, icon, uid } from './lib.js';

const SCOPE_META = {
  device: { label: 'This device', glyph: 'laptop', cls: 'device' },
  server: { label: 'Server', glyph: 'server', cls: 'server' },
  both: { label: 'Server & this device', glyph: 'gear', cls: 'both' },
  local: { label: 'Server computer only', glyph: 'lock', cls: 'local' },
};

/** Small pill explaining whether a setting affects only this browser or the whole server. */
export function scopeBadge(scope) {
  const m = SCOPE_META[scope];
  if (!m) return null;
  return h(`span.s-scope.${m.cls}`, icon(m.glyph), m.label);
}

/** Status pill with a crisp colored indicator dot. */
export function statusPill(kind, text) {
  return h(`span.s-pill.${kind}`, h('span.s-dot', { 'aria-hidden': 'true' }), text);
}

/** Elevated card grouping related settings with an optional header, description, scope badge, and action. */
export function settingCard({ title, description, scope, badge, action, id, className } = {}, ...body) {
  const hasHead = Boolean(title || description || scope || badge || action);
  return h('section.s-card', { id, class: className },
    hasHead ? h('div.s-card-head',
      h('div.s-card-titles',
        title || scope || badge ? h('div.s-card-title-row',
          title ? h('h2', title) : null,
          scope ? scopeBadge(scope) : null,
          badge || null,
        ) : null,
        description ? h('p.s-card-desc', description) : null,
      ),
      action ? h('div.s-card-action', action) : null,
    ) : null,
    ...body,
  );
}

/** Accessible toggle switch row with label, optional description, and optional badge. */
export function switchRow({ label, description, checked = false, disabled = false, onchange, badge, id }) {
  const inputId = id ?? uid('sw');
  const descId = description ? `${inputId}-desc` : undefined;
  const input = h('input.s-switch-input', {
    id: inputId,
    type: 'checkbox',
    role: 'switch',
    checked,
    disabled,
    'aria-describedby': descId,
    onchange,
  });
  const row = h('label.s-row.s-row-switch', { class: disabled ? 'is-disabled' : undefined, for: inputId },
    h('span.s-row-copy',
      h('span.s-row-title', label, badge ? h('span.s-row-badge', badge) : null),
      description ? h('span.s-row-desc', { id: descId }, description) : null,
    ),
    h('span.s-switch', input, h('span.s-switch-track', { 'aria-hidden': 'true' })),
  );
  return { row, input };
}

/** Numeric stepper (- / input / +) that keeps native number validation and keyboard support. */
export function stepper({ min = 1, max = 64, step = 1, value = 1, label, onchange }) {
  const input = h('input.s-stepper-input', {
    type: 'number',
    min,
    max,
    step,
    value,
    'aria-label': label,
  });
  const dec = h('button.btn.small.s-stepper-btn', {
    type: 'button',
    'aria-label': `Decrease ${label}`,
    onclick() {
      const next = Math.max(min, (Number(input.value) || min) - step);
      input.value = String(next);
      sync();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      onchange?.(next);
    },
  }, '−');
  const inc = h('button.btn.small.s-stepper-btn', {
    type: 'button',
    'aria-label': `Increase ${label}`,
    onclick() {
      const next = Math.min(max, (Number(input.value) || min) + step);
      input.value = String(next);
      sync();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      onchange?.(next);
    },
  }, '+');
  const sync = () => {
    const v = Number(input.value);
    dec.disabled = !Number.isFinite(v) || v <= min;
    inc.disabled = !Number.isFinite(v) || v >= max;
  };
  input.addEventListener('input', () => {
    sync();
    onchange?.(Number(input.value));
  });
  sync();
  const el = h('div.s-stepper', dec, input, inc);
  return { el, input, sync };
}

/** Monospace command or path chip with one-click copy and live confirmation. */
export function copyChip(text, ariaLabel = 'Copy to clipboard') {
  const code = h('code', text);
  const label = h('span', 'Copy');
  let timer;
  const btn = h('button.btn.small.ghost.s-copy-btn', {
    type: 'button',
    'aria-label': ariaLabel,
    async onclick() {
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        const area = h('textarea', { value: text, style: { position: 'fixed', opacity: '0' } });
        document.body.append(area);
        area.select();
        try { ok = document.execCommand('copy'); } catch {}
        area.remove();
      }
      if (!ok) return;
      clearTimeout(timer);
      label.textContent = 'Copied';
      btn.classList.add('is-copied');
      timer = setTimeout(() => {
        label.textContent = 'Copy';
        btn.classList.remove('is-copied');
      }, 1800);
    },
  }, icon('copy'), label);
  return h('div.s-copy-chip', code, btn);
}

/** Sticky unsaved-changes footer bar with Discard and Save actions. */
export function saveBar({ onDiscard, submitLabel = 'Save changes' } = {}) {
  const stateText = h('span.s-savebar-text', { role: 'status' }, 'You have unsaved changes');
  const discardBtn = onDiscard
    ? h('button.btn.ghost.small', { type: 'button', onclick: onDiscard }, 'Discard')
    : null;
  const saveBtn = h('button.btn.primary', { type: 'submit' }, submitLabel);
  const bar = h('div.s-savebar', { hidden: true },
    h('div.s-savebar-inner',
      h('div.s-savebar-status', h('span.s-dot.warn', { 'aria-hidden': 'true' }), stateText),
      h('div.s-savebar-actions', discardBtn, saveBtn),
    ),
  );
  return {
    el: bar,
    saveBtn,
    discardBtn,
    setDirty(dirty) {
      bar.hidden = !dirty;
      if (dirty) {
        stateText.textContent = 'You have unsaved changes';
        bar.classList.remove('is-saved');
      }
    },
    setSaving(saving) {
      saveBtn.disabled = saving;
      if (discardBtn) discardBtn.disabled = saving;
      saveBtn.textContent = saving ? 'Saving…' : submitLabel;
    },
  };
}

/** Compact section header displayed at the top of each settings pane. */
export function sectionHeader({ title, subtitle, scope, actions }) {
  return h('header.s-head',
    h('div.s-head-copy',
      h('div.s-head-title-row', h('h2.s-head-title', title), scope ? scopeBadge(scope) : null),
      subtitle ? h('p.s-head-sub', subtitle) : null,
    ),
    actions ? h('div.s-head-actions', actions) : null,
  );
}
