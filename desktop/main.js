import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const notifyLauncher = process.argv.includes('--notify-launcher');
const supplied = process.argv.find((arg) => /^https?:\/\//.test(arg));
const requested = supplied ? new URL(supplied) : null;
const existingOrigin = requested && ['http:', 'https:'].includes(requested.protocol)
  && ['localhost', '127.0.0.1', '[::1]'].includes(requested.hostname) && !requested.username && !requested.password
  ? requested.origin : null;
const notifyReady = () => { if (notifyLauncher) console.log('Rubicon desktop ready'); };

app.setName('Rubicon');
app.setPath('userData', path.resolve(process.env.RUBICON_VIDEO_DESKTOP_DATA
  || path.join(app.getPath('appData'), 'Rubicon Video Desktop')));

let child;
let window;
let origin;
let quitting = false;

function openWindow() {
  if (window) {
    window.show();
    window.focus();
    return;
  }
  if (!origin) return;
  window = new BrowserWindow({
    title: 'Rubicon', width: 1280, height: 860, minWidth: 420, minHeight: 560,
    backgroundColor: '#151b26', show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)) },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  if (process.env.RUBICON_VIDEO_DESKTOP_TEST !== '1') {
    window.once('ready-to-show', () => window?.show());
  }
  window.once('closed', () => { window = undefined; });
  void window.loadURL(origin).then(notifyReady).catch(() => {
    if (!quitting) fail('The Rubicon window could not load the local server.');
  });
}

function fail(message) {
  quitting = true;
  if (process.env.RUBICON_VIDEO_DESKTOP_TEST !== '1') dialog.showErrorBox('Rubicon could not start', message);
  else console.error(message);
  app.exit(1);
}

if (!app.requestSingleInstanceLock()) {
  notifyReady();
  app.quit();
} else {
  ipcMain.handle('rubicon:choose-folder', async (event) => {
    if (event.sender !== window?.webContents || !event.senderFrame || new URL(event.senderFrame.url).origin !== origin) return null;
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  app.on('second-instance', openWindow);
  app.on('activate', openWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    if (child?.connected) child.disconnect();
  });
  app.whenReady().then(() => {
    if (supplied) {
      if (!existingOrigin) {
        fail('The existing Rubicon server must use a local loopback address.');
        return;
      }
      origin = existingOrigin;
      openWindow();
      return;
    }
    const script = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const node = process.env.RUBICON_VIDEO_NODE || 'node';
    child = spawn(node, [script], {
      windowsHide: true, env: { ...process.env, RUBICON_VIDEO_PARENT: 'electron' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timeout = setTimeout(() => fail('Rubicon could not reach its server. Check Node.js and the port.'), 15_000);
    child.on('message', (message) => {
      if (message?.error) {
        clearTimeout(timeout);
        fail(message.error);
        return;
      }
      if (!Number.isInteger(message?.port)) return;
      clearTimeout(timeout);
      origin = 'http://127.0.0.1:' + message.port;
      if (window) void window.loadURL(origin).catch(() => fail('The updated server could not be reached.'));
      else openWindow();
    });
    child.once('error', () => {
      clearTimeout(timeout);
      if (!quitting) fail('Install Node.js 24 or later to open Rubicon.');
    });
    child.once('exit', () => {
      clearTimeout(timeout);
      if (!quitting) fail('The Rubicon server stopped. Check the port and data folder.');
    });
  });
}
