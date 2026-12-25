// Entry point for server-side headless cover pre-warming and agent 3D snapshots (loaded by web/model-prewarm.html).
import { compareModels, drawTurntable, fitPlateModel, inspectModel, makeImagePreview, measureModel, probeWebgl, renderModelShots, wrapLimbModel } from './model-3d.js';

window.__compareDrawing = async (entry, pictureUrl, opts = {}) => {
  try {
    const { compareModelToDrawing } = await import('./drawing-compare.js');
    const result = await compareModelToDrawing(entry, pictureUrl, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Compare failed.') };
  }
};

window.__probeWebgl = () => probeWebgl();

window.__compareModels = async (entries, opts = {}) => {
  try {
    const result = await compareModels(entries, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Compare failed.') };
  }
};

window.__renderModel = async (model) => {
  try {
    const blob = await drawTurntable(model, { yieldMs: 0 });
    if (!blob) return { ok: false, permanent: true };
    const res = await fetch(`/api/models/${model.id}/thumb`, {
      method: 'PUT',
      body: blob,
      headers: { 'Content-Type': 'video/x-motion-jpeg' },
    });
    return { ok: res.ok, permanent: false };
  } catch (err) {
    const msg = String(err?.message ?? err ?? '');
    const transient = err instanceof TypeError || /\b(401|403|404|413|429|5\d\d)\b/.test(msg);
    return { ok: false, permanent: !transient };
  }
};

window.__captureModel = async (model, opts = {}) => {
  try {
    const result = await renderModelShots(model, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Render failed.') };
  }
};

window.__inspectModel = async (model, opts = {}) => {
  try {
    const meta = await inspectModel(model, opts);
    return { ok: true, meta };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Inspect failed.') };
  }
};

window.__measureModel = async (model, opts = {}) => {
  try {
    const result = await measureModel(model, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Measure failed.') };
  }
};

window.__fitPlate = async (model, opts = {}) => {
  try {
    const result = await fitPlateModel(model, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Fit failed.') };
  }
};

window.__wrapLimb = async (model, opts = {}) => {
  try {
    const result = await wrapLimbModel(model, opts);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Wrapping failed.') };
  }
};

window.__makePreview = async (dataUrl, opts = {}) => {
  try {
    const preview = await makeImagePreview(dataUrl, opts);
    return { ok: true, ...preview };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Preview encoding failed.') };
  }
};

window.__captureTurntable = async (model, opts = {}) => {
  try {
    const blob = await drawTurntable(model, {
      side: Math.max(128, Math.min(1024, Math.round(Number(opts.size ?? 480)))),
      frames: Math.max(8, Math.min(72, Math.round(Number(opts.frames ?? 30)))),
      full: true,
      animation: opts.animation ?? null,
      animationTime: opts.animationTime ?? null,
      only: opts.only ?? null,
      hide: opts.hide ?? null,
      yieldMs: 0,
    });
    if (!blob) return { ok: false, error: 'Model has no visible geometry to render.' };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { ok: true, base64: btoa(binary) };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? 'Turntable render failed.') };
  }
};
