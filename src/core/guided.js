'use strict';
// ---------------------------------------------------------------------------
// The work behind the guided flows (mirror v1.3.0; calendar and weather
// place v1.3.1), kept free of Electron
// so the test suite can run it against a real poller and a real
// settings file. main.js wires these to IPC.
//
// connectMirror: save the target, start polling, and wait for the FIRST
// poll's outcome. That outcome is the step's result line: connected (with
// the time of the first answer), or why not in plain words. A failed try
// is undone (host cleared again), so it never leaves the app
// half-mirroring a host that does not answer.
//
// disconnectMirror: clear the host (the 1.2.3 clear path, which also
// stops the poller), then read settings.json back from disk, so the
// "you are the host now" screen states a checked fact, one that holds
// after a relaunch.
// ---------------------------------------------------------------------------

const path = require('path');
const settingsStore = require('./settings');
const { explainFailure } = require('./mirror');

// deps: { updateSettings(update) -> {errors}, getSettings() -> settings,
//         mirror (a Mirror), waitMs }
async function connectMirror({ host, port, label }, deps) {
  const { updateSettings, getSettings, mirror } = deps;
  const waitMs = deps.waitMs || 12000;
  const h = String(host || '').trim();
  const p = Number(port) || 8780;
  // label: the host's name as the pick list showed it ("ROG"), kept so
  // later screens name it instead of an address (v1.4.0, design A5).
  const r = await updateSettings({ mirrorHost: h, mirrorPort: p, mirrorLabel: String(label || h) });
  const s = getSettings();
  if (r.errors.length || !s.mirrorHost) {
    return { ok: false, kind: 'invalid', text: r.errors[0] || 'That address cannot be used' };
  }
  mirror.connect(s.mirrorHost, s.mirrorPort);
  const until = Date.now() + waitMs;
  while (Date.now() < until && mirror.view.status === 'connecting') {
    await new Promise((res) => setTimeout(res, 100));
  }
  const v = mirror.view;
  if (v.status === 'connected') {
    return { ok: true, host: v.host, port: v.port, firstPollAt: v.lastOkAt };
  }
  const why = v.status === 'connecting'
    ? { kind: 'unreachable', text: `${h} did not answer in time` }
    : explainFailure(v.error, v.reachable, h, p);
  await updateSettings({ mirrorHost: '', mirrorLabel: '' });
  if (mirror.connected) mirror.disconnect();
  return { ok: false, kind: why.kind, text: why.text };
}

// deps: { updateSettings, mirror, settingsDir }
async function disconnectMirror(deps) {
  const { updateSettings, mirror, settingsDir } = deps;
  await updateSettings({ mirrorHost: '', mirrorLabel: '' });
  if (mirror.connected) mirror.disconnect();
  const onDisk = settingsStore.load(settingsDir);
  const verified = onDisk.mirrorHost === '' && !mirror.connected;
  return {
    ok: verified,
    verified,
    file: path.join(settingsDir, 'settings.json'),
    text: verified ? '' : 'The setting did not save. Try again',
  };
}

// ======================= Calendar (v1.3.1) =======================
// Test first, save only on a pass. This is the ONLY way a calendar
// address gets saved from the window: fromWindow() below strips the
// field from the window's general settings saves, so there is no
// untested path (and deliberately no "save anyway").
//
// deps: { updateSettings, getSettings, test(address) -> calcheck result }
async function connectCalendar({ address }, deps) {
  const r = await deps.test(address);
  if (!r.ok) return { ...r, saved: false };
  await deps.updateSettings({ host: { calendar: { icsUrl: r.url, name: r.name } } });
  const saved = deps.getSettings().host.calendar.icsUrl === r.url;
  return saved ? { ...r, saved: true } : { ok: false, kind: 'not-saved', text: 'The calendar passed the test but did not save. Try again', saved: false };
}

// The saved calendar, re-tested live for the summary screen.
async function calendarStatus(deps) {
  const cal = deps.getSettings().host.calendar;
  if (!cal.icsUrl) return { connected: false };
  const live = await deps.test(cal.icsUrl);
  return { connected: true, name: cal.name || live.name || new URL(cal.icsUrl).hostname, live };
}

async function removeCalendar(deps) {
  await deps.updateSettings({ host: { calendar: { icsUrl: '', name: '' } } });
  const removed = !deps.getSettings().host.calendar.icsUrl;
  return { ok: removed, text: removed ? '' : 'The calendar could not be removed. Try again' };
}

// ======================= Weather place (v1.3.1) =======================
// The last search's results, with their coordinates, stay here. The
// window gets names to show and sends back only the picked id, so
// coordinates always come from the lookup, never from the window.
class PlacePicker {
  constructor({ search }) {
    this.search = search; // name -> places.searchPlaces() result
    this.last = new Map();
  }

  async find(name) {
    const r = await this.search(name);
    this.last = new Map((r.places || []).map((p) => [p.id, p]));
    return {
      ok: r.ok,
      text: r.text,
      places: (r.places || []).map((p) => ({ id: p.id, name: p.name, region: p.region, area: p.area })),
    };
  }

  // deps: { updateSettings, getSettings }
  async pick(id, deps) {
    const p = this.last.get(String(id));
    if (!p) return { ok: false, text: 'That place is no longer in the list. Search again' };
    await deps.updateSettings({
      host: { weather: { latitude: p.latitude, longitude: p.longitude, location: p.name, region: p.region } },
    });
    const w = deps.getSettings().host.weather;
    const saved = w.latitude === p.latitude && w.longitude === p.longitude;
    return saved
      ? { ok: true, place: { name: p.name, region: p.region } }
      : { ok: false, text: 'The place did not save. Try again' };
  }
}

async function removeWeatherPlace(deps) {
  await deps.updateSettings({ host: { weather: { latitude: null, longitude: null, location: '', region: '' } } });
  const w = deps.getSettings().host.weather;
  return { ok: w.latitude === null, text: w.latitude === null ? '' : 'The place could not be removed. Try again' };
}

// The window's general "save settings" path may not set what the guided
// flows own: the calendar address (it must pass its test) and the
// weather coordinates and names (they must come from a pick). Returns a
// copy of the update without those fields.
function fromWindow(update) {
  if (!update || typeof update !== 'object' || !update.host || typeof update.host !== 'object') return update;
  const host = { ...update.host };
  if (host.calendar && typeof host.calendar === 'object') {
    const { icsUrl, name, ...rest } = host.calendar; // eslint-disable-line no-unused-vars
    host.calendar = rest;
  }
  if (host.weather && typeof host.weather === 'object') {
    const { latitude, longitude, location, region, ...rest } = host.weather; // eslint-disable-line no-unused-vars
    host.weather = rest;
  }
  return { ...update, host };
}

module.exports = {
  connectMirror, disconnectMirror,
  connectCalendar, calendarStatus, removeCalendar,
  PlacePicker, removeWeatherPlace, fromWindow,
};
