'use strict';
// ---------------------------------------------------------------------------
// Self-update (v1.4.0): electron-updater, pointed at the source baked
// into the build. electron-builder writes the publish config (the GitHub
// releases of the DeskHub Companion repo) into app-update.yml inside the
// installed app, and electron-updater reads it from there. This file
// never sets, stores, logs to the window, or shows an update address:
// the ship gates say the update source is fixed and never visible.
//
// What changed in 1.4.0, and why (stage spec §0-§2):
//   - SILENT APPLY. 1.3.1's "Restart to update" called
//     quitAndInstall(false, true): isSilent=false, so on real Windows
//     the app quit and the NSIS installer opened its wizard and waited
//     for clicks (observed on the ROG, 2026-12-17). Now the call is
//     quitAndInstall(true, true): silent install, then start the app
//     again. The installer itself is now one-click per-user
//     (package.json build.nsis), so there is no wizard to show anyway.
//   - A visible FAILED state with a plain reason ("could not reach the
//     update service"), never the raw error (raw errors carry
//     addresses). The next try is the regular cycle; an error never
//     schedules an extra check, so there is no tight retry loop.
//   - Every update event goes to a log callback (main.js writes it to
//     a capped file in the app data folder, like the discovery log).
//   - A downloaded update keeps showing "ready" across launches: a
//     small marker file remembers the version until it is installed.
//
// Behaviour otherwise as before: check shortly after launch, then every
// few hours, while "Check for updates automatically" is on; download in
// the background; install when the person picks Restart to update or
// on the next normal quit. Never a forced restart mid-use.
//
// The electron-updater backend is required lazily and is injectable, so
// this file loads (and its state machine is tested) under plain Node.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const FIRST_CHECK_MS = 15 * 1000; // shortly after launch, not during it
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000; // then every few hours
const READY_FILE = 'update-ready.json';

// Plain words for an update failure. The raw error goes to the log file
// only; the window gets one of these (no addresses, no codes).
function plainReason(err) {
  const m = String((err && (err.code || '')) + ' ' + ((err && err.message) || err || ''));
  if (/ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_CONNECTION|ERR_NETWORK|socket hang up|timed? ?out/i.test(m)) {
    return 'This computer could not reach the update service. It may be offline';
  }
  if (/sha512|checksum|mismatch/i.test(m)) return 'The download did not arrive intact. It will be downloaded again';
  if (/ENOSPC|no space|disk full/i.test(m)) return 'There is not enough free disk space for the update';
  if (/EPERM|EACCES|permission|access is denied/i.test(m)) return 'This computer would not let the update be saved. Restarting the computer usually helps';
  if (/signature|not signed|code ?sign/i.test(m)) return 'The update could not be verified, so it was not installed';
  if (/\b40[34]\b|Cannot find|No published versions|latest\.yml|rate limit/i.test(m)) {
    return 'The update service had no update information just now';
  }
  return 'The update check did not work';
}

// "1.10.0" > "1.9.2"; non-numeric parts count as 0.
function newer(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

class Updater {
  // opts: {
  //   getConfig() -> { autoCheck }      (read live, so a Settings change
  //                                      takes effect)
  //   currentVersion                    (app.getVersion())
  //   isPackaged                        (app.isPackaged)
  //   stateDir                          (where the "ready" marker lives;
  //                                      the app data folder)
  //   log(msg), onState(state)          (observers)
  //   beforeInstall()                   (called right before the real
  //                                      install quits the app; main.js
  //                                      marks the quit as intended)
  //   backend                           (tests only: a fake autoUpdater)
  //   timers                            (tests only: { setTimeout,
  //                                      setInterval, clear })
  // }
  constructor(opts) {
    this.getConfig = opts.getConfig;
    this.currentVersion = opts.currentVersion;
    this.isPackaged = Boolean(opts.isPackaged);
    this.stateDir = opts.stateDir || null;
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    this.beforeInstall = opts.beforeInstall || (() => {});
    this._backendOverride = opts.backend || null;
    this._t = opts.timers || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
      clear: (t) => { clearTimeout(t); clearInterval(t); },
    };
    this._backend = null;
    this._timers = [];
    this._checking = false;
    // true once THIS run's backend holds the downloaded update (a ready
    // state remembered from an earlier launch is not confirmed until the
    // backend finds the cached download again).
    this._confirmed = false;
    this._installWhenReady = false;
    this.state = {
      // idle|dev|checking|downloading|downloaded|up-to-date|failed
      status: 'idle',
      newVersion: null,
      error: null, // plain words, set with status 'failed'
      lastCheckAt: null,
    };
    this._restoreReady();
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  // --- the "ready" marker ---------------------------------------------------
  _readyPath() { return this.stateDir ? path.join(this.stateDir, READY_FILE) : null; }

  // A downloaded update from an earlier launch: show it as ready again
  // (unless this IS that version now, i.e. it was installed: clear it).
  _restoreReady() {
    const p = this._readyPath();
    if (!p) return;
    let v = null;
    try { v = JSON.parse(fs.readFileSync(p, 'utf8')).version || null; } catch { v = null; }
    if (v && newer(v, this.currentVersion)) {
      this.state = { ...this.state, status: 'downloaded', newVersion: v };
      this.log(`[update] version ${v} was downloaded earlier and is waiting to install`);
    } else if (v) {
      try { fs.unlinkSync(p); } catch { /* gone already */ }
      this.log(`[update] version ${v} is installed; ready marker cleared`);
    }
  }

  _writeReady(version) {
    const p = this._readyPath();
    if (!p || !version) return;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify({ version, at: new Date().toISOString() }) + '\n');
    } catch (e) { this.log(`[update] could not write the ready marker: ${e.message}`); }
  }

  // --- backend --------------------------------------------------------------
  // Attach the state-machine listeners to a backend (real or fake),
  // once. Split out so tests drive the same wiring the app uses.
  _wire(backend) {
    backend.autoDownload = true; // background download once seen
    backend.autoInstallOnAppQuit = true; // or apply on the next normal quit
    backend.allowDowngrade = false;
    backend.on('checking-for-update', () => {
      this.log('[update] checking');
      // A remembered "ready" stays on screen while it is re-found.
      if (this.state.status !== 'downloaded') this._set({ status: 'checking', error: null });
    });
    backend.on('update-available', (info) => {
      const v = (info && info.version) || null;
      this.log(`[update] version ${v || '?'} available, downloading`);
      if (this.state.status !== 'downloaded' || this.state.newVersion !== v) {
        this._set({ status: 'downloading', newVersion: v, error: null });
      }
    });
    backend.on('update-not-available', () => {
      this.log('[update] up to date');
      // Nothing newer on the feed: a remembered "ready" is stale.
      const rp = this._readyPath();
      if (rp) { try { fs.unlinkSync(rp); } catch { /* none */ } }
      this._confirmed = false;
      this._set({ status: 'up-to-date', newVersion: null, error: null, lastCheckAt: Date.now() });
    });
    backend.on('update-downloaded', (info) => {
      const v = (info && info.version) || null;
      this.log(`[update] version ${v || '?'} downloaded and ready`);
      this._confirmed = true;
      this._writeReady(v);
      this._set({ status: 'downloaded', newVersion: v, error: null, lastCheckAt: Date.now() });
      if (this._installWhenReady) this.quitAndInstall();
    });
    backend.on('error', (err) => this._fail(err));
    return backend;
  }

  // Record a failure: raw error to the log, plain words to the window.
  // Deliberately schedules NOTHING: the next try is the regular cycle.
  _fail(err) {
    this.log(`[update] failed: ${err && err.message ? err.message : String(err)}`);
    const wantedInstall = this._installWhenReady;
    this._installWhenReady = false;
    // A ready update stays ready when a later check fails: one confirmed
    // this run, and one remembered from an earlier launch (offline at
    // start, say). Only a Restart to update that could not proceed
    // turns a remembered one into a visible failure.
    if (this.state.status === 'downloaded' && (this._confirmed || !wantedInstall)) return;
    this._set({ status: 'failed', error: plainReason(err), lastCheckAt: Date.now() });
  }

  // The real autoUpdater, loaded on first use. Returns null (and the
  // updater reports a failure) if the package is unavailable.
  _getBackend() {
    if (this._backend) return this._backend;
    if (this._backendOverride) {
      this._backend = this._wire(this._backendOverride);
      return this._backend;
    }
    try {
      // eslint-disable-next-line global-require
      const { autoUpdater } = require('electron-updater');
      autoUpdater.logger = {
        info: (m) => this.log(`[update] ${m}`),
        warn: (m) => this.log(`[update] ${m}`),
        error: (m) => this.log(`[update] ${m}`),
        debug: () => {},
      };
      this._backend = this._wire(autoUpdater);
    } catch (err) {
      this.log(`[update] updater unavailable: ${err.message}`);
      this._backend = null;
    }
    return this._backend;
  }

  // --- schedule ---------------------------------------------------------------
  // Call at startup and whenever the auto-check setting changes.
  configure() {
    const { autoCheck } = this.getConfig();
    this._clearTimers();
    if (!this.isPackaged) {
      this._set({ status: 'dev' });
      this.log('[update] not packaged: update checks only run in the installed app');
      return;
    }
    if (!this._getBackend()) {
      this._set({ status: 'failed', error: 'The updater is missing from this copy of the app' });
      return;
    }
    // A remembered ready update is re-found soon even with auto-check
    // off, so Restart to update can work.
    const remembered = this.state.status === 'downloaded' && !this._confirmed;
    if (autoCheck || remembered) {
      this._timers.push(this._t.setTimeout(() => this.checkNow(), FIRST_CHECK_MS));
    }
    if (autoCheck) {
      this._timers.push(this._t.setInterval(() => this.checkNow(), CHECK_EVERY_MS));
    }
  }

  // One check, now. Safe in any state; a no-op outside the packaged app
  // or while a check is already running (no piling up).
  async checkNow() {
    if (!this.isPackaged) { this._set({ status: 'dev' }); return; }
    const backend = this._getBackend();
    if (!backend || this._checking) return;
    this._checking = true;
    try {
      await backend.checkForUpdates();
    } catch (err) {
      // The 'error' event usually fires too; _fail is idempotent enough
      // (same plain reason), and a rejected promise never goes unhandled.
      this._fail(err);
    } finally {
      this._checking = false;
    }
  }

  // Install the downloaded update: SILENT install, then the app starts
  // again on the new version (quitAndInstall(isSilent=true,
  // isForceRunAfter=true)). Only the person's click, or a normal quit
  // via install-on-quit, gets here; never a timer. A ready state
  // remembered from an earlier launch is first re-found (from the
  // download cache), then installed.
  quitAndInstall() {
    if (this.state.status !== 'downloaded') return false;
    const backend = this._getBackend();
    if (!backend) return false;
    if (!this._confirmed) {
      this._installWhenReady = true;
      this.log('[update] finding the downloaded update again before installing');
      this.checkNow();
      return false;
    }
    this.log(`[update] restarting to install ${this.state.newVersion || 'the update'} (silent)`);
    this.beforeInstall();
    backend.quitAndInstall(true, true);
    return true;
  }

  _clearTimers() {
    for (const t of this._timers) this._t.clear(t);
    this._timers = [];
  }

  dispose() {
    this._clearTimers();
  }
}

module.exports = { Updater, plainReason, newer, FIRST_CHECK_MS, CHECK_EVERY_MS, READY_FILE };
