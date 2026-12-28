const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Only hand local folder paths and desktop capture picker to the desktop window for a local server.
if (process.isMainFrame && ['127.0.0.1', '[::1]'].includes(location.hostname)) {
  contextBridge.exposeInMainWorld('rubiconFolderDrop', true);
  contextBridge.exposeInMainWorld('rubiconDesktop', {
    listCaptureSources: () => ipcRenderer.invoke('rubicon:list-capture-sources'),
    selectCaptureSource: (id, audio = false) => ipcRenderer.invoke('rubicon:select-capture-source', { id, audio }),
  });

  window.addEventListener('drop', (event) => {
    if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
    const zone = event.target.closest?.('[data-library-folder-drop]');
    if (!zone) return;
    event.preventDefault();

    const paths = [];
    for (const item of event.dataTransfer.items) {
      if (item.kind !== 'file' || !item.webkitGetAsEntry()?.isDirectory) continue;
      const file = item.getAsFile();
      const path = file && webUtils.getPathForFile(file);
      if (path) paths.push(path);
    }
    zone.dispatchEvent(new CustomEvent('library-folder-drop', { detail: paths }));
  }, { capture: true });
}
