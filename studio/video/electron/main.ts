import { app, BrowserWindow, dialog, Menu, session } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { startEditorServer } from '../server/app.js';

app.commandLine.appendSwitch('force_high_performance_gpu');
app.setName('OpenCutStudio');
const defaultUserData = path.join(app.getPath('appData'), 'OpenCutStudio');
const legacyUserData = path.join(app.getPath('appData'), 'OpenCut');
// Keep existing libraries and saved project-folder preferences available after the rename.
app.setPath(
  'userData',
  process.env.VIDEO_EDITOR_USER_DATA_DIR ??
    (existsSync(defaultUserData) || !existsSync(legacyUserData) ? defaultUserData : legacyUserData)
);
let window: BrowserWindow | null = null;
let backend: Awaited<ReturnType<typeof startEditorServer>> | undefined;
let startup: Promise<void> | undefined;
let quitting = false;
let shutdownComplete = false;

function isEditorURL(value: string) {
  try {
    return !!backend && new URL(value).origin === backend.url;
  } catch {
    return false;
  }
}

async function createWindow() {
  const current = new BrowserWindow({
    title: 'OpenCutStudio',
    width: 1440,
    height: 960,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: '#141618',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  window = current;
  current.on('closed', () => {
    if (window === current) window = null;
  });
  current.webContents.on('will-navigate', (event, url) => {
    if (!isEditorURL(url)) event.preventDefault();
  });
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  current.webContents.session.setPermissionRequestHandler((contents, permission, callback) => {
    callback(
      contents === current.webContents &&
        isEditorURL(contents.getURL()) &&
        ['clipboard-sanitized-write', 'fullscreen'].includes(permission)
    );
  });
  current.webContents.session.setPermissionCheckHandler(
    (contents, permission, origin) =>
      contents === current.webContents &&
      isEditorURL(origin) &&
      ['clipboard-sanitized-write', 'fullscreen'].includes(permission)
  );
  await current.loadURL(
    'data:text/html;charset=utf-8,' +
      encodeURIComponent(`
    <!doctype html><html><head><title>OpenCutStudio</title></head>
    <body style="margin:0;background:#141618;color:#e6e8e9;font:16px system-ui;display:grid;place-content:center;height:100vh;text-align:center">
    <h1>OpenCutStudio</h1><p>Opening your workspace…</p></body></html>
  `)
  );
  if (backend && !current.isDestroyed()) await current.loadURL(backend.url);
}

async function start() {
  await app.whenReady();
  // The renderer only needs this editor's backend. Install before creating a
  // window so startup, subresources, and redirects cannot reach remote services.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const protocol = new URL(details.url).protocol;
    callback({
      cancel: !isEditorURL(details.url) && !['data:', 'blob:', 'about:'].includes(protocol),
    });
  });
  app.on('activate', () => {
    if (!window && !quitting) void createWindow().catch(showStartupError);
  });
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([
          { role: 'appMenu' },
          {
            label: 'Edit',
            submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
          },
          { role: 'windowMenu' },
        ])
      : null
  );
  await createWindow();
  // Set storage before importing the backend, whose modules initialize the media folders.
  const storagePreference = path.join(app.getPath('userData'), 'project-folder.json');
  let preferredDirectory: string | undefined;
  try {
    const preference = JSON.parse(await fs.readFile(storagePreference, 'utf8'));
    if (typeof preference.directory === 'string' && path.isAbsolute(preference.directory)) {
      // Report unavailable drives instead of silently starting a different workspace.
      preferredDirectory = preference.directory;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (preferredDirectory && !process.env.VIDEO_EDITOR_DATA_DIR) {
    try {
      await fs.access(preferredDirectory);
    } catch {
      preferredDirectory = undefined;
    }
  }
  process.env.VIDEO_EDITOR_DATA_DIR ??=
    preferredDirectory ?? path.join(app.getPath('userData'), 'data');
  const root = app.getAppPath();
  const moduleURL = new URL('./backend.mjs', import.meta.url).href;
  const { startEditorServer } = (await import(moduleURL)) as typeof import('../server/app.js');
  const gpuInfo = (await app.getGPUInfo('basic')) as {
    gpuDevice?: { vendorId?: number; deviceString?: string; active?: boolean }[];
  };
  const adapters = (gpuInfo.gpuDevice ?? []).map(
    (device) =>
      `${device.vendorId === 0x10de ? 'NVIDIA' : 'GPU'} ${device.deviceString ?? 'adapter'}${device.active ? ' (active)' : ''}`
  );
  backend = await startEditorServer({
    recording: {
      windowId: () => {
        if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
        return window.getNativeWindowHandle().readUInt32LE();
      },
      confirm: async (options, input) => {
        if (!window || window.isDestroyed()) return false;
        if ('delay' in options) {
          const target =
            options.source === 'desktop'
              ? 'your entire desktop, including notifications'
              : 'the OpenCutStudio window';
          const result = await dialog.showMessageBox(window, {
            type: 'question',
            buttons: ['Cancel', 'Take screenshot'],
            defaultId: 0,
            cancelId: 0,
            message: 'Take a screenshot of ' + target + '?',
            detail:
              (options.delay ? 'Capture starts in ' + options.delay + ' seconds. ' : '') +
              'The PNG will be saved in the active project.',
          });
          return result.response === 1;
        }
        if (options.source === 'microphone' || options.source === 'system') {
          const result = await dialog.showMessageBox(window, {
            type: 'question',
            buttons: ['Cancel', 'Start recording'],
            defaultId: 0,
            cancelId: 0,
            message:
              options.source === 'microphone' ? 'Record your microphone?' : 'Record system audio?',
            detail:
              'Audio only · ' +
              input +
              '\nUp to ' +
              options.seconds +
              ' seconds. The WAV will be saved in the active project.',
          });
          return result.response === 1;
        }
        const result = await dialog.showMessageBox(window, {
          type: 'question',
          buttons: ['Cancel', 'Start recording'],
          defaultId: 0,
          cancelId: 0,
          message:
            options.source === 'desktop'
              ? 'Record your entire desktop?'
              : 'Record the OpenCutStudio window?',
          detail: [
            options.source === 'desktop'
              ? 'All visible apps and notifications may be captured.'
              : 'Everything visible in the editor may be captured.',
            options.audio ? 'Audio input: ' + input : 'Audio is off.',
            'Up to ' +
              options.seconds +
              ' seconds at ' +
              options.fps +
              ' fps. The video will be saved in the active project.',
          ].join('\n'),
        });
        return result.response === 1;
      },
    },
    projectsFile: path.join(app.getPath('userData'), 'projects.json'),
    connectionTokenFile: path.join(app.getPath('userData'), 'connection-token'),
    chooseProjectFile: async () => {
      if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
      const result = await dialog.showOpenDialog(window, {
        title: 'Open saved project file',
        defaultPath: process.env.VIDEO_EDITOR_DATA_DIR,
        filters: [{ name: 'OpenCutStudio project', extensions: ['ocut', 'json'] }],
        properties: ['openFile'],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    chooseProjectLocation: async (existing) => {
      if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
      const result = await dialog.showOpenDialog(window, {
        title: existing ? 'Open project folder' : 'Choose a drive or folder for your new project',
        defaultPath: process.env.VIDEO_EDITOR_DATA_DIR,
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    desktopGraphics: { adapters, features: { ...app.getGPUFeatureStatus() } },
    port: Number(process.env.PORT ?? 0),
    staticDir: path.join(root, 'dist'),
    // FFmpeg reads files itself, so bundled sample images must live outside ASAR.
    demoDir: app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'demo')
      : path.join(root, 'dist', 'demo'),
    chooseProjectDirectory: async () => {
      if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
      const result = await dialog.showOpenDialog(window, {
        title: 'Choose an empty project folder',
        defaultPath: process.env.VIDEO_EDITOR_DATA_DIR,
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    rememberProjectDirectory: async (directory) => {
      await fs.writeFile(`${storagePreference}.tmp`, JSON.stringify({ directory }));
      await fs.rename(`${storagePreference}.tmp`, storagePreference);
      process.env.VIDEO_EDITOR_DATA_DIR = directory;
    },
    chooseMediaFiles: async () => {
      if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
      const result = await dialog.showOpenDialog(window, {
        title: 'Import media',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'Media',
            extensions: [
              'mp4',
              'mov',
              'mkv',
              'webm',
              'avi',
              'm4v',
              'mp3',
              'wav',
              'aac',
              'flac',
              'ogg',
              'm4a',
              'png',
              'jpg',
              'jpeg',
              'webp',
              'gif',
              'ts',
              'mts',
              'm2ts',
              'mxf',
              'mpeg',
              'mpg',
              'wmv',
              'ogv',
              'bmp',
              'tif',
              'tiff',
            ],
          },
        ],
      });
      return result.canceled ? [] : result.filePaths;
    },
    chooseExportFile: async (name, extension) => {
      if (!window || window.isDestroyed()) throw Error('The editor window is closed.');
      const result = await dialog.showSaveDialog(window, {
        title: 'Save video as',
        defaultPath: path.join(app.getPath('videos'), name),
        filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      return result.canceled ? undefined : result.filePath;
    },
  });
  if (quitting) return;
  const editorSession = session.defaultSession;
  editorSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    if (isEditorURL(details.url))
      headers['Content-Security-Policy'] = [
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'self'",
      ];
    callback({ responseHeaders: headers });
  });
  editorSession.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({
      title: 'Save file',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename()),
    });
    item.once('done', (_event, state) => {
      if (state === 'interrupted')
        dialog.showErrorBox('Download failed', 'The file could not be saved. Please try again.');
    });
  });
  if (window && !window.isDestroyed()) await window.loadURL(backend.url);
}

function showStartupError(error: unknown) {
  console.error(error);
  if (!quitting)
    dialog.showErrorBox(
      'OpenCutStudio could not start',
      error instanceof Error ? error.message : String(error)
    );
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void (async () => {
      try {
        await startup;
        await backend?.close();
      } catch (error) {
        console.error('Editor shutdown failed:', error);
      } finally {
        shutdownComplete = true;
        app.quit();
      }
    })();
  });
  startup = start();
  void startup.catch(showStartupError);
}
