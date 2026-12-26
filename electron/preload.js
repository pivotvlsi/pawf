'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pawfAPI', {
    openFileDialog: () => ipcRenderer.invoke('dialog:open-file'),
    openNetlistDialog: () => ipcRenderer.invoke('dialog:open-netlist'),
    openFilePath: (filePath) => ipcRenderer.invoke('file:open-path', filePath),
    openSample: () => ipcRenderer.invoke('file:open-sample'),
    loadSignal: (req) => ipcRenderer.invoke('engine:load-signal', req),
});
