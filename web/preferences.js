import { api, fill, h, icon, store, toast } from './lib.js';
import { sectionHeader, segmented, settingCard, settingRow, switchRow } from './settings-ui.js';

const systemLight = matchMedia('(prefers-color-scheme: light)');
let systemThemeListening = false;

export function applyAppearance() {
  const root = document.documentElement;
  const choice = store.get('theme', 'Dark');
  const resolved = choice === 'System' ? (systemLight.matches ? 'Light' : 'Dark') : choice;
  root.dataset.theme = resolved;
  root.dataset.themeChoice = choice;
  root.dataset.accent = store.get('accent', 'Amber');
  root.dataset.density = store.get('density', 'Comfortable');
  root.dataset.motion = store.get('reduceMotion', false) ? 'reduced' : 'normal';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.content = resolved === 'Light' ? '#f6f7fa' : resolved === 'OLED black' ? '#000000' : '#101115';
  if (!systemThemeListening) {
    systemThemeListening = true;
    systemLight.addEventListener('change', () => {
      if (store.get('theme', 'Dark') === 'System') applyAppearance();
    });
  }
}

const THEMES = [
  { id: 'Dark', booth: '#101115', wall: '#17181e', line: '#32343e', ink: '#f6f6f7' },
  { id: 'OLED black', booth: '#000000', wall: '#0d0d10', line: '#383840', ink: '#f6f6f7' },
  { id: 'Light', booth: '#f6f7fa', wall: '#ffffff', line: '#cdd4df', ink: '#162238' },
  { id: 'System', booth: 'linear-gradient(135deg, #101115 50%, #f6f7fa 50%)', wall: '#1e2028', line: '#4b5060', ink: '#d6dae6' },
];

const ACCENTS = [
  { id: 'Amber', dark: '#ffbd59', light: '#915500' },
  { id: 'Sky', dark: '#79cbff', light: '#00669d' },
  { id: 'Mint', dark: '#7de2bc', light: '#006b51' },
  { id: 'Rose', dark: '#ffa6bc', light: '#aa2957' },
];

const DENSITIES = ['Compact', 'Comfortable', 'Large posters'];

const APPEARANCE_DEFAULTS = { theme: 'Dark', accent: 'Amber', density: 'Comfortable', badges: true, previews: true, modelTurntables: false, reduceMotion: false };

export function appearanceTab() {
  const get = (key) => store.get(key, APPEARANCE_DEFAULTS[key]);
  const isDefault = (key) => get(key) === APPEARANCE_DEFAULTS[key];
  /** How each control shows its saved value again, for resets. */
  const draw = {};
  const save = (key, value) => {
    store.set(key, value);
    applyAppearance();
    draw[key]();
    restore.disabled = Object.keys(APPEARANCE_DEFAULTS).every(isDefault);
  };
  const reset = (key) => ({ isDefault: () => isDefault(key), run: () => save(key, APPEARANCE_DEFAULTS[key]) });

  const restore = h('button.btn.small.ghost', {
    type: 'button',
    disabled: Object.keys(APPEARANCE_DEFAULTS).every(isDefault),
    onclick() { for (const [key, value] of Object.entries(APPEARANCE_DEFAULTS)) save(key, value); },
  }, icon('reset'), 'Restore defaults');

  const themes = THEMES.map((t) => {
    const surface = { background: t.wall, borderColor: t.line };
    return h('button.s-theme-card', { type: 'button', onclick: () => save('theme', t.id) },
      h('span.s-theme-preview', { 'aria-hidden': 'true', style: { background: t.booth, color: t.ink } },
        h('span.s-theme-rail', { style: surface }, h('i.is-accent'), h('i'), h('i')),
        h('span.s-theme-stage',
          h('i.is-accent'), h('i'),
          h('span.s-theme-posters', Array.from({ length: 4 }, () => h('span', { style: surface }))),
        ),
      ),
      h('span.s-theme-name', t.id, icon('check')),
    );
  });
  draw.theme = () => themes.forEach((b, i) => b.setAttribute('aria-pressed', String(THEMES[i].id === get('theme'))));
  draw.theme();

  const swatches = ACCENTS.map((a) => h('button.s-swatch', {
    type: 'button',
    title: a.id,
    'aria-label': a.id,
    onclick: () => save('accent', a.id),
  }, icon('check')));
  swatches.forEach((b, i) => {
    b.style.setProperty('--swatch-dark', ACCENTS[i].dark);
    b.style.setProperty('--swatch-light', ACCENTS[i].light);
  });
  const accent = settingRow({
    id: 'set-accent',
    title: 'Accent color',
    description: 'Used for active controls, progress bars and highlights.',
    reset: reset('accent'),
    control: h('div.s-swatches', { role: 'group', 'aria-label': 'Accent color' }, swatches),
  });
  draw.accent = () => {
    swatches.forEach((b, i) => b.setAttribute('aria-pressed', String(ACCENTS[i].id === get('accent'))));
    accent.sync();
  };
  draw.accent();

  const sizes = segmented({ options: DENSITIES, value: get('density'), label: 'Poster size', onchange: (v) => save('density', v) });
  const density = settingRow({
    id: 'set-density',
    title: 'Poster size',
    description: 'How large artwork is in library grids.',
    reset: reset('density'),
    control: sizes.el,
  });
  draw.density = () => { sizes.set(get('density')); density.sync(); };

  const toggle = (key, label, description) => {
    const s = switchRow({
      id: `set-${key}`, label, description, checked: get(key),
      reset: { isDefault: () => isDefault(key), run: reset(key).run },
      onchange: (e) => save(key, e.target.checked),
    });
    draw[key] = () => { s.input.checked = get(key); s.sync(); };
    return s.row;
  };

  return {
    el: h('div.panel',
      sectionHeader({
        title: 'Appearance',
        subtitle: 'How Rubicon looks in this browser.',
        scope: 'device',
        actions: restore,
      }),
      h('section.s-card', { id: 'set-theme', tabIndex: -1 },
        h('div.s-card-head', h('div.s-card-title-row', h('h2', 'Theme'))),
        h('div.s-theme-grid', { role: 'group', 'aria-label': 'Theme' }, themes),
      ),
      settingCard({ title: 'Interface' }, accent.row, density.row),
      settingCard({ title: 'Artwork and motion' },
        toggle('badges', 'Quality badges', 'Show 4K, HDR and subtitle tags on movie and episode artwork.'),
        toggle('previews', 'Animated previews', 'Play a short clip when you point at or focus a card.'),
        toggle('modelTurntables', 'Spinning model thumbnails', 'Show a looping turntable on 3D model cards.'),
        toggle('reduceMotion', 'Reduce motion', 'Turn off page transitions, hover effects and animated previews.'),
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
  const el = h('div.activity-page', h('div.page-head', h('h1', 'Activity')),
    h('section', h('h2', icon('tv'), 'Playback sessions'), sessions),
    h('section', h('div.activity-head', h('h2', icon('activity'), 'Background work'),
      h('div.actions', toggle, retry)), jobs, note));
  let timer, paused, disposed = false, version = 0;
  function schedule() {
    clearTimeout(timer);
    if (!disposed && !document.hidden) timer = setTimeout(refresh, 3000);
  }
  const onVisibility = () => {
    if (disposed) return;
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  };
  document.addEventListener('visibilitychange', onVisibility);
  function task(name, text, active, done, total) {
    return h('div.status', { 'data-active': String(Boolean(active)) }, h('strong', name), h('span.muted', text),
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
      const { scan, captions, translation, previews, photos = 0, models = 0, modelThumbs } = data;
      paused = data.paused;
      fill(sessions, data.sessions.length ? data.sessions.map(s =>
        h('div.list-item', h('strong.grow', s.device),
          s.mode === 'direct' ? 'Direct play' : 'Converting', [s.transport, s.height && s.height + 'p'].filter(Boolean).join(' · ')))
        : h('div.list-item.muted', 'No open playback sessions'));
      const modelThumbText = modelThumbs?.running
        ? `Caching covers · ${modelThumbs.checked} of ${modelThumbs.total}` + (modelThumbs.failed ? ` · ${modelThumbs.failed} failed` : '')
        : models
          ? `${models} being made`
          : modelThumbs?.failed
            ? `Idle · ${modelThumbs.completed} cached · ${modelThumbs.failed} failed`
            : 'Idle';
      const scanState = scan.waitingForIdle
        ? (data.idleReason === 'playbackActive' || data.idleReason === 'rubiconActive'
          ? 'Waiting — Rubicon is in use'
          : data.idleReason === 'cpuBusy'
            ? 'Waiting — PC is busy'
            : 'Waiting for PC to be idle')
        : scan.running ? 'Scanning' : 'Idle';
      fill(jobs,
        task('Library scan', scanState + ' · ' + scan.processed + ' of ' + scan.found + ' checked · ' + scan.errors + ' errors', scan.running && !paused && !scan.waitingForIdle, scan.processed, scan.found),
        task('Movie captions', (captions.problem ? 'Check caption settings' : captions.running ? 'Generating' : 'Idle') + ' · ' + captions.completed + ' generated · ' + captions.failed + ' failed', captions.running, captions.checked, captions.total),
        task('Animated previews', previews ? previews + ' active or queued' : 'Idle', previews > 0),
        task('Photo thumbnails', photos ? photos + ' being made' : 'Idle', photos > 0),
        task('3D model thumbnails and Blender files', modelThumbText, Boolean(modelThumbs?.running || models > 0), modelThumbs?.checked, modelThumbs?.total),
        translation && task('English titles', translation.failed ? 'Translation failed' : translation.running ? 'Translating' : 'Idle', translation.running, translation.done, translation.total));
      toggle.hidden = !data.canManage;
      toggle.textContent = paused ? 'Resume background work' : 'Pause background work';
      retry.hidden = !data.canManage || paused || !(scan.errors || captions.failed || captions.problem || translation?.failed || modelThumbs?.failed);
      note.textContent = (paused ? 'Paused after current jobs finish. ' : '') + (data.canManage
        ? 'Playback continues during a pause.' + (retry.hidden ? '' : ' Retrying runs a new scan and checks missing captions and translations.')
        : 'Manage background work on the server computer.');
    } catch (error) { note.textContent = error.message; }
    finally { if (!disposed && id === version) schedule(); }
  }
  await refresh();
  return {
    el,
    cleanup() {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
