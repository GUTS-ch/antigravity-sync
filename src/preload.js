const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agySync', {
  getInitState: () => ipcRenderer.invoke('get-init-state'),
  saveAndStart: (cfg) => ipcRenderer.invoke('save-and-start', cfg),
  stopSyncNode: () => ipcRenderer.invoke('stop-sync-node'),
  refreshLocal: () => ipcRenderer.invoke('refresh-local'),
  previewDiff: (peerId) => ipcRenderer.invoke('preview-diff', peerId),
  syncPeer: (peerId) => ipcRenderer.invoke('sync-peer', peerId),
  syncAll: () => ipcRenderer.invoke('sync-all'),
  repairLocalPaths: () => ipcRenderer.invoke('repair-local-paths'),
  chooseDataDir: () => ipcRenderer.invoke('choose-data-dir'),
  toggleEmbeddedRelay: (opts) => ipcRenderer.invoke('toggle-embedded-relay', opts),

  onPeersUpdated: (cb) => ipcRenderer.on('peers-updated', (_e, data) => cb(data)),
  onStatusChanged: (cb) => ipcRenderer.on('status-changed', (_e, data) => cb(data)),
  onLocalChanged: (cb) => ipcRenderer.on('local-changed', (_e, data) => cb(data)),
  onSyncProgress: (cb) => ipcRenderer.on('sync-progress', (_e, data) => cb(data)),
  onSyncComplete: (cb) => ipcRenderer.on('sync-complete', (_e, data) => cb(data)),
  onLog: (cb) => ipcRenderer.on('log', (_e, data) => cb(data)),
});
