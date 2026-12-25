// Self-contained interactive HTML builders for T3 Code `html_preview` / `html_render`.
// Uses absolute local file paths directly (zero external CDN dependencies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function writePhotoCompareHtml(opts: {
  beforePath: string;
  afterPath: string;
  htmlPath?: string;
  title?: string;
}): string {
  const before = path.resolve(opts.beforePath);
  const after = path.resolve(opts.afterPath);
  const out = opts.htmlPath
    ? path.resolve(opts.htmlPath)
    : path.join(os.tmpdir(), `rubicon-compare-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.html`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const title = esc(opts.title || `${path.basename(before)} — Before / After`);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #111318; color: #e8ecf4; font: 13px/1.4 system-ui, sans-serif; }
  h1 { margin: 0 0 12px; font-size: 14px; font-weight: 600; color: #c7d0e0; }
  .stage { position: relative; display: inline-block; max-width: 100%; border-radius: 8px; overflow: hidden; background: #1a1d26; border: 1px solid #2a3040; user-select: none; }
  .stage img { display: block; max-width: 100%; max-height: 78vh; height: auto; }
  .after-wrap { position: absolute; inset: 0; overflow: hidden; clip-path: inset(0 0 0 50%); }
  .after-wrap img { width: 100%; height: 100%; object-fit: contain; }
  .divider { position: absolute; top: 0; bottom: 0; left: 50%; width: 2px; background: #fff; box-shadow: 0 0 8px rgba(0,0,0,.7); pointer-events: none; }
  .badge { position: absolute; top: 10px; padding: 3px 8px; border-radius: 4px; background: rgba(15,17,24,.78); color: #fff; font-size: 11px; font-weight: 600; letter-spacing: .04em; }
  .badge.before { left: 10px; }
  .badge.after { right: 10px; }
  .bar { margin-top: 10px; display: flex; align-items: center; gap: 10px; max-width: 640px; }
  input[type=range] { flex: 1; accent-color: #6ea8fe; }
</style>
</head>
<body>
  <h1>${title}</h1>
  <div class="stage" id="stage">
    <img src="${esc(before)}" alt="Before" />
    <div class="after-wrap" id="after"><img src="${esc(after)}" alt="After" /></div>
    <div class="divider" id="div"></div>
    <span class="badge before">BEFORE</span>
    <span class="badge after">AFTER</span>
  </div>
  <div class="bar">
    <span>Before</span>
    <input id="slider" type="range" min="0" max="100" value="50" />
    <span>After</span>
  </div>
  <script>
    const slider = document.getElementById('slider');
    const after = document.getElementById('after');
    const div = document.getElementById('div');
    const set = (v) => { after.style.clipPath = 'inset(0 0 0 ' + v + '%)'; div.style.left = v + '%'; };
    slider.addEventListener('input', () => set(slider.value));
    set(50);
  </script>
</body>
</html>
`;
  fs.writeFileSync(out, html, 'utf8');
  return out;
}

export function writeModelGalleryHtml(opts: {
  modelFile: string;
  images: { view?: string; path: string; width: number; height: number }[];
  meta?: { meshes?: number; triangles?: number; vertices?: number };
  htmlPath?: string;
}): string {
  const out = opts.htmlPath
    ? path.resolve(opts.htmlPath)
    : path.join(os.tmpdir(), `rubicon-3d-gallery-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.html`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const title = esc(path.basename(opts.modelFile));
  const stats = opts.meta
    ? `${opts.meta.meshes ?? 0} meshes · ${(opts.meta.triangles ?? 0).toLocaleString()} tris · ${(opts.meta.vertices ?? 0).toLocaleString()} verts`
    : '';
  const cards = opts.images.map((img) => `
    <figure class="card">
      <img src="${esc(path.resolve(img.path))}" alt="${esc(img.view || 'render')}" />
      <figcaption>${esc(img.view || path.basename(img.path))} (${img.width}×${img.height})</figcaption>
    </figure>`).join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title} — Rubicon 3D</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #111318; color: #e8ecf4; font: 13px/1.4 system-ui, sans-serif; }
  header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; gap: 12px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 15px; font-weight: 600; }
  .stats { color: #96a3bb; font-size: 12px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .card { margin: 0; background: #1a1d26; border: 1px solid #2a3040; border-radius: 8px; overflow: hidden; }
  .card img { display: block; width: 100%; height: auto; background: #141720; }
  figcaption { padding: 6px 10px; font-size: 12px; color: #b7c3d8; border-top: 1px solid #242938; }
</style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    <span class="stats">${esc(stats)}</span>
  </header>
  <div class="grid">${cards}</div>
</body>
</html>
`;
  fs.writeFileSync(out, html, 'utf8');
  return out;
}
