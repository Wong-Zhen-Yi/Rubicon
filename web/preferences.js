import { api, fill, h, store, toast } from './lib.js';

export function applyAppearance() {
  const root = document.documentElement;
  root.dataset.theme = store.get('theme', 'Dark');
  root.dataset.accent = store.get('accent', 'Amber');
  root.dataset.density = store.get('density', 'Comfortable');
  root.dataset.motion = store.get('reduceMotion', false) ? 'reduced' : 'normal';
}

export function appearanceTab() {
  function save(key, value) {
    store.set(key, value);
    applyAppearance();
    message.textContent = 'Saved on this device';
  }
  const message = h('span.muted.small', { role: 'status' });
  function choice(label, key, values) {
    const selected = store.get(key, values[0]);
    const select = h('select', { onchange: () => save(key, select.value) },
      values.map(value => h('option', { value, selected: value === selected }, value)));
    return h('label.field', label, select);
  }
  function toggle(label, key, defaultValue) {
    const input = h('input', { type: 'checkbox', checked: store.get(key, defaultValue), onchange: () => save(key, input.checked) });
    return h('label.check', input, label);
  }
  return { el: h('div.panel',
    h('div.form', h('h2', 'Appearance'),
      h('div.form-row', choice('Theme', 'theme', ['Dark', 'OLED black', 'Light']),
        choice('Accent', 'accent', ['Amber', 'Sky', 'Mint', 'Rose']),
        choice('Layout', 'density', ['Comfortable', 'Compact', 'Large posters'])),
      toggle('Show resolution, HDR and subtitle badges', 'badges', true),
      toggle('Play animated previews', 'previews', true),
      toggle('Reduce motion and disable animated previews', 'reduceMotion', false),
      message)) };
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
