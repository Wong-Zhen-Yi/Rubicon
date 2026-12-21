import { api, fill, h, icon, store, toast } from './lib.js';
import { sectionHeader, settingCard, switchRow } from './settings-ui.js';

export function applyAppearance() {
  const root = document.documentElement;
  root.dataset.theme = store.get('theme', 'Dark');
  root.dataset.accent = store.get('accent', 'Amber');
  root.dataset.density = store.get('density', 'Comfortable');
  root.dataset.motion = store.get('reduceMotion', false) ? 'reduced' : 'normal';
}

const THEMES = [
  { id: 'Dark', desc: 'Cinema slate', booth: '#141823', wall: '#1b2030', line: '#333a50', ink: '#ebe6da' },
  { id: 'OLED black', desc: 'True black', booth: '#000000', wall: '#0d0d10', line: '#383840', ink: '#ebe6da' },
  { id: 'Light', desc: 'Daylight paper', booth: '#f6f7fa', wall: '#ffffff', line: '#cdd4df', ink: '#162238' },
];

const ACCENTS = [
  { id: 'Amber', dark: '#f2b544', light: '#915500' },
  { id: 'Sky', dark: '#79cbff', light: '#00669d' },
  { id: 'Mint', dark: '#7de2bc', light: '#006b51' },
  { id: 'Rose', dark: '#ffa6bc', light: '#aa2957' },
];

const DENSITIES = [
  { id: 'Compact', desc: 'More titles on screen', cols: 4 },
  { id: 'Comfortable', desc: 'Balanced poster grid', cols: 3 },
  { id: 'Large posters', desc: 'Big artwork focus', cols: 2 },
];

export function appearanceTab() {
  const message = h('span.s-saved-note', { role: 'status' });
  let msgTimer;
  const announceSaved = (text = 'Saved on this device') => {
    message.textContent = text;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => { message.textContent = ''; }, 2400);
  };

  let theme = store.get('theme', 'Dark');
  let accent = store.get('accent', 'Amber');
  let density = store.get('density', 'Comfortable');

  const themeBtns = [];
  const accentBtns = [];
  const densityBtns = [];

  function save(key, value) {
    store.set(key, value);
    applyAppearance();
    announceSaved();
  }

  function syncChoices() {
    for (const [id, btn] of themeBtns) btn.setAttribute('aria-pressed', String(id === theme));
    for (const [id, btn] of accentBtns) btn.setAttribute('aria-pressed', String(id === accent));
    for (const [id, btn] of densityBtns) btn.setAttribute('aria-pressed', String(id === density));
  }

  const themeGrid = h('div.s-theme-grid', THEMES.map((t) => {
    const btn = h('button.s-theme-card', {
      type: 'button',
      'aria-pressed': String(t.id === theme),
      onclick() {
        theme = t.id;
        save('theme', t.id);
        syncChoices();
      },
    },
      h('span.s-theme-preview', {
        'aria-hidden': 'true',
        style: { background: t.booth, borderColor: t.line },
      },
        h('span.s-theme-rail', { style: { background: t.wall, borderColor: t.line } },
          h('span.s-theme-bar.is-accent'),
          h('span.s-theme-bar', { style: { background: t.line } }),
          h('span.s-theme-bar', { style: { background: t.line } }),
        ),
        h('span.s-theme-stage',
          h('span.s-theme-hero', { style: { background: t.wall, borderColor: t.line } },
            h('span.s-theme-dot.is-accent'),
            h('span.s-theme-line', { style: { background: t.ink } }),
          ),
          h('span.s-theme-posters',
            h('span', { style: { background: t.wall, borderColor: t.line } }),
            h('span', { style: { background: t.wall, borderColor: t.line } }),
            h('span', { style: { background: t.wall, borderColor: t.line } }),
          ),
        ),
      ),
      h('span.s-theme-meta',
        h('strong', t.id),
        h('span.muted.small', t.desc),
      ),
    );
    themeBtns.push([t.id, btn]);
    return btn;
  }));

  const accentGrid = h('div.s-accent-grid', ACCENTS.map((a) => {
    const btn = h('button.s-accent-pill', {
      type: 'button',
      'aria-pressed': String(a.id === accent),
      onclick() {
        accent = a.id;
        save('accent', a.id);
        syncChoices();
      },
    },
      h('span.s-swatch', {
        'aria-hidden': 'true',
        style: { '--swatch-dark': a.dark, '--swatch-light': a.light },
      }, icon('check')),
      h('span', a.id),
    );
    accentBtns.push([a.id, btn]);
    return btn;
  }));

  const densityGrid = h('div.s-density-grid', DENSITIES.map((d) => {
    const btn = h('button.s-density-card', {
      type: 'button',
      'aria-pressed': String(d.id === density),
      onclick() {
        density = d.id;
        save('density', d.id);
        syncChoices();
      },
    },
      h('span.s-density-preview', {
        'aria-hidden': 'true',
        style: { gridTemplateColumns: `repeat(${d.cols}, 1fr)` },
      }, Array.from({ length: d.cols }, () => h('span.s-density-poster'))),
      h('span.s-theme-meta',
        h('strong', d.id),
        h('span.muted.small', d.desc),
      ),
    );
    densityBtns.push([d.id, btn]);
    return btn;
  }));

  const badgesSwitch = switchRow({
    label: 'Show resolution, HDR and subtitle badges',
    description: 'Display 4K, HDR and caption tags on movie and episode artwork.',
    checked: store.get('badges', true),
    onchange: (e) => save('badges', e.target.checked),
  });
  const previewsSwitch = switchRow({
    label: 'Play animated previews',
    description: 'Preview video clips automatically when hovering or focusing cards.',
    checked: store.get('previews', true),
    onchange: (e) => save('previews', e.target.checked),
  });
  const motionSwitch = switchRow({
    label: 'Reduce motion and disable animated previews',
    description: 'Turns off page transitions, hover lifts and animated previews across Rubicon.',
    checked: store.get('reduceMotion', false),
    onchange: (e) => save('reduceMotion', e.target.checked),
  });

  const resetBtn = h('button.btn.small.ghost', {
    type: 'button',
    onclick() {
      theme = 'Dark';
      accent = 'Amber';
      density = 'Comfortable';
      store.set('theme', theme);
      store.set('accent', accent);
      store.set('density', density);
      store.set('badges', true);
      store.set('previews', true);
      store.set('reduceMotion', false);
      badgesSwitch.input.checked = true;
      previewsSwitch.input.checked = true;
      motionSwitch.input.checked = false;
      applyAppearance();
      syncChoices();
      announceSaved('Reset to defaults');
    },
  }, icon('reset'), 'Reset');

  return {
    el: h('div.panel.s-stack',
      sectionHeader({
        title: 'Appearance',
        subtitle: 'Tailor colors, poster sizing and motion. Changes apply immediately on this browser.',
        scope: 'device',
        actions: h('div.toolbar', message, resetBtn),
      }),
      settingCard({ title: 'Theme', description: 'Pick a color mode suited to your screen and room lighting.' }, themeGrid),
      settingCard({ title: 'Accent color', description: 'Used for active controls, progress bars and highlights.' }, accentGrid),
      settingCard({ title: 'Library layout', description: 'Default poster card size across library grids.' }, densityGrid),
      settingCard({ title: 'Display & motion' },
        h('div.s-rows', badgesSwitch.row, previewsSwitch.row, motionSwitch.row),
      ),
    ),
  };
}

export async function activityView() {
  const sessions = h('div.list');
  const jobs = h('div.form');
  const note = h('p.muted.small');
  const toggle = h('button.btn', { type: 'button', onclick: () => change(paused ? 'resume' : 'pause') });
  const retry = h('button.btn', { type: 'button', onclick: () => change('retry') }, 'Retry failed jobs');
  const el = h('div', h('div.page-head', h('h1', 'Activity')),
    h('div.panel', h('h2', 'Playback sessions'), sessions,
      h('h2', 'Background work'), jobs, h('div', h('div.actions', toggle, retry), note)));
  let timer, paused, disposed = false, version = 0;
  function task(name, text, active, done, total) {
    return h('div.status', h('strong', name), h('span.muted', text),
      active ? h('progress', { 'aria-label': name, max: total || 1, value: total ? done : undefined }) : null);
  }
  async function change(action) {
    toggle.disabled = retry.disabled = true;
    try { await api('/api/activity', { method: 'POST', body: { action } }); }
    catch (error) { toast(error.message); }
    finally { toggle.disabled = retry.disabled = false; refresh(); }
  }
  async function refresh() {
    const id = ++version;
    clearTimeout(timer);
    try {
      const data = await api('/api/activity');
      if (disposed || id !== version) return;
      const { scan, captions, translation, previews, photos = 0, models = 0 } = data;
      paused = data.paused;
      fill(sessions, data.sessions.length ? data.sessions.map(s =>
        h('div.list-item', h('strong.grow', s.device),
          s.mode === 'direct' ? 'Direct play' : 'Converting', [s.transport, s.height && s.height + 'p'].filter(Boolean).join(' · ')))
        : h('div.list-item.muted', 'No open playback sessions'));
      fill(jobs,
        task('Library scan', (scan.running ? 'Scanning' : 'Idle') + ' · ' + scan.processed + ' of ' + scan.found + ' checked · ' + scan.errors + ' errors', scan.running && !paused, scan.processed, scan.found),
        task('Movie captions', (captions.problem ? 'Check caption settings' : captions.running ? 'Generating' : 'Idle') + ' · ' + captions.completed + ' generated · ' + captions.failed + ' failed', captions.running, captions.checked, captions.total),
        task('Animated previews', previews ? previews + ' active or queued' : 'Idle', previews > 0),
        task('Photo thumbnails', photos ? photos + ' being made' : 'Idle', photos > 0),
        task('3D model thumbnails and Blender files', models ? models + ' being made' : 'Idle', models > 0),
        translation && task('English titles', translation.failed ? 'Translation failed' : translation.running ? 'Translating' : 'Idle', translation.running, translation.done, translation.total));
      toggle.hidden = !data.canManage;
      toggle.textContent = paused ? 'Resume background work' : 'Pause background work';
      retry.hidden = !data.canManage || paused || !(scan.errors || captions.failed || captions.problem || translation?.failed);
      note.textContent = (paused ? 'Paused after current jobs finish. ' : '') + (data.canManage
        ? 'Playback continues during a pause. Retrying runs a new scan and checks missing captions and translations.'
        : 'Manage background work on the server computer.');
    } catch (error) { note.textContent = error.message; }
    finally { if (!disposed && id === version) timer = setTimeout(refresh, 3000); }
  }
  await refresh();
  return { el, cleanup() { disposed = true; clearTimeout(timer); } };
}
