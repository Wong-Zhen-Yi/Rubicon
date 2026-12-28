// Uniform compressible left / large middle / right column helpers shared across the shell and every workspace.
import { fill, h, icon, store } from './lib.js';

function chevronFor(side, collapsed) {
  if (side === 'left') return collapsed ? 'chevronsRight' : 'chevronsLeft';
  return collapsed ? 'chevronsLeft' : 'chevronsRight';
}

/**
 * Create a consistent collapse/expand icon button for a left or right column.
 */
export function createColumnToggle({ side, label, collapsed = false, onToggle }) {
  const btn = h('button.col-toggle', {
    type: 'button',
    'data-col-toggle': side,
    onclick: (e) => {
      e.stopPropagation();
      onToggle?.();
    },
  });

  function sync(isCollapsed) {
    const verb = isCollapsed ? 'Expand' : 'Compress';
    const text = `${verb} ${label}`;
    btn.setAttribute('aria-expanded', String(!isCollapsed));
    btn.setAttribute('aria-label', text);
    btn.title = text;
    fill(btn, icon(chevronFor(side, isCollapsed)));
  }

  sync(collapsed);
  return { el: btn, sync };
}

/**
 * Decorate an existing left or right column `<aside>` with a uniform collapsible header,
 * a vertical expand strip when compressed, and persistent `localStorage` state.
 *
 * The inner `bodyEl` receives all existing column content so views can keep calling `fill(bodyEl, ...)`
 * without overwriting the column header or collapse strip!
 */
export function makeCollapsibleColumn({
  side,
  title,
  iconName,
  storageKey,
  defaultCollapsed = false,
  className = '',
  ariaLabel,
  onChange,
}) {
  let collapsed = storageKey ? Boolean(store.get(storageKey, defaultCollapsed)) : Boolean(defaultCollapsed);

  const aside = h('aside.u-col.u-col-' + side + (className ? '.' + className.trim().split(/\s+/).join('.') : ''), {
    'aria-label': ariaLabel || title,
    'data-side': side,
  });

  const body = h('div.u-col-body');
  const titleEl = h('span.u-col-title', iconName ? icon(iconName) : null, h('span', title));
  const toggle = createColumnToggle({
    side,
    label: title.toLowerCase(),
    collapsed,
    onToggle: () => setCollapsed(!collapsed),
  });
  const header = h('div.u-col-head', side === 'left' ? [titleEl, toggle.el] : [toggle.el, titleEl]);

  const railExpandBtn = h('button.u-col-rail-btn', {
    type: 'button',
    'aria-label': `Expand ${title}`,
    title: `Expand ${title}`,
    onclick: () => setCollapsed(false),
  },
    icon(chevronFor(side, true)),
    iconName ? h('span.u-col-rail-ico', icon(iconName)) : null,
    h('span.u-col-rail-label', title),
  );

  aside.append(header, railExpandBtn, body);

  function sync() {
    aside.classList.toggle('is-collapsed', collapsed);
    aside.dataset.collapsed = collapsed ? 'true' : 'false';
    toggle.sync(collapsed);
    onChange?.(collapsed);
  }

  function setCollapsed(next, { persist = true } = {}) {
    const val = Boolean(next);
    if (val === collapsed && aside.dataset.collapsed === (val ? 'true' : 'false')) return;
    collapsed = val;
    if (persist && storageKey) store.set(storageKey, collapsed);
    sync();
    // Notify canvases / ResizeObservers on the next frame after grid width settles.
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  sync();

  return {
    el: aside,
    body,
    header,
    toggleBtn: toggle.el,
    isCollapsed: () => collapsed,
    setCollapsed,
    toggle: () => setCollapsed(!collapsed),
  };
}

/**
 * Create a uniform 3-column workspace container:
 *   [ Compressible Left Column | Large Middle Column | Compressible Right Column ]
 */
export function createThreeColumnLayout({
  storagePrefix,
  className = '',
  left = {},
  center,
  right = {},
}) {
  const container = h('div.u-cols' + (className ? '.' + className.trim().split(/\s+/).join('.') : ''));

  // Temporarily clear space for the canvas without overwriting saved panel widths.
  let restore;
  const focusButton = h('button.studio-focus', {
    type: 'button', 'aria-label': 'Focus canvas', title: 'Focus canvas',
    onclick() {
      if (leftCol.isCollapsed() && rightCol.isCollapsed()) {
        leftCol.setCollapsed(restore?.left ?? false, { persist: !restore });
        rightCol.setCollapsed(restore?.right ?? false, { persist: !restore });
        restore = null;
      } else {
        restore = { left: leftCol.isCollapsed(), right: rightCol.isCollapsed() };
        leftCol.setCollapsed(true, { persist: false });
        rightCol.setCollapsed(true, { persist: false });
      }
    },
  }, icon('expand'));
  const syncFocus = () => {
    const focused = container.matches('.left-collapsed.right-collapsed');
    focusButton.setAttribute('aria-pressed', String(focused));
    focusButton.title = focused ? 'Restore panels' : 'Focus canvas';
  };

  const syncGridClasses = () => {
    container.classList.toggle('left-collapsed', leftCol.isCollapsed());
    container.classList.toggle('right-collapsed', rightCol.isCollapsed());
  };

  const leftCol = makeCollapsibleColumn({
    side: 'left',
    title: left.title || 'Panel',
    iconName: left.iconName || 'panelLeft',
    storageKey: storagePrefix ? `col.${storagePrefix}.left` : null,
    defaultCollapsed: Boolean(left.defaultCollapsed),
    className: left.className || '',
    ariaLabel: left.ariaLabel,
    onChange: (isCollapsed) => {
      container.classList.toggle('left-collapsed', isCollapsed);
      syncFocus();
      left.onChange?.(isCollapsed);
    },
  });

  const rightCol = makeCollapsibleColumn({
    side: 'right',
    title: right.title || 'Inspector',
    iconName: right.iconName || 'panelRight',
    storageKey: storagePrefix ? `col.${storagePrefix}.right` : null,
    defaultCollapsed: Boolean(right.defaultCollapsed),
    className: right.className || '',
    ariaLabel: right.ariaLabel,
    onChange: (isCollapsed) => {
      container.classList.toggle('right-collapsed', isCollapsed);
      syncFocus();
      right.onChange?.(isCollapsed);
    },
  });

  if (center) center.classList.add('u-col-main');
  // On phones the editor stays mounted while one tool panel at a time shares its space.
  const panels = h('div.studio-panels', { role: 'group', 'aria-label': 'Studio panels' });
  const selectPanel = (side) => {
    container.dataset.activePanel = side;
    for (const button of panels.children) {
      button.setAttribute('aria-pressed', String(button.dataset.panel === side));
    }
  };
  for (const [side, label, glyph] of [
    ['left', left.title, left.iconName], ['center', 'Canvas', 'expand'], ['right', right.title, right.iconName],
  ]) {
    panels.append(h('button', {
      type: 'button', 'data-panel': side,
      onclick: () => selectPanel(container.dataset.activePanel === side ? 'center' : side),
    }, icon(glyph), label));
  }
  selectPanel('center');
  // Expanding the editor doesn't change which panel the user returns to.
  const expand = h('button.canvas-expand', {
    type: 'button', 'aria-label': 'Expand canvas', 'aria-expanded': 'false',
    onclick() {
      const full = container.classList.toggle('full-canvas');
      expand.setAttribute('aria-label', full ? 'Restore workspace' : 'Expand canvas');
      expand.setAttribute('aria-expanded', String(full));
      fill(expand, icon(full ? 'exitfull' : 'full'));
    },
  }, icon('full'));
  container.append(leftCol.el, center, rightCol.el, panels, expand);
  syncGridClasses();

  return {
    el: container,
    focusButton,
    left: leftCol,
    center,
    right: rightCol,
    setBothCollapsed(collapsed) {
      leftCol.setCollapsed(collapsed);
      rightCol.setCollapsed(collapsed);
    },
  };
}
