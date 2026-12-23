// Standalone headless 3D model snapshot, contact-sheet, turntable, and geometry inspector.
// Reuses Rubicon's studio-lit Three.js renderer (web/model-3d.js) over an ephemeral loopback server and headless
// Chromium CDP session. Never touches Rubicon's library database, config, or port 8420.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBinary, run } from './ffmpeg.ts';
import { markExternalToolActive } from './idle.ts';
import { BLENDER_MODEL_FORMATS, blenderToGlbScript, BROWSER_MODEL_FORMATS, MODEL_RESOURCE_EXTENSIONS, modelFormat } from './model-meta.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(APP_ROOT, 'web');

const SOFTWARE_WEBGL = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const RENDER_TIMEOUT_MS = 120_000;
const IDLE_CLOSE_MS = 60_000;

export const VIEW_PRESETS = ['iso', 'front', 'back', 'left', 'right', 'top', 'bottom', 'iso-back'] as const;
export type ViewPreset = (typeof VIEW_PRESETS)[number];
export type ViewSpec = ViewPreset | string | { name?: string; azimuth: number; elevation: number };

export interface RenderModelOptions {
  /** Absolute or relative path to a 3D model file on disk. */
  file: string;
  /** Output file path (single view or contact sheet) or output directory when saving multiple views. */
  outputPath?: string;
  /** Output directory when rendering multiple views (defaults to a temp dir or outputPath's directory). */
  outputDir?: string;
  /** Named views (iso, front, back, left, right, top, bottom, iso-back) or custom { azimuth, elevation }. */
  views?: ViewSpec[];
  /** When true and multiple views are requested, also composite a labeled contact sheet image. */
  contactSheet?: boolean;
  /** Output width in pixels (128-4096, default 1024). */
  width?: number;
  /** Output height in pixels (128-4096, default width). */
  height?: number;
  /** Image format: 'png' (default) or 'jpeg'. */
  format?: 'png' | 'jpeg';
  /** JPEG quality (0.1-1.0, default 0.92). */
  quality?: number;
  /** Render wireframe overlay. */
  wireframe?: boolean;
  /** Show X-ray armature/bones overlay if rigged. */
  rig?: boolean;
  /** Show studio floor grid. */
  grid?: boolean;
  /** CSS hex background (e.g. '#1d2027', '#ffffff') or 'transparent' (PNG only). */
  background?: string;
  /** Optional animation/pose clip index or name to select before capturing. */
  animation?: string | number;
  /** Optional animation timestamp in seconds. */
  animationTime?: number;
  /** Include base64 image payloads in the returned result (useful for MCP image responses). */
  includeData?: boolean;
}

export interface RenderedImage {
  view: string;
  path: string;
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: number;
  base64?: string;
}

export interface ModelGeometryMeta {
  bounds: { width: number; height: number; depth: number; center: [number, number, number] };
  meshes: number;
  triangles: number;
  vertices: number;
  hasRig: boolean;
  boneCount: number;
  animations: { name: string; duration: number }[];
}

export interface RenderModelResult {
  file: string;
  format: string;
  images: RenderedImage[];
  sheet?: RenderedImage;
  meta: ModelGeometryMeta | null;
}

export interface RenderTurntableOptions {
  file: string;
  outputPath?: string;
  size?: number;
  frames?: number;
  /** Optional animation/pose clip index or name to play during the turntable. */
  animation?: string | number;
}

export interface RenderTurntableResult {
  file: string;
  format: string;
  output: string;
  bytes: number;
  size: number;
  frames: number;
}

export interface InspectModelResult {
  file: string;
  format: string;
  size: number;
  meta: ModelGeometryMeta | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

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
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      'google-chrome', 'chromium',
    ];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', '/snap/bin/chromium', 'microsoft-edge', 'brave-browser'];
}

function blenderCandidates(): string[] {
  const configured = process.env.RUBICON_BLENDER?.trim();
  if (configured) return [configured];
  if (process.platform === 'darwin') {
    return ['blender', '/Applications/Blender.app/Contents/MacOS/Blender', '/opt/homebrew/bin/blender', '/usr/local/bin/blender'];
  }
  if (process.platform === 'win32') return ['blender'];
  return ['blender', '/snap/bin/blender', '/usr/local/bin/blender'];
}

async function findExecutable(candidates: string[]): Promise<string | null> {
  for (const bin of candidates) {
    try {
      const r = await run(bin, ['--version'], { timeoutMs: 5000 });
      if (r.code === 0) return bin;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const BLEND_TO_GLB_PY = blenderToGlbScript();

function decodeDataUrl(dataUrl: string): Buffer {
  const idx = dataUrl.indexOf(',');
  if (idx < 0) throw new Error('Invalid image data URL.');
  return Buffer.from(dataUrl.slice(idx + 1), 'base64');
}

function sanitizeStem(file: string): string {
  const base = path.basename(file, path.extname(file)).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'model';
}

interface MountedModel {
  id: number;
  file: string;
  dir: string;
  format: string;
  size: number;
  name: string;
  convertedGlb?: string;
}

/**
 * Reusable headless Chromium + ephemeral loopback HTTP session for rendering arbitrary local 3D model files.
 * Keeps the browser warm across consecutive calls (e.g. MCP tool calls) and auto-closes after idle.
 */
export class ModelRenderSession {
  private server: http.Server | null = null;
  private origin: string | null = null;
  private token = randomBytes(24).toString('hex');
  private browserBin: Promise<string | null> | null = null;
  private blenderBin: Promise<string | null> | null = null;
  private child: ReturnType<typeof spawn> | null = null;
  private ws: WebSocket | null = null;
  private profileDir: string | null = null;
  private tempDir: string | null = null;
  private mounted = new Map<number, MountedModel>();
  private nextSlot = 1;
  private nextCdpId = 1;
  private inflight = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private idleMs: number;

  constructor({ idleMs = IDLE_CLOSE_MS } = {}) {
    this.idleMs = idleMs;
  }

  private bumpIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => { void this.close(); }, this.idleMs);
    this.idleTimer.unref();
  }

  private async ensureServer() {
    if (this.server && this.origin) return this.origin;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Could not bind loopback render server.');
    }
    this.server = server;
    this.origin = `http://127.0.0.1:${addr.port}`;
    return this.origin;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.startsWith('/api/models/')) {
        if (req.headers.authorization !== `Bearer ${this.token}`) {
          res.writeHead(401).end();
          return;
        }
        const m = /^\/api\/models\/(\d+)\/(view\.glb|files\/(.+))$/.exec(pathname);
        if (!m) {
          res.writeHead(404).end();
          return;
        }
        const slot = this.mounted.get(Number(m[1]));
        if (!slot) {
          res.writeHead(404).end();
          return;
        }
        if (m[2] === 'view.glb') {
          if (!slot.convertedGlb || !fs.existsSync(slot.convertedGlb)) {
            res.writeHead(404).end();
            return;
          }
          await this.streamFile(res, slot.convertedGlb, 'model/gltf-binary');
          return;
        }
        const rel = m[3];
        if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.includes('\\')) {
          res.writeHead(400).end();
          return;
        }
        const target = path.resolve(slot.dir, rel);
        const relCheck = path.relative(slot.dir, target);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          res.writeHead(403).end();
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const isMain = target === slot.file;
        if (!isMain && !MODEL_RESOURCE_EXTENSIONS.has(ext)) {
          res.writeHead(403).end();
          return;
        }
        await this.streamFile(res, target, MIME[ext] ?? 'application/octet-stream');
        return;
      }

      // Serve static renderer assets from web/.
      const relWeb = pathname === '/' ? 'model-prewarm.html' : pathname.replace(/^\/+/, '');
      const filePath = path.resolve(WEB_DIR, relWeb);
      const webRel = path.relative(WEB_DIR, filePath);
      if (webRel.startsWith('..') || path.isAbsolute(webRel)) {
        res.writeHead(403).end();
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      await this.streamFile(res, filePath, MIME[ext] ?? 'application/octet-stream');
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    }
  }

  private async streamFile(res: http.ServerResponse, filePath: string, contentType: string) {
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  }

  private async ensureBrowser() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.child && this.child.exitCode === null) {
      return;
    }
    await this.closeBrowser();
    const origin = await this.ensureServer();
    this.browserBin ??= findExecutable(browserCandidates());
    const bin = await this.browserBin;
    if (!bin) {
      throw new Error('No Chromium/Chrome/Edge browser found for 3D rendering. Install Google Chrome or set RUBICON_CHROME.');
    }

    const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-chrome-'));
    this.profileDir = profile;
    const url = `${origin}/model-prewarm.html`;
    const args = [
      '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
      '--window-size=1024,1024', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      ...SOFTWARE_WEBGL,
      url,
    ];
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;

    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for headless browser.')), 15_000);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited (${code}).`));
      };
      child.once('exit', onExit);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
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
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type?: string; url?: string; webSocketDebuggerUrl?: string }[];
      pageWs = targets.find((t) => t.type === 'page' && t.url?.startsWith(origin))?.webSocketDebuggerUrl ?? '';
      if (!pageWs) await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('Headless browser page target not found.');

    const socket = new WebSocket(pageWs);
    this.ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout.')), 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error.')); }, { once: true });
    });

    socket.addEventListener('message', (ev) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      const entry = this.inflight.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.inflight.delete(msg.id);
      entry.resolve(msg);
    });
    socket.addEventListener('close', () => {
      for (const [id, entry] of this.inflight) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP connection closed.'));
        this.inflight.delete(id);
      }
    });

    await this.cdpSend('Network.enable', {});
    await this.cdpSend('Network.setExtraHTTPHeaders', { headers: { Authorization: `Bearer ${this.token}` } });

    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      ready = Boolean(await this.evalJs('typeof window.__captureModel === "function"', 5_000).catch(() => false));
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error('Headless 3D renderer page did not become ready.');
  }

  private cdpSend(method: string, params: object, timeoutMs = 30_000) {
    return new Promise<any>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error('CDP closed.'));
      const id = this.nextCdpId++;
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        reject(new Error(`CDP ${method} timed out.`));
      }, timeoutMs);
      this.inflight.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async evalJs(expression: string, timeoutMs = RENDER_TIMEOUT_MS) {
    for (let attempt = 0; ; attempt++) {
      const res = await this.cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
      const error = res.error?.message ?? res.result?.exceptionDetails?.exception?.description;
      if (error && attempt < 10 && /context was destroyed|Cannot find context/i.test(error)) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      if (error) throw new Error(error);
      return res.result?.result?.value;
    }
  }

  private async mountFile(filePath: string): Promise<{ slot: MountedModel; summary: object; cleanup: () => Promise<void> }> {
    const abs = path.resolve(filePath);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st?.isFile()) throw new Error(`Model file not found: ${abs}`);
    const format = modelFormat(abs);
    if (!BROWSER_MODEL_FORMATS.has(format) && !BLENDER_MODEL_FORMATS.has(format)) {
      throw new Error(`Unsupported 3D model format ".${format || '(none)'}". Supported: ${[...BROWSER_MODEL_FORMATS, ...BLENDER_MODEL_FORMATS].join(', ')}.`);
    }
    const id = this.nextSlot++;
    const slot: MountedModel = {
      id,
      file: abs,
      dir: path.dirname(abs),
      format,
      size: st.size,
      name: path.basename(abs),
    };
    if (BLENDER_MODEL_FORMATS.has(format)) {
      this.blenderBin ??= findExecutable(blenderCandidates());
      const blender = await this.blenderBin;
      if (!blender) throw new Error('Blender is required to render .blend files. Install Blender or set RUBICON_BLENDER.');
      this.tempDir ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-work-'));
      const outGlb = path.join(this.tempDir, `blend-${id}.glb`);
      const conv = await run(
        blender,
        ['--background', '--factory-startup', '--disable-autoexec', '-noaudio', '--python-exit-code', '1', '--python-expr', BLEND_TO_GLB_PY, '--', abs, outGlb],
        { timeoutMs: 120_000 },
      );
      if (conv.code !== 0 || !fs.existsSync(outGlb)) {
        throw new Error(`Blender could not convert ${slot.name} to glTF.`);
      }
      slot.convertedGlb = outGlb;
    }
    this.mounted.set(id, slot);
    const summary = {
      id,
      format,
      size: st.size,
      view: format === 'blend'
        ? `/api/models/${id}/view.glb`
        : `/api/models/${id}/files/${encodeURIComponent(slot.name)}`,
    };
    const cleanup = async () => {
      this.mounted.delete(id);
      if (slot.convertedGlb) await fs.promises.rm(slot.convertedGlb, { force: true }).catch(() => {});
    };
    return { slot, summary, cleanup };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const runWithActivity = async () => {
      // Signal to any running Rubicon server that 3D render/inspect tools are active so it defers auto-scans.
      void markExternalToolActive();
      try {
        return await fn();
      } finally {
        void markExternalToolActive();
      }
    };
    const p = this.queue.then(runWithActivity, runWithActivity);
    this.queue = p.then(() => undefined, () => undefined);
    return p;
  }

  render(opts: RenderModelOptions): Promise<RenderModelResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      await this.ensureBrowser();
      const { slot, summary, cleanup } = await this.mountFile(opts.file);
      try {
        const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
        const ext = format === 'jpeg' ? 'jpg' : 'png';
        const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const views = opts.views?.length ? opts.views : ['iso'];
        const res = await this.evalJs(
          `window.__captureModel(${JSON.stringify(summary)}, ${JSON.stringify({
            views,
            width: opts.width,
            height: opts.height,
            format,
            quality: opts.quality,
            wireframe: !!opts.wireframe,
            rig: !!opts.rig,
            grid: !!opts.grid,
            background: opts.background ?? null,
            animation: opts.animation ?? null,
            animationTime: opts.animationTime ?? null,
            contactSheet: !!opts.contactSheet,
            full: true,
          })})`,
        );
        if (!res?.ok) throw new Error(res?.error || '3D model render failed.');

        const stem = sanitizeStem(slot.file);
        const multi = res.shots.length > 1;
        const baseDir = opts.outputDir
          ? path.resolve(opts.outputDir)
          : opts.outputPath
            ? path.dirname(path.resolve(opts.outputPath))
            : await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-shots-'));
        await fs.promises.mkdir(baseDir, { recursive: true });

        const images: RenderedImage[] = [];
        for (const shot of res.shots as { view: string; dataUrl: string; width: number; height: number }[]) {
          const buf = decodeDataUrl(shot.dataUrl);
          const outFile = !multi && opts.outputPath && !opts.contactSheet
            ? path.resolve(opts.outputPath)
            : path.join(baseDir, `${stem}-${shot.view}.${ext}`);
          await fs.promises.writeFile(outFile, buf);
          images.push({
            view: shot.view,
            path: outFile,
            width: shot.width,
            height: shot.height,
            mimeType,
            bytes: buf.length,
            ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
          });
        }

        let sheet: RenderedImage | undefined;
        if (res.sheet) {
          const buf = decodeDataUrl(res.sheet.dataUrl);
          const sheetFile = opts.outputPath
            ? path.resolve(opts.outputPath)
            : path.join(baseDir, `${stem}-sheet.${ext}`);
          await fs.promises.writeFile(sheetFile, buf);
          sheet = {
            view: 'sheet',
            path: sheetFile,
            width: res.sheet.width,
            height: res.sheet.height,
            mimeType,
            bytes: buf.length,
            ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
          };
        }

        return { file: slot.file, format: slot.format, images, ...(sheet ? { sheet } : {}), meta: res.meta ?? null };
      } finally {
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  turntable(opts: RenderTurntableOptions): Promise<RenderTurntableResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      await this.ensureBrowser();
      const { slot, summary, cleanup } = await this.mountFile(opts.file);
      try {
        const size = Math.max(128, Math.min(1024, Math.round(opts.size ?? 480)));
        const frames = Math.max(8, Math.min(72, Math.round(opts.frames ?? 30)));
        const res = await this.evalJs(
          `window.__captureTurntable(${JSON.stringify(summary)}, ${JSON.stringify({ size, frames, animation: opts.animation ?? null })})`,
        );
        if (!res?.ok || !res.base64) throw new Error(res?.error || 'Turntable render failed.');
        const mjpeg = Buffer.from(res.base64, 'base64');
        this.tempDir ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-work-'));
        const mjpegFile = path.join(this.tempDir, `turntable-${slot.id}.mjpeg`);
        await fs.promises.writeFile(mjpegFile, mjpeg);
        const outPath = opts.outputPath
          ? path.resolve(opts.outputPath)
          : path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-shots-')), `${sanitizeStem(slot.file)}-turntable.gif`);
        await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
        const ffmpeg = resolveBinary(process.env.RUBICON_FFMPEG ?? '', 'ffmpeg');
        const filter = 'split[s0][s1];[s0]palettegen=max_colors=256:stats_mode=diff[p];[s1][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle';
        try {
          const enc = await run(ffmpeg, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'mjpeg', '-framerate', '12', '-i', mjpegFile,
            '-vf', filter, '-loop', '0', outPath,
          ], { timeoutMs: 60_000 });
          if (enc.code !== 0 || !fs.existsSync(outPath)) {
            throw new Error(`ffmpeg could not encode turntable GIF: ${enc.stderr.trim()}`);
          }
          const st = await fs.promises.stat(outPath);
          return { file: slot.file, format: slot.format, output: outPath, bytes: st.size, size, frames };
        } finally {
          await fs.promises.rm(mjpegFile, { force: true }).catch(() => {});
        }
      } finally {
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  inspect(filePath: string): Promise<InspectModelResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      await this.ensureBrowser();
      const { slot, summary, cleanup } = await this.mountFile(filePath);
      try {
        const res = await this.evalJs(`window.__inspectModel(${JSON.stringify(summary)})`);
        if (!res?.ok) throw new Error(res?.error || '3D model inspection failed.');
        return { file: slot.file, format: slot.format, size: slot.size, meta: res.meta ?? null };
      } finally {
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  private async closeBrowser() {
    try { this.ws?.close(); } catch {}
    this.ws = null;
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      this.child.kill();
      await Promise.race([once(this.child, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      if (this.child.exitCode === null) try { this.child.kill('SIGKILL'); } catch {}
    }
    this.child = null;
    if (this.profileDir) {
      await fs.promises.rm(this.profileDir, { recursive: true, force: true }).catch(() => {});
      this.profileDir = null;
    }
  }

  async close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.closeBrowser();
    if (this.server) {
      this.server.close();
      this.server = null;
      this.origin = null;
    }
    if (this.tempDir) {
      await fs.promises.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
      this.tempDir = null;
    }
  }
}

/** One-shot helper: renders snapshots of a local 3D model file and closes the headless browser. */
export async function renderModelFile(opts: RenderModelOptions): Promise<RenderModelResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.render(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: renders an animated 360° turntable GIF of a local 3D model file. */
export async function renderModelTurntable(opts: RenderTurntableOptions): Promise<RenderTurntableResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.turntable(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: inspects geometry, bounds, rig, and animations of a local 3D model file. */
export async function inspectModelFile(file: string): Promise<InspectModelResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.inspect(file);
  } finally {
    await session.close();
  }
}

const CLI_HELP = `Usage: node src/model-render.ts <model-file> [options]

Render studio-lit PNG/JPEG snapshots, multi-angle contact sheets, or 360° turntable GIFs
of any local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .usdz, .blend, ...).

Options:
  -o, --out <path>          Output file path (single view, contact sheet, or turntable GIF)
      --out-dir <dir>       Output directory when rendering multiple views
      --views <list>        Comma-separated views: iso,front,back,left,right,top,bottom,iso-back
      --sheet               Also composite a labeled multi-angle contact sheet image
      --size <px>           Square output size in pixels (default: 1024)
      --width <px>          Output width in pixels (128-4096)
      --height <px>         Output height in pixels (128-4096)
      --azimuth <deg>       Custom camera azimuth in degrees (overrides --views)
      --elevation <deg>     Custom camera elevation in degrees (default: 24)
      --format <png|jpeg>   Image format (default: png)
      --wireframe           Draw wireframe overlay
      --rig                 Show X-ray armature/bone overlay
      --grid                Show studio floor grid
      --bg <color>          Background hex color (e.g. #ffffff) or "transparent" (PNG)
      --animation <name|i>  Select an animation or pose clip by name or 0-based index
      --animation-time <s>  Seek animation clip to timestamp in seconds
      --turntable           Render an animated 360° turntable GIF instead of still shots
      --frames <n>          Turntable frame count (8-72, default: 30)
      --inspect             Print geometry/bounds/rig/animation metadata without rendering images
      --json                Print machine-readable JSON output
  -h, --help                Show this help message and exit
`;

async function runCli(argv: string[]) {
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(CLI_HELP);
    return;
  }
  let file = '';
  let outputPath: string | undefined;
  let outputDir: string | undefined;
  let views: ViewSpec[] | undefined;
  let contactSheet = false;
  let width: number | undefined;
  let height: number | undefined;
  let azimuth: number | undefined;
  let elevation: number | undefined;
  let format: 'png' | 'jpeg' = 'png';
  let wireframe = false;
  let rig = false;
  let grid = false;
  let background: string | undefined;
  let animation: string | number | undefined;
  let animationTime: number | undefined;
  let turntable = false;
  let frames: number | undefined;
  let inspect = false;
  let json = false;

  const nextVal = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`Option ${flag} requires a value.`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') { outputPath = nextVal(i++, a); continue; }
    if (a === '--out-dir') { outputDir = nextVal(i++, a); continue; }
    if (a === '--views') { views = nextVal(i++, a).split(',').map((s) => s.trim()).filter(Boolean); continue; }
    if (a === '--sheet' || a === '--contact-sheet') { contactSheet = true; continue; }
    if (a === '--size') { const n = Number(nextVal(i++, a)); width = n; height = n; continue; }
    if (a === '--width') { width = Number(nextVal(i++, a)); continue; }
    if (a === '--height') { height = Number(nextVal(i++, a)); continue; }
    if (a === '--azimuth') { azimuth = Number(nextVal(i++, a)); continue; }
    if (a === '--elevation') { elevation = Number(nextVal(i++, a)); continue; }
    if (a === '--format') {
      const f = nextVal(i++, a).toLowerCase();
      if (f !== 'png' && f !== 'jpeg' && f !== 'jpg') throw new Error(`Invalid format "${f}". Use png or jpeg.`);
      format = f === 'jpg' ? 'jpeg' : f;
      continue;
    }
    if (a === '--wireframe') { wireframe = true; continue; }
    if (a === '--rig') { rig = true; continue; }
    if (a === '--grid') { grid = true; continue; }
    if (a === '--bg' || a === '--background') { background = nextVal(i++, a); continue; }
    if (a === '--animation' || a === '--pose') { animation = nextVal(i++, a); continue; }
    if (a === '--animation-time') { animationTime = Number(nextVal(i++, a)); continue; }
    if (a === '--turntable') { turntable = true; continue; }
    if (a === '--frames') { frames = Number(nextVal(i++, a)); continue; }
    if (a === '--inspect') { inspect = true; continue; }
    if (a === '--json') { json = true; continue; }
    if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    if (!file) file = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!file) throw new Error('Specify a 3D model file path.');

  if (inspect) {
    const out = await inspectModelFile(file);
    if (json) console.log(JSON.stringify(out));
    else {
      console.log(`Model: ${out.file} (${out.format}, ${out.size} bytes)`);
      if (out.meta) {
        const { bounds, meshes, triangles, vertices, hasRig, boneCount, animations } = out.meta;
        console.log(`  Bounds: ${bounds.width} x ${bounds.height} x ${bounds.depth}`);
        console.log(`  Geometry: ${meshes} meshes, ${triangles} triangles, ${vertices} vertices`);
        if (hasRig) console.log(`  Rig: ${boneCount} bones`);
        if (animations.length) console.log(`  Animations: ${animations.map((c) => `${c.name} (${c.duration}s)`).join(', ')}`);
      }
    }
    return;
  }

  if (turntable) {
    const out = await renderModelTurntable({ file, outputPath, size: width, frames, animation });
    if (json) console.log(JSON.stringify(out));
    else console.log(`Saved turntable GIF (${out.size}px, ${out.frames} frames, ${out.bytes} bytes): ${out.output}`);
    return;
  }

  if (azimuth !== undefined || elevation !== undefined) {
    views = [{ name: 'custom', azimuth: azimuth ?? 38, elevation: elevation ?? 24 }];
  }
  const out = await renderModelFile({
    file, outputPath, outputDir, views, contactSheet, width, height, format, wireframe, rig, grid, background, animation, animationTime,
  });
  if (json) {
    console.log(JSON.stringify(out));
  } else {
    if (out.sheet) console.log(`Sheet: ${out.sheet.path} (${out.sheet.width}x${out.sheet.height})`);
    for (const img of out.images) console.log(`View ${img.view}: ${img.path} (${img.width}x${img.height})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
