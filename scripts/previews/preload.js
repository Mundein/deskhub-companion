'use strict';
// Preview-only preload: stands in for src/preload.js with a fake main
// process, so the real window (index.html + its scripts) can be drawn
// headlessly for screenshots. The driver (run.js) sets what each call
// answers through window.__preview. Never shipped (not under src/).
const { contextBridge } = require('electron');

const state = {
  snap: null,
  spotify: null,
  saveApp: { ok: true, error: '' },
  hosts: { hosts: [], error: '' },
  connect: { ok: true, firstPollAt: Date.now() },
  // 1.3.1 flows
  clipboard: '',
  cal: { connected: false },
  calConnect: { ok: false, kind: 'unreachable', text: 'Could not reach calendar.example' },
  places: { ok: true, text: '', places: [] },
  pick: { ok: true, place: { name: 'Springfield', region: '' } },
  // 1.4.0: a made-up picture (drawn by run.js), for the photo faces and
  // the crop flow.
  photo: null,
};
let onUpdate = null;
const later = (v, ms = 30) => new Promise((r) => setTimeout(() => r(v), ms));

contextBridge.exposeInMainWorld('companion', {
  // The page asks once at load, before the driver has pushed anything:
  // wait for the first snapshot rather than answering null.
  getSnapshot: () => new Promise((resolve) => {
    const wait = () => (state.snap ? resolve(state.snap) : setTimeout(wait, 20));
    wait();
  }),
  onUpdate: (fn) => { onUpdate = fn; },
  updateSettings: () => later({ errors: [] }),
  connect: () => later({ errors: [] }),
  disconnect: () => later({ errors: [] }),
  openPhotos: () => later({ errors: [] }),
  spotifyConnect: () => later({ errors: [] }),
  checkUpdate: () => later({ errors: [] }),
  installUpdate: () => later({ errors: [] }),
  spotifyStatus: () => later(state.spotify),
  spotifySaveApp: () => later(state.saveApp),
  spotifyDisconnect: () => later({ ok: true, error: '' }),
  openSpotifyDashboard: () => later({ ok: true }),
  copyText: () => later({ ok: true }),
  discoverHosts: () => later(state.hosts, 60),
  mirrorConnectGuided: () => later(state.connect, 60),
  mirrorDisconnectGuided: () => later({ ok: true, verified: true }),
  pasteText: () => later(state.clipboard),
  calendarStatus: () => later(state.cal),
  calendarConnect: () => later(state.calConnect, 120),
  calendarRemove: () => later({ ok: true, text: '' }),
  searchPlaces: () => later(state.places, 120),
  pickPlace: () => later(state.pick),
  removePlace: () => later({ ok: true, text: '' }),
  // 1.4.0
  discoveryRecheck: () => later({ ok: true }),
  photoData: (name) => later(state.photo ? { name: name || 'sunset.jpg', dataUrl: state.photo } : null),
  photoPick: () => later(state.photo ? { ok: true, dataUrl: state.photo, name: 'Sunset at the lake.jpg' } : { ok: false, canceled: true }),
  photoSave: () => later({ ok: true, name: 'Sunset at the lake.jpg' }),
  shortcutPickApp: () => later({ ok: false }),
});

contextBridge.exposeInMainWorld('__preview', {
  set: (key, value) => { state[key] = value; },
  push: (snap) => { state.snap = snap; if (onUpdate) onUpdate(snap); },
});
