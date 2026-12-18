'use strict';
// ---------------------------------------------------------------------------
// Settings: a small JSON file in the OS user config directory.
//   Windows: %APPDATA%\DeskHub Companion\settings.json
//   macOS:   ~/Library/Application Support/DeskHub Companion/settings.json
// (The directory is passed in — Electron's app.getPath('userData') in the
// app, or a temp/explicit directory in the headless entry.)
//
// Loading is forgiving: a missing or corrupt file, or a bad individual
// value, falls back to the default for that value rather than failing.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const os = require('os');
const { validItems } = require('./shortcuts');
const { IDS: FACE_IDS, minutesOf } = require('../renderer/faces');

// The host section carries the DeskHub host features (weather, calendar,
// photos, shortcuts, Spotify). Every default is free of any person's
// data: no location, no calendar, no shortcuts, no credentials — the
// owner fills them in on their own machine.
function defaultHost() {
  return {
    enabled: true,
    // '' = this computer's own time zone (v1.4.0: no baked hometown; the
    // window offers friendly names, see core/timezones.js).
    timezone: '',
    // location: the short place name the board shows; region: the rest
    // of the picked place's name ("State, Country") for the window. Both
    // come from the guided place pick (1.3.1), with the coordinates.
    weather: { latitude: null, longitude: null, location: '', region: '' },
    // name: what the guided calendar test found the calendar to be
    // called, shown back in the window (1.3.1).
    calendar: {
      icsUrl: '', name: '', icsFile: 'calendar.ics', calendarFile: 'calendar.json',
      days: 5, maxCards: 6, icsRefreshMinutes: 15, staleHours: 24,
    },
    photos: { dir: 'photos', rotateSeconds: 60 },
    shortcuts: { items: [] },
    spotify: { clientId: '', clientSecret: '' },
  };
}

// Self-update settings (v1.4.0). Only one choice is the person's:
// whether the app checks by itself. WHERE updates come from is baked
// into the build (electron-builder's publish config -> app-update.yml,
// the GitHub releases of the DeskHub Companion repo) and is not a
// setting at all: the owner's ship gate (2026-12-17) says the
// update source is not changeable anywhere in the shipped app, and is
// never shown. Settings files from 1.2.1-1.3.1 carry an updates.feedUrl
// (the old "owner override"); load() drops it, so an old override can
// never win over the baked source.
function defaultUpdates() {
  return { autoCheck: true };
}

// Faces (v1.4.0, wish list 1A.4-1A.6): which face the home screen shows,
// the faces she keeps in "Your faces", the plan (from a time, show a
// face) and whether the plan is on, and the Today face's photo. The face
// ids and the plan rule live in renderer/faces.js (shared with the
// window).
function defaultFaces() {
  return {
    current: 'companion',
    mine: ['companion', 'today'],
    followPlan: false,
    plan: [],
    todayPhoto: '',
    clockCompanion: true,
  };
}

const DEFAULTS = Object.freeze({
  // Empty = unset. (v1 shipped a specific network address here as the
  // default; the app must not carry anyone's network in its defaults.)
  mirrorHost: '',
  // The mirrored host's name as found ("ROG"), for display (v1.4.0).
  mirrorLabel: '',
  mirrorPort: 8780,
  feedPort: 8780,
  sleepRule: true,
  override: 'auto', // auto | idle | music | busy
  companion: 'flux', // which companion the board shows; see below
  host: defaultHost(),
  updates: defaultUpdates(),
  faces: defaultFaces(),
});

const OVERRIDE_CHOICES = ['auto', 'idle', 'music', 'busy'];

// The companions the board knows how to be. The selection is made
// HERE, in the app, and travels in the companion feed (the tab's
// "companion" field — the contract is written down in NOTES.md);
// the board follows it and keeps the last one when the app is away.
// 'flux' is the default and the one this app has full artwork for.
const COMPANION_CHOICES = ['flux', 'dip', 'moon'];

function validPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

// Accept a bare host or IP. Tolerate a pasted "http://host:port/" by
// stripping the scheme and path; reject anything with spaces.
function cleanHost(v) {
  if (typeof v !== 'string') return null;
  let h = v.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
  // A pasted "host:port" (but not a bare IPv6 address) -> just the host.
  if (/^[^:\[\]]+:\d+$/.test(h)) h = h.split(':')[0];
  if (!h || /\s/.test(h)) return null;
  return h;
}

// Validate + merge a host-section update over the current host
// settings. Same rule as the top level: a bad value is rejected with an
// error and the old value kept. Returns the new host object (always a
// fresh deep copy, so DEFAULTS is never aliased).
function applyHostUpdate(current, update, errors) {
  const cur = { ...defaultHost(), ...(current || {}) };
  const host = {
    enabled: cur.enabled !== false,
    timezone: cur.timezone,
    weather: { ...defaultHost().weather, ...(cur.weather || {}) },
    calendar: { ...defaultHost().calendar, ...(cur.calendar || {}) },
    photos: { ...defaultHost().photos, ...(cur.photos || {}) },
    shortcuts: { items: validItems((cur.shortcuts || {}).items) },
    spotify: { ...defaultHost().spotify, ...(cur.spotify || {}) },
  };
  if (!update || typeof update !== 'object') return host;
  const str = (v) => (typeof v === 'string' ? v.trim() : null);
  const num = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
  };
  const bareName = (v) => {
    const s = str(v);
    return s && !/[\\/]/.test(s) && s !== '.' && s !== '..' ? s : null;
  };

  if ('enabled' in update) host.enabled = Boolean(update.enabled);
  if ('timezone' in update) {
    const s = str(update.timezone);
    let ok = s === ''; // '' = back to this computer's own zone
    if (s) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: s });
        ok = true;
      } catch { ok = false; }
    }
    if (ok) host.timezone = s;
    else errors.push('Timezone is not a recognised zone name.');
  }
  if (update.weather && typeof update.weather === 'object') {
    const w = update.weather;
    if ('latitude' in w) {
      if (w.latitude === null || w.latitude === '') host.weather.latitude = null;
      else {
        const n = num(w.latitude, -90, 90);
        if (n !== null) host.weather.latitude = n;
        else errors.push('Weather latitude must be between -90 and 90.');
      }
    }
    if ('longitude' in w) {
      if (w.longitude === null || w.longitude === '') host.weather.longitude = null;
      else {
        const n = num(w.longitude, -180, 180);
        if (n !== null) host.weather.longitude = n;
        else errors.push('Weather longitude must be between -180 and 180.');
      }
    }
    if ('location' in w) {
      const s = str(w.location);
      if (s !== null) host.weather.location = s.slice(0, 60);
    }
    if ('region' in w) {
      const s = str(w.region);
      if (s !== null) host.weather.region = s.slice(0, 100);
    }
  }
  if (update.calendar && typeof update.calendar === 'object') {
    const c = update.calendar;
    if ('icsUrl' in c) {
      const s = str(c.icsUrl);
      if (s !== null) host.calendar.icsUrl = s;
    }
    if ('name' in c) {
      const s = str(c.name);
      if (s !== null) host.calendar.name = s.slice(0, 80);
    }
    for (const key of ['icsFile', 'calendarFile']) {
      if (key in c) {
        const s = bareName(c[key]);
        if (s) host.calendar[key] = s;
        else errors.push('Calendar files are plain file names in the data folder.');
      }
    }
    if ('days' in c) {
      const n = num(c.days, 1, 14);
      if (n !== null) host.calendar.days = Math.trunc(n);
      else errors.push('Calendar days must be 1-14.');
    }
    if ('maxCards' in c) {
      const n = num(c.maxCards, 1, 12);
      if (n !== null) host.calendar.maxCards = Math.trunc(n);
      else errors.push('Calendar max cards must be 1-12.');
    }
    if ('icsRefreshMinutes' in c) {
      const n = num(c.icsRefreshMinutes, 1, 1440);
      if (n !== null) host.calendar.icsRefreshMinutes = n;
      else errors.push('Calendar refresh must be 1-1440 minutes.');
    }
    if ('staleHours' in c) {
      const n = num(c.staleHours, 0, 168);
      if (n !== null) host.calendar.staleHours = n;
      else errors.push('Calendar stale hours must be 0-168.');
    }
  }
  if (update.photos && typeof update.photos === 'object') {
    const p = update.photos;
    if ('dir' in p) {
      const s = bareName(p.dir);
      if (s) host.photos.dir = s;
      else errors.push('Photos folder is a plain folder name in the data folder.');
    }
    if ('rotateSeconds' in p) {
      const n = num(p.rotateSeconds, 5, 3600);
      if (n !== null) host.photos.rotateSeconds = Math.trunc(n);
      else errors.push('Photo rotation must be 5-3600 seconds.');
    }
  }
  if (update.shortcuts && typeof update.shortcuts === 'object'
      && 'items' in update.shortcuts) {
    host.shortcuts.items = validItems(update.shortcuts.items);
  }
  if (update.spotify && typeof update.spotify === 'object') {
    const s = update.spotify;
    if ('clientId' in s) {
      const v = str(s.clientId);
      if (v !== null) host.spotify.clientId = v;
    }
    if ('clientSecret' in s) {
      const v = str(s.clientSecret);
      if (v !== null) host.spotify.clientSecret = v;
    }
  }
  return host;
}

// A feed URL is either empty (no override — load() substitutes the
// baked default) or a bare http/https URL with no spaces. Trailing
// slashes are dropped so the updater can join file names onto it
// predictably.
// Validate + merge an updates-section update. The update source is not
// a setting (see defaultUpdates): an attempt to set one is refused with
// an error and nothing is stored.
function applyUpdatesUpdate(current, update, errors) {
  const out = { autoCheck: !current || current.autoCheck !== false };
  if (!update || typeof update !== 'object') return out;
  if ('feedUrl' in update) errors.push('The update source is fixed and cannot be changed.');
  if ('autoCheck' in update) out.autoCheck = Boolean(update.autoCheck);
  return out;
}

// Validate + merge a faces-section update (see defaultFaces).
function applyFacesUpdate(current, update, errors) {
  const cur = { ...defaultFaces(), ...(current || {}) };
  const ids = FACE_IDS;
  const out = {
    current: ids.includes(cur.current) ? cur.current : 'companion',
    mine: (Array.isArray(cur.mine) ? cur.mine : []).filter((id, i, a) => ids.includes(id) && a.indexOf(id) === i),
    followPlan: Boolean(cur.followPlan),
    plan: cleanPlan(cur.plan),
    todayPhoto: typeof cur.todayPhoto === 'string' ? cur.todayPhoto : '',
    clockCompanion: cur.clockCompanion !== false,
  };
  if (!update || typeof update !== 'object') return out;
  if ('current' in update) {
    if (ids.includes(update.current)) {
      out.current = update.current;
      // Picking a face puts it among her faces.
      if (!out.mine.includes(update.current)) out.mine.push(update.current);
    } else errors.push('Unknown face.');
  }
  if ('mine' in update) {
    if (Array.isArray(update.mine) && update.mine.every((id) => ids.includes(id))) {
      out.mine = update.mine.filter((id, i, a) => a.indexOf(id) === i);
    } else errors.push('Unknown face in your faces.');
  }
  if ('followPlan' in update) out.followPlan = Boolean(update.followPlan);
  if ('plan' in update) {
    const rows = Array.isArray(update.plan) ? update.plan : null;
    const clean = cleanPlan(rows);
    if (rows && rows.length > 12) errors.push('A plan has at most 12 times.');
    else if (rows && clean.length === rows.length) out.plan = clean;
    else errors.push('A plan row needs a time and a face.');
  }
  if ('todayPhoto' in update) {
    const n = typeof update.todayPhoto === 'string' ? update.todayPhoto.trim() : null;
    if (n !== null && !/[\\/]/.test(n) && n !== '.' && n !== '..') out.todayPhoto = n;
    else errors.push('That photo name is not usable.');
  }
  if ('clockCompanion' in update) out.clockCompanion = Boolean(update.clockCompanion);
  return out;
}

// Plan rows that make sense, at most 12, sorted by time.
function cleanPlan(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && FACE_IDS.includes(r.face) && minutesOf(r.at) !== null)
    .map((r) => {
      const m = minutesOf(r.at);
      return { at: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, face: r.face };
    })
    .sort((a, b) => minutesOf(a.at) - minutesOf(b.at))
    .slice(0, 12);
}

// Merge a partial update into current settings, validating each field.
// Returns { settings, errors } — invalid fields keep their old value.
function applyUpdate(current, update) {
  const next = { ...current };
  const errors = [];
  // Mirror host. An explicitly empty value (the user cleared the box,
  // or sent null) is a real choice: it turns mirroring OFF and the
  // window goes back to showing this machine's own companion. Anything
  // else must still be a usable host — a value with spaces, say, is
  // rejected and the old host kept, as before.
  if ('mirrorHost' in update) {
    const raw = update.mirrorHost;
    const cleared = raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (cleared) next.mirrorHost = '';
    else {
      const h = cleanHost(raw);
      if (h) next.mirrorHost = h; else errors.push('Mirror host is invalid.');
    }
  }
  if ('mirrorLabel' in update) {
    next.mirrorLabel = typeof update.mirrorLabel === 'string'
      ? update.mirrorLabel.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : '';
  }
  for (const key of ['mirrorPort', 'feedPort']) {
    if (key in update) {
      const p = validPort(update[key]);
      if (p) next[key] = p; else errors.push(`${key === 'feedPort' ? 'Feed' : 'Mirror'} port must be 1-65535.`);
    }
  }
  if ('sleepRule' in update) next.sleepRule = Boolean(update.sleepRule);
  if ('override' in update) {
    if (OVERRIDE_CHOICES.includes(update.override)) next.override = update.override;
    else errors.push('Unknown override choice.');
  }
  if ('companion' in update) {
    if (COMPANION_CHOICES.includes(update.companion)) next.companion = update.companion;
    else errors.push('Unknown companion.');
  }
  // The host section is always rebuilt (validated deep copy), whether
  // or not this update touches it.
  next.host = applyHostUpdate(current.host, update.host, errors);
  next.updates = applyUpdatesUpdate(current.updates, update.updates, errors);
  next.faces = applyFacesUpdate(current.faces, update.faces, errors);
  return { settings: next, errors };
}

function load(dir) {
  const file = path.join(dir, 'settings.json');
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    raw = {}; // first run, or unreadable: defaults
  }
  // A stored updates.feedUrl (1.2.1-1.3.1's owner override) is dropped
  // here, before validation, so it neither applies nor errors: the update
  // source is baked into the build (see defaultUpdates).
  if (raw.updates && typeof raw.updates === 'object') {
    const { feedUrl, ...keep } = raw.updates; // eslint-disable-line no-unused-vars
    raw = { ...raw, updates: keep };
  }
  const merged = applyUpdate({ ...DEFAULTS }, raw).settings;
  return merged;
}

// Write to a temp file then rename, so a crash mid-write can't leave a
// half-written settings.json behind.
function save(dir, settings) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

// Launch-time load (v1.2.3). Reads settings and writes the file ONLY
// when there is none yet (first run, so the file is discoverable).
// Before 1.2.3 every launch re-saved what it had just loaded. That
// meant any copy that started, including one that should have bowed
// out to a copy already running, wrote its own idea of the settings
// back to disk. An older build that has no "companion" field dropped
// the user's pick that way, and the next launch read flux. A launch
// must never write a value the user did not choose in that session.
// Returns { settings, wrote }.
function loadForLaunch(dir) {
  const file = path.join(dir, 'settings.json');
  const existed = fs.existsSync(file);
  const settings = load(dir);
  if (!existed) save(dir, settings);
  return { settings, wrote: !existed };
}

// Does the feed port collide with the mirror target? Only when the mirror
// points at THIS machine (loopback, its hostname, or one of its interface
// addresses) on the same port: then the app would be mirroring its own feed,
// or fighting a local DeskHub host for the port. Returns a warning string
// or null.
function mirrorCollision(settings) {
  if (!settings.mirrorHost) return null; // mirroring off: nothing to collide with
  if (settings.feedPort !== settings.mirrorPort) return null;
  const host = settings.mirrorHost.toLowerCase().replace(/^\[|\]$/g, '');
  const local = new Set(['localhost', '0.0.0.0', '::', '::1', os.hostname().toLowerCase()]);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) local.add(a.address.toLowerCase());
  }
  if (local.has(host) || host.startsWith('127.')) {
    return `Feed port ${settings.feedPort} is the same as the mirror target `
      + `${settings.mirrorHost}:${settings.mirrorPort}, which is this machine. `
      + 'Pick a different feed port.';
  }
  return null;
}

module.exports = {
  DEFAULTS, OVERRIDE_CHOICES, COMPANION_CHOICES,
  applyUpdate, applyHostUpdate, defaultHost,
  defaultUpdates, applyUpdatesUpdate, defaultFaces, applyFacesUpdate,
  cleanHost, mirrorCollision, load, loadForLaunch, save,
};
