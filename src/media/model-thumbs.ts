// Pre-renders 3D model folder covers in the background using headless Chromium/Chrome/Edge over CDP,
// reusing web/model-3d.js so every device gets cached turntable GIFs on first visit.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Catalog } from '../catalog.ts';
import type { ModelRow } from '../db.ts';
import { run } from '../ffmpeg.ts';
import type { Locks } from '../lock.ts';
import { BLENDER_MODEL_FORMATS } from '../model-meta.ts';
import type { ModelArt } from './models.ts';

export type ModelThumbLocks = Pick<Locks, 'isLocked' | 'unscoped'>;

export interface ModelPrewarmAuth {
  origin: () => string | null;
  token: string;
}

/** Max model sizes rendered automatically: matches web/models.js and src/catalog.ts. */
const THUMB_MAX_BYTES = 50 * 1024 * 1024;
const LIGHT_THUMB_MAX_BYTES = 300 * 1024 * 1024;
/** Max candidates tried per folder before moving on. */
const MAX_COVER_TRIES = 4;
/** Time budget per model render before assuming the renderer stalled. */
const MODEL_TIMEOUT_MS = 90_000;
/** Brief rest between models so background pre-warming stays light. */
const REST_MS = 150;

const SOFTWARE_WEBGL = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const LEAN_CHROME_FLAGS = [
  '--disable-dev-shm-usage',
  '--disable-sync',
  '--disable-translate',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-default-browser-check',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints',
  '--js-flags=--max-old-space-size=512',
];

function browserCandidates(): string[] {
  const configured = process.env.RUBICON_CHROME?.trim();
  if (configured) return [configured];
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const out: string[] = [];
    for (const root of roots) {
      out.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
    return [...out, 'chrome', 'msedge'];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'google-chrome', 'chromium',
    ];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', '/snap/bin/chromium', 'microsoft-edge', 'brave-browser'];
}

function drawableSize(model: ModelRow) {
  const max = model.format === 'glb' ? LIGHT_THUMB_MAX_BYTES : THUMB_MAX_BYTES;
  return model.size <= max;
}

interface HeadlessSession {
  render(model: ModelRow): Promise<{ ok: boolean; permanent: boolean }>;
  close(): Promise<void>;
}

async function openHeadlessSession(bin: string, origin: string, token: string, signal: AbortSignal): Promise<HeadlessSession> {
  const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-prewarm-'));
  const url = `${origin}/model-prewarm.html`;
  const args = [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--window-size=400,400', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    ...LEAN_CHROME_FLAGS,
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    ...SOFTWARE_WEBGL,
    url,
  ];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // Not allowed on this system: keep default priority.
    }
  }
  let ws: WebSocket | null = null;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    try { ws?.close(); } catch {}
    ws = null;
    if (child.exitCode === null && !child.killed) {
      child.kill();
      await Promise.race([once(child, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      if (child.exitCode === null) try { child.kill('SIGKILL'); } catch {}
    }
    await fs.promises.rm(profile, { recursive: true, force: true }).catch(() => {});
  };

  const onAbort = () => { void close(); };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for headless browser')), 15_000);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited (${code})`));
      };
      child.once('exit', onExit);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          child.off('exit', onExit);
          resolve(m[1]);
        }
      });
    });

    const port = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs && !signal.aborted; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal })).json() as { type?: string; url?: string; webSocketDebuggerUrl?: string }[];
      pageWs = targets.find((t) => t.type === 'page' && t.url?.startsWith(origin))?.webSocketDebuggerUrl ?? '';
      if (!pageWs) await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('Headless browser page target not found');

    const socket = new WebSocket(pageWs);
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error')); }, { once: true });
    });

    let nextId = 1;
    const inflight = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    socket.addEventListener('message', (ev) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      const entry = inflight.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      inflight.delete(msg.id);
      entry.resolve(msg);
    });
    socket.addEventListener('close', () => {
      for (const [id, entry] of inflight) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP connection closed'));
        inflight.delete(id);
      }
    });

    const send = (method: string, params: object, timeoutMs = 30_000) => new Promise<any>((resolve, reject) => {
      if (closed || socket.readyState !== WebSocket.OPEN) return reject(new Error('CDP closed'));
      const id = nextId++;
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      inflight.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });

    const evalJs = async (expression: string, timeoutMs = MODEL_TIMEOUT_MS) => {
      for (let attempt = 0; ; attempt++) {
        const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
        const error = res.error?.message ?? res.result?.exceptionDetails?.exception?.description;
        if (error && attempt < 10 && /context was destroyed|Cannot find context/i.test(error)) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        if (error) throw new Error(error);
        return res.result?.result?.value;
      }
    };

    await send('Network.enable', {});
    await send('Network.setExtraHTTPHeaders', { headers: { Authorization: `Bearer ${token}` } });
    // Wait until model-prewarm.html has finished loading its module script.
    let ready = false;
    for (let i = 0; i < 150 && !ready && !signal.aborted; i++) {
      ready = Boolean(await evalJs('typeof window.__renderModel === "function"', 5_000).catch(() => false));
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error('Headless pre-warm page did not become ready');

    return {
      async render(model: ModelRow) {
        const v = `v=${model.mtime}`;
        const summary = {
          id: model.id,
          format: model.format,
          size: model.size,
          view: model.format === 'blend'
            ? `/api/models/${model.id}/view.glb?${v}`
            : `/api/models/${model.id}/files/${encodeURIComponent(model.name)}?${v}`,
        };
        const out = await evalJs(`window.__renderModel(${JSON.stringify(summary)})`, MODEL_TIMEOUT_MS);
        return { ok: !!out?.ok, permanent: !!out?.permanent };
      },
      async close() {
        signal.removeEventListener('abort', onAbort);
        await close();
      },
    };
  } catch (err) {
    signal.removeEventListener('abort', onAbort);
    await close();
    throw err;
  }
}

/**
 * Background pre-warmer for 3D model folder covers. Runs after library scans when enabled and a local Chromium
 * browser is available, caching turntable GIFs (and static previews) into `cache/models/` so every device gets
 * instant covers without waiting to render them on the fly. Locked folders and libraries are always skipped.
 */
export class ModelThumbs {
  private catalog: Catalog;
  private models: ModelArt;
  private locks?: ModelThumbLocks;
  private auth?: ModelPrewarmAuth;
  private isPlaybackBusy?: () => boolean;
  private running: Promise<void> | null = null;
  private queued = false;
  private controller = new AbortController();
  private browser: Promise<string | null> | null = null;

  paused = false;
  private checked = 0;
  private total = 0;
  private completed = 0;
  private failed = 0;

  constructor(catalog: Catalog, models: ModelArt, locks?: ModelThumbLocks, auth?: ModelPrewarmAuth, isPlaybackBusy?: () => boolean) {
    this.catalog = catalog;
    this.models = models;
    this.locks = locks;
    this.auth = auth;
    this.isPlaybackBusy = isPlaybackBusy;
  }

  get activity() {
    return {
      running: !!this.running,
      checked: this.checked,
      total: this.total,
      completed: this.completed,
      failed: this.failed,
    };
  }

  schedule() {
    if (!this.auth || this.paused || this.controller.signal.aborted) return;
    if (!this.auth.origin()) return;
    this.queued = true;
    if (this.running) return;
    const start = () => {
      this.running = (async () => {
        while (this.queued && !this.paused && !this.controller.signal.aborted) {
          this.queued = false;
          await this.prewarm();
        }
      })().finally(() => { this.running = null; });
    };
    if (this.locks) this.locks.unscoped(start);
    else start();
  }

  async stop() {
    this.controller.abort();
    await this.running;
  }

  /** Wait until the current pre-warm pass finishes. Mostly for tests. */
  async idle() {
    while (this.running) await this.running;
  }

  private findBrowser() {
    this.browser ??= (async () => {
      for (const bin of browserCandidates()) {
        try {
          const r = await run(bin, ['--version'], { timeoutMs: 5000 });
          if (r.code === 0) return bin;
        } catch {
          // Try next candidate.
        }
      }
      return null;
    })();
    return this.browser;
  }

  private async prewarm() {
    const signal = this.controller.signal;
    const origin = this.auth?.origin();
    if (!origin || !this.auth) return;

    const groups = this.catalog.modelCoverCandidates(MAX_COVER_TRIES)
      .map((list) => list.filter((m) => !this.locks?.isLocked(m.path, m.library_id)))
      .filter((list) => list.length > 0);
    if (!groups.length) return;

    const canConvertBlend = await this.models.canConvert();
    // Filter to albums whose top candidate does not already have its target thumbnail cached.
    const pending: ModelRow[][] = [];
    for (const list of groups) {
      const top = list[0];
      if (this.models.hasAnimatedThumb(top)) continue;
      if (BLENDER_MODEL_FORMATS.has(top.format) && !canConvertBlend && this.models.hasStaticThumb(top)) continue;
      pending.push(list);
    }
    if (!pending.length) return;

    const browser = await this.findBrowser();
    this.checked = 0;
    this.completed = 0;
    this.failed = 0;
    this.total = pending.length;

    let session: HeadlessSession | null = null;
    try {
      for (const list of pending) {
        if (this.paused || signal.aborted) return;
        let solved = false;
        let hadFailure = false;
        for (const model of list) {
          if (this.paused || signal.aborted) return;
          // Yield to active video transcodes so background SwiftShader rendering never degrades live playback.
          while (this.isPlaybackBusy?.() && !this.paused && !signal.aborted) {
            if (session) {
              await session.close().catch(() => {});
              session = null;
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
          if (this.paused || signal.aborted) return;
          if (this.locks?.isLocked(model.path, model.library_id)) continue;
          if (this.models.hasAnimatedThumb(model)) {
            solved = true;
            break;
          }
          const isBlend = BLENDER_MODEL_FORMATS.has(model.format);
          const viewable = await this.models.canView(model);
          if (!viewable || !drawableSize(model)) {
            // Even when WebGL can't draw it, Blender and 3MF files may carry an embedded static preview.
            if (await this.models.tryExtractPreview(model)) {
              this.completed++;
              solved = true;
              break;
            }
            if (!viewable) {
              this.catalog.recordModelThumbFailure(model.id, model.mtime);
              hadFailure = true;
              continue;
            }
            // Oversized: don't record as permanently broken; try next candidate if any.
            continue;
          }
          if (!browser) {
            if (await this.models.tryExtractPreview(model)) {
              this.completed++;
              solved = true;
              break;
            }
            continue;
          }
          let result: { ok: boolean; permanent: boolean } = { ok: false, permanent: false };
          try {
            session ??= await openHeadlessSession(browser, origin, this.auth.token, signal);
            result = await session.render(model);
          } catch {
            // Browser crashed or timed out: close it so the next model gets a clean instance.
            await session?.close().catch(() => {});
            session = null;
          }
          if (this.paused || signal.aborted) return;
          if (result.ok) {
            this.completed++;
            solved = true;
            break;
          }
          // For Blender or 3MF files whose 3D draw failed, fall back to any embedded static preview.
          if (isBlend || model.format === '3mf') {
            if (await this.models.tryExtractPreview(model)) {
              this.completed++;
              solved = true;
              break;
            }
          }
          if (result.permanent) {
            this.catalog.recordModelThumbFailure(model.id, model.mtime);
            hadFailure = true;
          }
        }
        if (!solved && hadFailure) this.failed++;
        this.checked++;
        if (REST_MS > 0 && !this.paused && !signal.aborted) {
          await new Promise((r) => setTimeout(r, REST_MS));
        }
      }
    } finally {
      await session?.close().catch(() => {});
    }
  }
}
