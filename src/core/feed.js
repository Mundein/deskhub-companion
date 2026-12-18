'use strict';
// ---------------------------------------------------------------------------
// Local signal feed: decide THIS machine's companion state and serve it in
// the exact wire shape the DeskHub host serves, so a board (or a host) could
// poll this app instead of deskhub_host.py and see no difference.
//
// Nothing in this file touches Electron. The desktop app (src/main.js) and
// the headless dev entry (src/headless.js) both drive it, which is what lets
// the feed be smoke-tested with curl on a box with no display.
// ---------------------------------------------------------------------------

const http = require('http');

// The only state words the firmware's companion renderer understands.
const WIRE_STATES = ['printing', 'building', 'music', 'sleep', 'idle'];

// The manual override choices the user sees, and the wire state each one
// becomes. "Busy" deliberately maps to "building": the firmware has no
// "busy" state, and "building" is its generic working/occupied state (the
// host uses it for running soak builds). "auto" means "no override".
const OVERRIDES = {
  auto: null,
  idle: 'idle',
  music: 'music',
  busy: 'building', // Busy -> building (documented in NOTES.md too)
};

// Sleep rule: a CLOCK rule, not a sensor. Same window as the host
// (23:00 up to, but not including, 06:00), but on this machine's local clock.
function inSleepWindow(date) {
  const h = date.getHours();
  return h >= 23 || h < 6;
}

// Decide (state, detail) from the local signals. Priority, highest first:
//   1. manual override (Idle / Music / Busy)
//   2. sleep rule, if the toggle is on and the clock is in the window
//   3. default "idle", detail = the foreground app name
// `foregroundApp` is a string, or null/'' when the platform can't tell us;
// in that case the detail is left empty rather than guessed.
function decideState({ override, sleepRule, foregroundApp, now }) {
  const app = foregroundApp || '';
  const forced = Object.prototype.hasOwnProperty.call(OVERRIDES, override)
    ? OVERRIDES[override]
    : null;

  if (forced === 'music') return { state: 'music', detail: app };
  if (forced === 'building') return { state: 'building', detail: 'busy (manual)' };
  if (forced === 'idle') return { state: 'idle', detail: app };

  if (sleepRule && inSleepWindow(now)) {
    return { state: 'sleep', detail: 'night hours (clock rule)' };
  }
  return { state: 'idle', detail: app };
}

// Same formatter as the host's _fmt_dur(): "13m" under an hour,
// "1h 05m" from an hour up. ASCII only, as the board expects.
function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const rem = s % 3600;
  const m = Math.floor(rem / 60);
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

// Tracks how long we have been in the current state, exactly as the host
// does: the clock restarts only when the STATE word changes. A change in
// the detail line alone (e.g. switching foreground apps while idle) does
// not reset it.
class StateClock {
  constructor() {
    this.state = null;
    this.since = 0;
  }
  observe(state, nowMs) {
    if (this.state !== state) {
      this.state = state;
      this.since = nowMs;
    }
    return (nowMs - this.since) / 1000;
  }
}

// Build the companion tab object, byte-for-byte the same shape as the host.
// The tab the board renders. `companion` is the selected companion's
// id (flux | dip | moon), chosen in the app and carried here so the
// board follows the app's pick; it defaults to 'flux' so older
// callers (and the board, on a feed without the field) get the
// original companion. The contract is written down in NOTES.md.
function companionTab(state, detail, secondsInState, companion) {
  return {
    id: 'companion',
    title: 'Companion',
    type: 'companion',
    companion: companion || 'flux',
    cards: [
      { label: 'STATE', value: state, sub: detail },
      { label: 'FOR', value: formatDuration(secondsInState), sub: 'in this state' },
    ],
  };
}

// The feed engine: holds the inputs (settings + latest foreground app),
// computes the current tab on demand, and runs the HTTP server.
class Feed {
  // getInputs() must return { override, sleepRule, foregroundApp }.
  constructor(getInputs) {
    this.getInputs = getInputs;
    this.clock = new StateClock();
    this.server = null;
    this.port = null;
    this.lastError = null; // e.g. "port 8780 already in use"
    // Sample the state once a second even when nobody is asking, so the
    // FOR clock resets on a short-lived state change (e.g. Busy for 10 s
    // then back) that no poll happened to see. unref() keeps this timer
    // from holding a headless process open on its own.
    this.ticker = setInterval(() => this.snapshot(), 1000);
    if (this.ticker.unref) this.ticker.unref();
  }

  // Compute the current companion tab. Called per request and by the UI,
  // so the FOR card is always current at the moment it is read.
  snapshot(now = new Date()) {
    const inputs = this.getInputs();
    const { state, detail } = decideState({ ...inputs, now });
    const secs = this.clock.observe(state, now.getTime());
    return companionTab(state, detail, secs, inputs.companion);
  }

  // Start (or restart on a new port) the HTTP server. Binds all interfaces
  // so a board or host elsewhere on the LAN can reach it. Resolves with
  // { ok, error } rather than throwing, so the UI can show the problem.
  async listen(port, host = '0.0.0.0') {
    await this.close();
    this.lastError = null;
    const server = http.createServer((req, res) => this._handle(req, res));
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

  // Stop the server and the sampling timer for good.
  async dispose() {
    clearInterval(this.ticker);
    await this.close();
  }

  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const s = this.server;
      this.server = null;
      this.port = null;
      s.close(() => resolve());
      // Drop idle keep-alive sockets so close() actually finishes.
      if (s.closeAllConnections) s.closeAllConnections();
    });
  }

  // Two read-only routes; everything else is 404. No CORS, no writes.
  _handle(req, res) {
    const path = (req.url || '/').split('?')[0];
    const send = (code, body) => {
      const text = JSON.stringify(body);
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(405, { ok: false, error: 'method not allowed' });
    }
    if (path === '/state') return send(200, { tabs: [this.snapshot()] });
    if (path === '/health') {
      return send(200, { ok: true, service: 'deskhub-companion', port: this.port });
    }
    return send(404, { ok: false, error: 'not found' });
  }
}

module.exports = {
  WIRE_STATES,
  OVERRIDES,
  inSleepWindow,
  decideState,
  formatDuration,
  StateClock,
  companionTab,
  Feed,
};
