// Entry point for server-side headless cover pre-warming (loaded by web/model-prewarm.html).
import { drawTurntable } from './model-3d.js';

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
