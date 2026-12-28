// Rubicon's desktop window: the web client in an Electron window instead of a browser tab.
// It doesn't run the server; it opens one that is already running (the tray app starts it on Windows).
//
//   electron . [http://127.0.0.1:8420]
//
// With no address it uses RUBICON_PORT, or 8420, on this computer. Opening it while a window is already up
// closes that window and opens a new one, so a launch never leaves a page from an older version on screen.
import { app, BrowserWindow, desktopCapturer, ipcMain, Menu, screen, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Keep the window's browser profile (its cache holds artwork) in Rubicon's data folder, with the rest of
// the library's private data, rather than in a separate folder of its own. Same rule as defaultDataDir().
function dataDir() {
  if (process.env.RUBICON_DATA_DIR) return path.resolve(process.env.RUBICON_DATA_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Rubicon');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Rubicon');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'rubicon');
}

const profileDir = path.join(dataDir(), 'desktop');
app.setPath('userData', profileDir);

// The window draws with the graphics card, unless RUBICON_NO_GPU=1 or that part of Electron failed twice in a row in the
// last week. Once is normal (after sleep or a driver update, say), and the third time Electron closes the whole window.
const gpuTroubleFile = path.join(profileDir, 'gpu-trouble');
const GPU_TROUBLE_MS = 7 * 24 * 60 * 60_000;
const GPU_AGAIN_MS = 2 * 60_000;
let gpuFailedAt = -Infinity;
if (process.env.RUBICON_NO_GPU === '1' || hadGpuTrouble()) app.disableHardwareAcceleration();
app.on('child-process-gone', (_event, { type, reason }) => {
  if (type !== 'GPU' || reason === 'clean-exit' || reason === 'killed') return;
  const again = performance.now() - gpuFailedAt < GPU_AGAIN_MS;
  gpuFailedAt = performance.now();
  if (!again) return;
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(gpuTroubleFile, '');
  } catch {
    // Not worth bothering anyone about.
  }
});

function hadGpuTrouble() {
  const st = fs.statSync(gpuTroubleFile, { throwIfNoEntry: false });
  return !!st && Date.now() - st.mtimeMs < GPU_TROUBLE_MS;
}
app.setName('Rubicon');
if (process.platform === 'win32') app.setAppUserModelId('Rubicon');

/** The server address from the command line, or this computer's default. Localhost as IPv4: it listens on 0.0.0.0. */
function serverUrl(argv) {
  const arg = argv.slice(1).find((a) => /^https?:\/\//i.test(a));
  const url = new URL(arg ?? `http://127.0.0.1:${process.env.RUBICON_PORT || 8420}/`);
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

let win = null;
const target = serverUrl(process.argv);
let retryTimer = null;
let pendingCapture = null; // { id: string, audio: boolean, at: number } | null

ipcMain.handle('rubicon:list-capture-sources', async (event) => {
  if (!sameOrigin(event.senderFrame?.url || event.sender.getURL())) return [];
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true,
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.id.startsWith('screen:') ? 'screen' : 'window',
    thumbnail: s.thumbnail?.isEmpty() ? '' : s.thumbnail.toDataURL(),
    appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : '',
  }));
});

ipcMain.handle('rubicon:select-capture-source', (event, payload) => {
  if (!sameOrigin(event.senderFrame?.url || event.sender.getURL())) return false;
  if (payload && typeof payload.id === 'string' && payload.id) {
    pendingCapture = { id: payload.id, audio: Boolean(payload.audio), at: Date.now() };
    return true;
  }
  pendingCapture = null;
  return false;
});
const notifyLauncher = (message) => {
  if (process.argv.includes('--notify-launcher')) process.stdout.write(`${message}\n`);
};

const TAKEOVER_MS = 10_000;

/**
 * Asking for the lock while another window holds it sends that window a 'second-instance' event, and it quits.
 * Keep asking until it has gone.
 */
async function takeOver() {
  for (const deadline = Date.now() + TAKEOVER_MS; Date.now() < deadline;) {
    if (app.requestSingleInstanceLock()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

// A newer launch is replacing this window.
app.on('second-instance', () => {
  saveBounds();
  app.exit(0);
});
app.on('window-all-closed', () => app.quit());

takeOver().then((owned) => {
  if (!owned) {
    console.error('Rubicon could not close the window that is already open.');
    app.exit(1);
    return;
  }
  return app.whenReady().then(() => {
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    createWindow();
  });
});

function createWindow() {
  const bounds = readBounds();
  win = new BrowserWindow({
    width: bounds?.width ?? 1280,
    height: bounds?.height ?? 800,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 480,
    minHeight: 360,
    title: 'Rubicon',
    icon: windowIcon(),
    backgroundColor: '#101115',
    show: false,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  if (bounds?.maximized) win.maximize();
  win.once('ready-to-show', () => {
    win.show();
    notifyLauncher('Rubicon desktop ready');
  });
  win.on('close', () => saveBounds());
  win.on('closed', () => {
    win = null;
    clearTimeout(retryTimer);
  });

  const contents = win.webContents;
  // The page is the only thing this window shows. Links elsewhere open in the browser.
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!sameOrigin(url)) {
      event.preventDefault();
      openOutside(url);
    }
  });
  const ALLOWED_PERMISSIONS = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'clipboard-read',
    'media',
    'display-capture',
    'audioCapture',
    'videoCapture',
  ]);
  contents.session.setPermissionRequestHandler((wc, permission, callback, details) => {
    const reqUrl = details?.requestingUrl || wc.getURL();
    callback(sameOrigin(reqUrl) && ALLOWED_PERMISSIONS.has(permission));
  });
  contents.session.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    if (requestingOrigin && requestingOrigin !== target.origin) return false;
    return ALLOWED_PERMISSIONS.has(permission);
  });
  contents.session.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const reqUrl = request.frame?.url || contents.getURL();
      if (!sameOrigin(reqUrl)) {
        callback({});
        return;
      }
      const pending = pendingCapture && Date.now() - pendingCapture.at < 30_000 ? pendingCapture : null;
      pendingCapture = null;
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const chosen = (pending && sources.find((s) => s.id === pending.id))
        || sources.find((s) => s.id.startsWith('screen:'))
        || sources[0];
      if (!chosen) {
        callback({});
        return;
      }
      const wantAudio = Boolean(request.audioRequested && (pending ? pending.audio : true));
      const grant = { video: chosen };
      if (wantAudio && process.platform === 'win32') {
        grant.audio = 'loopback';
      }
      callback(grant);
    } catch {
      callback({});
    }
  });
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: replaced by another navigation.
    if (!sameOrigin(url)) return;
    showUnreachable();
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && handleShortcut(input)) event.preventDefault();
  });

  load();
}

function load() {
  clearTimeout(retryTimer);
  win?.loadURL(target.href).catch(() => {}); // Failures are handled by did-fail-load.
}

/** A plain page while the server is down or still starting, then try again. */
function showUnreachable() {
  const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rubicon</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; height: 100vh; display: grid; place-content: center; text-align: center;
         background: #101115; color: #e8e6e3; font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 26rem; padding: 40px; border-radius: 18px; background: #17181e; border: 1px solid #32343e; }
  main::before { content: "Rubicon"; color: #ffbd59; font-size: 16px; font-weight: 700; }
  h1 { font-size: 24px; letter-spacing: -.03em; margin: 16px 0 8px; }
  p { margin: 0; color: #b5b6bf; text-wrap: balance; overflow-wrap: anywhere; }
</style>
<main>
  <h1>Waiting for the Rubicon server</h1>
  <p role="status" aria-live="polite">Nothing is answering at ${escapeHtml(target.origin)} yet. This page retries on its own.</p>
</main>`;
  win?.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page)).catch(() => {});
  clearTimeout(retryTimer);
  retryTimer = setTimeout(load, 2000);
}

function handleShortcut(input) {
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  const contents = win.webContents;
  if (input.key === 'F5' || (mod && input.key.toLowerCase() === 'r')) {
    load();
    return true;
  }
  if (input.key === 'F11' && process.platform !== 'darwin') {
    win.setFullScreen(!win.isFullScreen());
    return true;
  }
  if (input.key === 'F12' || (mod && (input.shift || (process.platform === 'darwin' && input.alt)) && input.key.toLowerCase() === 'i')) {
    contents.toggleDevTools();
    return true;
  }
  if (process.platform === 'darwin') return false; // The default menu has zoom.
  if (mod && (input.key === '=' || input.key === '+')) {
    contents.setZoomLevel(Math.min(contents.getZoomLevel() + 0.5, 5));
    return true;
  }
  if (mod && input.key === '-') {
    contents.setZoomLevel(Math.max(contents.getZoomLevel() - 0.5, -3));
    return true;
  }
  if (mod && input.key === '0') {
    contents.setZoomLevel(0);
    return true;
  }
  return false;
}

function sameOrigin(url) {
  try {
    return new URL(url).origin === target.origin;
  } catch {
    return false;
  }
}

function openOutside(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url);
  } catch {
    // Not a URL; ignore it.
  }
}

/** The tray app's icon, once tray\build.cmd has drawn it. */
function windowIcon() {
  const ico = path.join(here, '..', 'tray', 'icon.ico');
  return process.platform === 'win32' && fs.existsSync(ico) ? ico : undefined;
}

// ---- Window size and position, kept between runs ----

const boundsFile = path.join(profileDir, 'window.json');

function readBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile, 'utf8'));
    if (!Number.isFinite(b.width) || !Number.isFinite(b.height)) return null;
    // Forget the position if it's on a screen that isn't connected any more.
    const area = screen.getDisplayMatching(b).workArea;
    const visible = b.x < area.x + area.width && b.x + b.width > area.x &&
      b.y < area.y + area.height && b.y + b.height > area.y;
    return visible ? b : { width: b.width, height: b.height, maximized: b.maximized };
  } catch {
    return null;
  }
}

function saveBounds() {
  if (!win) return;
  try {
    const b = win.getNormalBounds();
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(boundsFile, JSON.stringify({ ...b, maximized: win.isMaximized() }));
  } catch {
    // Not worth bothering anyone about.
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
