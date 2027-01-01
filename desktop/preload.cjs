const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rubiconDesktop', {
  chooseFolder: () => ipcRenderer.invoke('rubicon:choose-folder'),
});
