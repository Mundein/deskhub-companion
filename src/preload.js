'use strict';
// The bridge between the window and the main process. The window gets only
// these few named calls — no Node, no filesystem, no raw IPC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('companion', {
  getSnapshot: () => ipcRenderer.invoke('get-snapshot'),
  updateSettings: (update) => ipcRenderer.invoke('update-settings', update),
  openPhotos: () => ipcRenderer.invoke('host-open-photos'),
  spotifyConnect: () => ipcRenderer.invoke('spotify-connect'),
  // Guided connections (v1.3.0)
  spotifyStatus: () => ipcRenderer.invoke('spotify-status'),
  spotifySaveApp: (v) => ipcRenderer.invoke('spotify-save-app', v),
  spotifyDisconnect: () => ipcRenderer.invoke('spotify-disconnect'),
  openSpotifyDashboard: () => ipcRenderer.invoke('open-spotify-dashboard'),
  copyText: (t) => ipcRenderer.invoke('copy-text', t),
  pasteText: () => ipcRenderer.invoke('paste-text'),
  discoveryRecheck: () => ipcRenderer.invoke('discovery-recheck'),
  photoPick: () => ipcRenderer.invoke('photo-pick'),
  photoSave: (dataUrl, baseName) => ipcRenderer.invoke('photo-save', { dataUrl, baseName }),
  photoData: (name) => ipcRenderer.invoke('photo-data', name),
  shortcutPickApp: () => ipcRenderer.invoke('shortcut-pick-app'),
  calendarStatus: () => ipcRenderer.invoke('calendar-status'),
  calendarConnect: (address) => ipcRenderer.invoke('calendar-connect', { address }),
  calendarRemove: () => ipcRenderer.invoke('calendar-remove'),
  searchPlaces: (name) => ipcRenderer.invoke('places-search', name),
  pickPlace: (id) => ipcRenderer.invoke('places-pick', id),
  removePlace: () => ipcRenderer.invoke('places-remove'),
  discoverHosts: () => ipcRenderer.invoke('hosts-discover'),
  mirrorConnectGuided: (t) => ipcRenderer.invoke('mirror-connect-guided', t),
  mirrorDisconnectGuided: () => ipcRenderer.invoke('mirror-disconnect-guided'),
  checkUpdate: () => ipcRenderer.invoke('update-check'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  onUpdate: (fn) => ipcRenderer.on('update', (_e, snap) => fn(snap)),
});
