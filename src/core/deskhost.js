'use strict';
// ---------------------------------------------------------------------------
// DeskHost: the HTTP server that makes this app a real DeskHub host —
// the thing a DeskHub display board talks to for its tabs. It serves the
// pluginhost protocol surface (see reference/pluginhost/) plus the fixed
// endpoints the board's firmware polls, on the configured feed port:
//
//   GET  /state                 {tabs: [weather, calendar, photos,
//                                shortcuts, music, companion], ts, alerts}
//   GET  /health                {ok, service, port, host}
//   GET  /idle/photo.jpg        the current photo (the frame surface)
//   GET  /plugin/photos/...     photo routes (current, file/<name>)
//   GET  /plugin/spotify/...    OAuth connect/callback + album art
//   GET  /music/now|art.jpg|devices|library
//   GET  /plugins, /themes      catalog answers in the production shapes
//   GET  /firmware/info|catalog "nothing staged" — this app never serves
//                               firmware; the board's checks must hear a
//                               clean no, not a hang or a 500
//   POST /action                {plugin, action, args} dispatch
//   POST /plugin/shortcuts/board  the board's tap surface for shortcuts
//   POST /p18/probe             liveness probe the board posts
//   GET  /                      a small status page with the board
//                               setup line
//
// Feature logic lives in the sibling modules (ports of the pluginhost
// plugins); this file is routing + composition only. The companion tab
// still comes from feed.js's Feed, so the v1 companion behaviour is
// unchanged — the desk host simply serves it alongside the other tabs.
//
// Local network only: no accounts of ours, no telemetry, nothing leaves
// the machine except the owner's own configured feeds (Open-Meteo, her
// ICS address, her Spotify).
// ---------------------------------------------------------------------------

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { FetchCache } = require('./fetchcache');
const { effectiveZone } = require('./timezones');
const { createWeather } = require('./weather');
const { createCalendar } = require('./calendar');
const { createPhotos } = require('./photos');
const { createShortcuts } = require('./shortcuts');
const { createSpotify } = require('./spotify');
const { CONTROL_VERSION, isControlRequest } = require('./instance');

// How long after the board's last fetch it still counts as connected.
const BOARD_FRESH_MS = 60 * 1000;

// The /plugins answer: the five features with the pluginhost manifests'
// names, versions and descriptions.
const PLUGIN_CATALOG = [
  { id: 'weather', name: 'Weather + Air Quality', version: '1.0.0', blurb: 'Current conditions, the next six hours, and US AQI with the dominant pollutant, from Open-Meteo (no API key).' },
  { id: 'calendar', name: 'Calendar', version: '1.1.0', blurb: 'Today + the next few days, grouped by day. Reads a published iCal (.ics) address or file, or a local calendar.json.' },
  { id: 'photos', name: 'Photos', version: '1.0.0', blurb: 'Your own pictures as a photo frame: drop JPG or PNG files into the photos folder and they rotate on the desk display.' },
  { id: 'shortcuts', name: 'Shortcuts', version: '1.0.0', blurb: 'Buttons that open your apps and web pages on this computer. The list is yours, typed into setup on this machine - nothing remote can add one.' },
  { id: 'spotify', name: 'Spotify', version: '1.0.0', blurb: 'Music from your own Spotify account: now playing on the desk display, with play/pause/skip from the board. You sign in with your own Spotify app credentials.' },
];

// The first non-internal IPv4 address of this machine — the address the
// board needs, on the same home network.
function lanAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return '127.0.0.1';
}

// What the owner types on the board. The board's host field takes a
// bare IP when the port is the default 8780, or IP:PORT otherwise.
function boardSetupLine(port) {
  const ip = lanAddress();
  const target = port === 8780 ? ip : `${ip}:${port}`;
  return `On the display: Settings > Host > ${target}`;
}

class DeskHost {
  // opts: { getSettings, dataDir, getCompanionTab, runShortcut, log }
  //   getSettings() -> the full settings object (host section inside)
  //   dataDir       -> this app's data directory (photos/, music/,
  //                    calendar files live here)
  //   getCompanionTab() -> feed.js's current companion tab
  //   runShortcut   -> injectable opener for tests (default: real spawn)
  constructor(opts) {
    this.getSettings = opts.getSettings;
    this.dataDir = opts.dataDir;
    this.getCompanionTab = opts.getCompanionTab;
    this.runShortcut = opts.runShortcut;
    this.log = opts.log || (() => {});
    // v1.2.3 single-instance support (see core/instance.js): the app
    // version /health reports, and the handler for a loopback control
    // request from a second copy ('focus' or 'handover'). Both optional:
    // the headless entry has no window to focus.
    this.appVersion = opts.appVersion || null;
    this.onAppControl = opts.onAppControl || null;
    // Agent presence (v1.4.0): optional AgentPresence store. With one,
    // POST /agent/presence is accepted and /state carries "agents".
    this.agents = opts.agents || null;
    this.server = null;
    this.port = null;
    this.lastError = null;
    this.features = null;
    this.fingerprint = null;
    this.fetchCache = new FetchCache();
    // Board sightings: the last time a non-loopback client fetched a
    // board-polled route. In a standalone home the only such client is
    // the board, so this is the pairing signal the window shows
    // ("Connected" vs "Waiting for your DeskHub…"). Loopback is ignored
    // — the owner poking the status page from this machine must not
    // fake a board.
    this.lastBoardAt = null;
    this.lastBoardAddr = null;
    fs.mkdirSync(path.join(this.dataDir, 'photos'), { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'music'), { recursive: true });
  }

  // Feature instances hold caches (weather responses, parsed calendars,
  // the Spotify relay state), so they are built once per settings shape
  // and rebuilt when the host settings change.
  _features() {
    const settings = this.getSettings();
    const host = settings.host;
    const fp = JSON.stringify(host) + '|' + this.dataDir + '|' + settings.feedPort;
    if (this.features && fp === this.fingerprint) return this.features;
    this.fingerprint = fp;
    // The zone the features use: the one picked in Settings, else this
    // computer's own (v1.4.0: no baked hometown).
    const zone = effectiveZone(host);
    const nowMs = () => Date.now();
    const nowSec = () => Date.now() / 1000;
    this.features = {
      weather: createWeather({
        config: host.weather,
        tz: zone,
        nowMs,
        fetchJson: (url, ttl) => this.fetchCache.fetchJson(url, ttl),
      }),
      calendar: createCalendar({
        config: host.calendar,
        tz: zone,
        dataDir: this.dataDir,
        nowMs,
        log: this.log,
      }),
      photos: createPhotos({
        dir: path.resolve(this.dataDir, host.photos.dir || 'photos'),
        rotateSeconds: host.photos.rotateSeconds,
        nowSec,
      }),
      shortcuts: createShortcuts({
        items: host.shortcuts.items,
        run: this.runShortcut,
        platform: process.platform,
      }),
      spotify: createSpotify({
        config: {
          clientId: host.spotify.clientId,
          clientSecret: host.spotify.clientSecret,
          redirectUri: `http://127.0.0.1:${settings.feedPort}/plugin/spotify/callback`,
        },
        musicDir: path.join(this.dataDir, 'music'),
        nowSec,
        log: this.log,
      }),
    };
    return this.features;
  }

  // The live Spotify feature (for the guided connect flow in the window).
  spotify() {
    return this._features().spotify;
  }

  // What the window's Today face needs (v1.4.0, wish list 1A.4), read
  // from the same feature instances that feed the board, so the two never
  // disagree: the weather card, the next calendar event, and the photo
  // names. Each part is null when its feature has nothing (not set up,
  // or the fetch failed): the face then leaves that part out.
  async glance() {
    const f = this._features();
    const host = this.getSettings().host;
    let weather = null;
    let next = null;
    try {
      const w = await f.weather.state();
      const c = w && w.cards && w.cards[0];
      if (c && c.value && c.value !== '—') {
        weather = { place: host.weather.location || '', temp: c.value, sky: c.sub || '' };
      }
    } catch { weather = null; }
    try {
      const cal = await f.calendar.state();
      const cards = (cal && cal.cards) || [];
      // Event cards carry a time range or ALL DAY as their label; the
      // day header before one says which day it is on.
      let day = '';
      for (const c of cards) {
        const isEvent = c.label === 'ALL DAY' || / - /.test(c.label || '');
        if (!isEvent) { day = c.label || ''; continue; }
        next = { title: c.value, when: c.label === 'ALL DAY' ? 'All day' : c.label.split(' - ')[0], day };
        break;
      }
    } catch { next = null; }
    return { weather, next, photos: f.photos.names() };
  }

  photosDir() {
    const host = this.getSettings().host;
    return path.resolve(this.dataDir, host.photos.dir || 'photos');
  }

  // Pairing status for the window. "connected" means a board-like
  // client fetched within BOARD_FRESH_MS; the board polls every few
  // seconds, so a full minute of silence means it is gone (asleep,
  // off, or not pointed here yet) rather than merely between polls.
  boardStatus(now = Date.now()) {
    if (!this.lastBoardAt) return { seen: false, connected: false, lastSeenAt: null };
    return {
      seen: true,
      connected: now - this.lastBoardAt <= BOARD_FRESH_MS,
      lastSeenAt: this.lastBoardAt,
      // Where the last board poll came from (shown on the pairing
      // flow's end screen). IPv4-mapped form trimmed for display.
      address: this.lastBoardAddr ? String(this.lastBoardAddr).replace(/^::ffff:/, '') : null,
    };
  }

  // Record a request for the pairing signal. Only board-polled routes
  // count, and only from other machines: the status page at / is what
  // the owner opens in a browser, and loopback is this machine itself.
  _noteRequest(req, p) {
    if (p === '/' || p === '/favicon.ico') return;
    const addr = (req.socket && req.socket.remoteAddress) || '';
    if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') return;
    this.lastBoardAt = Date.now();
    this.lastBoardAddr = addr;
  }

  boardSetup() {
    return boardSetupLine(this.getSettings().feedPort);
  }

  // One-line-per-feature status for the window and the status page.
  featureStatus() {
    const f = this._features();
    const host = this.getSettings().host;
    const locName = host.weather.location ? ` (${host.weather.location})` : '';
    return {
      weather: host.weather.latitude !== null && host.weather.latitude !== undefined
        ? `location set${locName}`
        : 'no location set',
      calendar: host.calendar.icsUrl ? 'reading the calendar web address'
        : 'reading calendar files in the data folder',
      photos: `${f.photos.count()} picture(s) in the photos folder`,
      shortcuts: `${f.shortcuts.count()} shortcut(s)`,
      spotify: f.spotify.connected() ? 'connected' : 'not connected',
      spotifyLinks: f.spotify.setupLinks(),
    };
  }

  async statePayload() {
    const settings = this.getSettings();
    const tabs = [];
    if (settings.host.enabled) {
      const f = this._features();
      const [weather, calendar, music] = await Promise.all([
        f.weather.state(), f.calendar.state(), f.spotify.state(),
      ]);
      tabs.push(weather, calendar, f.photos.state(), f.shortcuts.boardTab(), music);
    }
    tabs.push(this.getCompanionTab());
    const payload = { tabs, ts: Math.floor(Date.now() / 1000), alerts: [] };
    // Live agent presence (contract: NOTES.md). Always an array when the
    // store exists, so the board can rely on the key.
    if (this.agents) payload.agents = this.agents.wire();
    return payload;
  }

  // --- Server lifecycle (same shape as feed.js's Feed) -------------------
  async listen(port, host = '0.0.0.0') {
    await this.close();
    this.lastError = null;
    const server = http.createServer((req, res) => {
      this._handle(req, res).catch((e) => {
        this.log(`deskhost: ${req.method} ${req.url} failed: ${e.message}`);
        if (!res.headersSent) this._json(res, 500, { ok: false, error: 'internal error' });
        else res.end();
      });
    });
    return new Promise((resolve) => {
      server.once('error', (err) => {
        this.lastError = err.code === 'EADDRINUSE'
          ? `port ${port} is already in use on this machine`
          : `${err.code || 'error'}: ${err.message}`;
        this.server = null;
        this.port = null;
        resolve({ ok: false, error: this.lastError });
      });
      server.listen(port, host, () => {
        this.server = server;
        this.port = port;
        resolve({ ok: true });
      });
    });
  }

  async dispose() {
    await this.close();
  }

  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const s = this.server;
      this.server = null;
      this.port = null;
      s.close(() => resolve());
      if (s.closeAllConnections) s.closeAllConnections();
    });
  }

  // --- Responses -----------------------------------------------------------
  _send(res, status, contentType, body, headers) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      ...(headers || {}),
    });
    res.end(buf);
  }

  _json(res, status, obj) {
    this._send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
  }

  _readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 1024 * 1024) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async _readJsonBody(req) {
    const text = await this._readBody(req);
    if (!text) return {};
    return JSON.parse(text);
  }

  // --- Routing ---------------------------------------------------------------
  async _handle(req, res) {
    const started = Date.now();
    const url = new URL(req.url || '/', 'http://deskhub.local');
    const p = url.pathname;
    this._noteRequest(req, p);
    const query = Object.fromEntries(url.searchParams);
    const done = (status) => {
      if (process.env.DESKHUB_HOST_LOG === '1') {
        console.log(`${req.method} ${p} ${status} ${Date.now() - started}ms`);
      }
      return status;
    };
    const f = this._features();
    const method = req.method;

    if (method === 'GET' && p === '/state') {
      this._json(res, 200, await this.statePayload());
      return done(200);
    }
    if (method === 'GET' && p === '/health') {
      // version + control (v1.2.3) let a second copy of the app see
      // who is running and whether it can be asked to step aside.
      const health = { ok: true, service: 'deskhub-companion', port: this.port, host: true };
      if (this.appVersion) health.version = this.appVersion;
      if (this.onAppControl) health.control = CONTROL_VERSION;
      this._json(res, 200, health);
      return done(200);
    }
    // Control request from a second copy of this app on the same
    // machine. Loopback + header only (isControlRequest); anything else
    // gets a plain 404, as if the route did not exist.
    if (method === 'POST' && p === '/app/control') {
      if (!this.onAppControl || !isControlRequest(req)) {
        this._json(res, 404, { error: 'not found' });
        return done(404);
      }
      let action = null;
      try { action = (await this._readJsonBody(req)).action; } catch { action = null; }
      if (action !== 'focus' && action !== 'handover') {
        this._json(res, 400, { error: 'unknown action' });
        return done(400);
      }
      // Answer first, then act: a handover quits this process, and the
      // asking copy needs the 200 before the socket goes away.
      this._json(res, 200, { ok: true, action });
      setImmediate(() => {
        try { this.onAppControl(action); } catch (e) { this.log(`deskhost: app control ${action} failed: ${e.message}`); }
      });
      return done(200);
    }
    // Agent presence posts (v1.4.0, contract in NOTES.md).
    if (method === 'POST' && p === '/agent/presence' && this.agents) {
      let body = null;
      try { body = await this._readJsonBody(req); } catch { body = null; }
      const r = this.agents.post(body);
      this._json(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.error });
      return done(r.ok ? 200 : 400);
    }
    if (method === 'GET' && p === '/') {
      this._send(res, 200, 'text/html; charset=utf-8', this._statusPage());
      return done(200);
    }

    // The photo frame surface. ?src=map / ?src=radar ask for generated
    // map/radar pictures this app does not make: a clean 404.
    if (method === 'GET' && p === '/idle/photo.jpg') {
      // Production semantics: ?src=map / ?src=radar with no frame
      // producer falls back to the photo rotation (200), never a
      // bare 404 — a board whose idle source is Map would otherwise
      // sit on a failed fetch instead of the owner's photos. This
      // app has no frame producer, so every src serves the photo.
      const pic = f.photos.current();
      if (!pic) {
        this._json(res, 404, { error: 'no photos' });
        return done(404);
      }
      this._send(res, 200, pic.contentType, pic.data, { 'X-Photo-Name': pic.name });
      return done(200);
    }
    if (method === 'GET' && p === '/plugin/photos/current') {
      const pic = f.photos.current();
      if (!pic) {
        this._json(res, 404, { error: 'not found' });
        return done(404);
      }
      this._send(res, 200, pic.contentType, pic.data);
      return done(200);
    }
    if (method === 'GET' && p.startsWith('/plugin/photos/file/')) {
      const pic = f.photos.file(decodeURIComponent(p.slice('/plugin/photos/file/'.length)));
      if (!pic) {
        this._json(res, 404, { error: 'not found' });
        return done(404);
      }
      this._send(res, 200, pic.contentType, pic.data);
      return done(200);
    }

    // Spotify: OAuth + art live under the plugin prefix.
    if (p.startsWith('/plugin/spotify/')) {
      const sub = p.slice('/plugin/spotify/'.length);
      const r = await f.spotify.httpRoute(method, sub, query);
      if (r === null) {
        this._json(res, 404, { error: 'not found' });
        return done(404);
      }
      if (r.headers) this._send(res, r.status, 'text/html; charset=utf-8', r.body || '', r.headers);
      else this._send(res, r.status, r.contentType || 'text/html; charset=utf-8', r.body ?? '');
      return done(r.status);
    }
    if (method === 'GET' && p === '/music/art.jpg') {
      const r = await f.spotify.httpRoute('GET', 'art.jpg', {});
      if (r === null) {
        this._json(res, 404, { error: 'no art' });
        return done(404);
      }
      this._send(res, r.status, r.contentType, r.body);
      return done(r.status);
    }
    if (method === 'GET' && p === '/music/now') {
      this._json(res, 200, await f.spotify.state());
      return done(200);
    }
    if (method === 'GET' && p === '/music/devices') {
      this._json(res, 200, await f.spotify.devices());
      return done(200);
    }
    if (method === 'GET' && p === '/music/library') {
      const offset = Number.parseInt(query.offset || '0', 10) || 0;
      const out = await f.spotify.library(
        query.source || 'playlists', offset, query.playlist || undefined);
      this._json(res, 200, out);
      return done(200);
    }

    if (method === 'GET' && p === '/plugins') {
      this._json(res, 200, {
        plugins: PLUGIN_CATALOG.map((e) => ({ ...e, enabled: true })),
      });
      return done(200);
    }
    if (method === 'GET' && p === '/themes') {
      this._json(res, 200, { themes: [], current: null, catalogs: {} });
      return done(200);
    }
    if (method === 'GET' && p === '/firmware/info') {
      this._json(res, 404, { error: 'no firmware staged' });
      return done(404);
    }
    if (method === 'GET' && p === '/firmware/catalog') {
      const out = { staged: null, versions: [] };
      if ('offset' in query || 'limit' in query) {
        out.total = 0;
        out.offset = Number.parseInt(query.offset || '0', 10) || 0;
      }
      this._json(res, 200, out);
      return done(200);
    }

    if (method === 'POST' && p === '/p18/probe') {
      this._json(res, 200, { ok: true });
      return done(200);
    }

    // The board's tap on a shortcut button: body {"action": "launch:<i>"}.
    if (method === 'POST' && p === '/plugin/shortcuts/board') {
      let body;
      try {
        body = await this._readJsonBody(req);
      } catch {
        this._json(res, 400, { ok: false, error: 'bad request body' });
        return done(400);
      }
      const m = /^launch:(\d+)$/.exec(String(body.action || ''));
      if (!m) {
        this._json(res, 400, { ok: false, error: `unknown board action: ${body.action}` });
        return done(400);
      }
      const result = f.shortcuts.action('launch', { index: Number(m[1]) });
      this._json(res, 200, result);
      return done(200);
    }

    // The pluginhost action route: {plugin, action, args}.
    if (method === 'POST' && p === '/action') {
      let body;
      try {
        body = await this._readJsonBody(req);
      } catch {
        this._json(res, 400, { ok: false, error: 'bad request body' });
        return done(400);
      }
      const [status, result] = await this._routeAction(body, f);
      this._json(res, status, result);
      return done(status);
    }

    this._json(res, 404, { error: 'not found' });
    return done(404);
  }

  // pluginhost's route_action semantics: unknown plugin 404, a plugin
  // that takes no actions 400, a raised action 500, otherwise the
  // action's own result dict at 200.
  async _routeAction(body, f) {
    const pluginId = body && body.plugin;
    const name = body && body.action;
    const args = (body && body.args) || {};
    const table = {
      photos: f.photos,
      shortcuts: f.shortcuts,
      spotify: f.spotify,
      weather: null, // these two take no actions
      calendar: null,
    };
    if (!(pluginId in table)) {
      return [404, { ok: false, error: `unknown or disabled plugin: ${pluginId}` }];
    }
    const feature = table[pluginId];
    if (!feature || typeof feature.action !== 'function') {
      return [400, { ok: false, error: `plugin ${pluginId} handles no actions` }];
    }
    try {
      const result = await feature.action(name, args);
      return [200, result && typeof result === 'object' ? result : { ok: true, value: result }];
    } catch (e) {
      this.log(`deskhost: plugin ${pluginId} action ${name} raised: ${e.message}`);
      return [500, { ok: false, error: `action failed: ${e.message}` }];
    }
  }

  _statusPage() {
    const st = this.featureStatus();
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const rows = [
      ['Weather', st.weather],
      ['Calendar', st.calendar],
      ['Photos', st.photos],
      ['Shortcuts', st.shortcuts],
      ['Spotify', st.spotify],
    ].map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
    const link = st.spotifyLinks[0];
    return '<!DOCTYPE html><html><head><meta charset="utf-8">'
      + '<title>DeskHub Companion host</title></head><body>'
      + '<h1>DeskHub Companion host</h1>'
      + `<p><strong>${esc(this.boardSetup())}</strong></p>`
      + `<table>${rows}</table>`
      + `<p>${esc(link.note)}<br><a href="${esc(link.url)}">${esc(link.label)}</a></p>`
      + '</body></html>';
  }
}

module.exports = { DeskHost, boardSetupLine, lanAddress, PLUGIN_CATALOG };
