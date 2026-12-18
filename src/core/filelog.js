'use strict';
// ---------------------------------------------------------------------------
// A tiny append-only log file with a size cap (v1.2.3).
//
// Why it exists: a packaged Windows GUI app has no console, so anything
// sent to console.log simply disappears. Discovery is the one subsystem
// whose failures are invisible from the outside (the board just never
// finds the app). After the fact, nobody could tell which network
// interface the advertiser had picked, or whether its self-check passed.
// So discovery lines now also land in a file in the app's userData
// folder, each with a timestamp:
//   Windows: %APPDATA%\DeskHub Companion\logs\discovery.log
//   macOS:   ~/Library/Application Support/DeskHub Companion/logs/discovery.log
//
// Size cap: when the file passes maxBytes it is renamed to
// "<name>.1" (replacing any older .1) and a fresh file starts. At most
// about 2 × maxBytes is ever on disk, and the newest lines are always
// in the main file.
//
// Logging must never break the app: every file error is swallowed (and
// reported once on the console, for a developer running from a terminal).
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_BYTES = 256 * 1024;

class FileLog {
  // opts: { dir, name, maxBytes, now }
  //   dir       folder for the log (created on first write)
  //   name      file name, e.g. 'discovery.log'
  //   maxBytes  rotate once the file grows past this
  //   now       clock, injectable for tests (returns a Date)
  constructor(opts) {
    this.dir = opts.dir;
    this.file = path.join(opts.dir, opts.name);
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this._now = opts.now || (() => new Date());
    this._warned = false;
  }

  // Append one line: "<ISO timestamp> <message>". Synchronous on
  // purpose: these lines are rare (a handful per network change), and
  // a synchronous append means the line is on disk even if the app
  // dies a moment later.
  write(message) {
    const line = `${this._now().toISOString()} ${String(message).replace(/\r?\n/g, ' ')}\n`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this._rotateIfBig();
      fs.appendFileSync(this.file, line, 'utf8');
    } catch (err) {
      if (!this._warned) {
        this._warned = true;
        console.error(`log file ${this.file} not writable: ${err.message}`);
      }
    }
  }

  _rotateIfBig() {
    let size = 0;
    try { size = fs.statSync(this.file).size; } catch { return; } // no file yet
    if (size < this.maxBytes) return;
    fs.renameSync(this.file, `${this.file}.1`); // rename replaces an old .1
  }
}

module.exports = { FileLog, DEFAULT_MAX_BYTES };
