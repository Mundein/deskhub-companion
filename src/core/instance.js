'use strict';
// ---------------------------------------------------------------------------
// One copy of the app at a time, across every build channel and version
// (v1.2.3 ship gate).
//
// The problem it closes: Electron's app.requestSingleInstanceLock() only
// stops a second copy that computes the SAME lock as the first. Chromium
// derives the lock from the user-data folder, and the lock protocol has
// changed between Electron releases. A copy from another build channel
// (an old portable zip next to the installed app) or from another
// Electron major can hold a different lock, or none that we can see.
// Both copies then run. The old one keeps the feed port, so the board
// keeps talking to it, and both write the same settings.json. A 1.1
// copy, which knows nothing of "companion", silently reset the pick to
// flux that way.
//
// So the app no longer trusts the lock alone. Before it writes anything
// or opens a window, a starting copy also looks for a running DeskHub
// Companion on the feed port, where every copy since 1.0 listens. It
// asks GET http://127.0.0.1:<port>/health:
//   - no answer, or an answer from something that is not this app:
//       nobody to defer to, carry on starting.
//   - a 1.2.3+ copy (its /health carries "control": 1 and "version"):
//       same or newer version -> ask it to show its window, then quit.
//       older version (an upgrade) -> ask it to hand over: it quits
//       cleanly, the port frees, and this copy carries on.
//   - an older copy that speaks no control protocol (1.2.2 and before):
//       it cannot be asked to do anything. Tell the user plainly which
//       copy is in the way and how to close it, and do not start a rival.
//
// The control request is POST /app/control. The desk host server
// accepts it only from loopback and only with the X-DeskHub-Control
// header. A board or another machine on the LAN cannot send it. A web
// page in a browser cannot send it either, because a custom header
// forces a CORS preflight that this server never approves.
// ---------------------------------------------------------------------------

const http = require('http');

const CONTROL_HEADER = 'x-deskhub-control';
const CONTROL_VERSION = 1;

// Compare dotted versions numerically ("1.2.10" > "1.2.9"). Missing
// or junk parts count as 0. Returns -1, 0 or 1.
function compareVersions(a, b) {
  const pa = String(a || '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// Pure decision from what /health said. `health` is the parsed JSON, or
// null when nothing answered. Returns one of:
//   { action: 'start' }               nobody to defer to
//   { action: 'focus',    version }   a same/newer controllable copy runs
//   { action: 'takeover', version }   an older controllable copy runs
//   { action: 'blocked',  version }   an uncontrollable (pre-1.2.3) copy runs
function decide(health, myVersion) {
  if (!health || typeof health !== 'object' || health.service !== 'deskhub-companion') {
    return { action: 'start' };
  }
  const version = typeof health.version === 'string' ? health.version : null;
  if (health.control !== CONTROL_VERSION || !version) {
    return { action: 'blocked', version };
  }
  return compareVersions(myVersion, version) > 0
    ? { action: 'takeover', version }
    : { action: 'focus', version };
}

// GET /health on loopback. Resolves the parsed JSON, or null for "no
// answer" (refused, timed out, not JSON). Never rejects.
function probe(port, { timeoutMs = 800, host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// POST /app/control {action} to a running 1.2.3+ copy. Resolves true
// when it acknowledged.
function sendControl(port, action, { timeoutMs = 1500, host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ action });
    const req = http.request({
      host, port, path: '/app/control', method: 'POST', timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        [CONTROL_HEADER]: String(CONTROL_VERSION),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

// After a takeover request: wait until the old copy has let go of the
// port (its /health stops answering). Resolves true if it did in time.
async function waitForExit(port, { timeoutMs = 8000, stepMs = 250 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!(await probe(port, { timeoutMs: stepMs }))) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

// Server side: is this request a valid control request? Loopback peer
// plus the control header; the route itself checks method and path.
function isControlRequest(req) {
  const peer = (req.socket && req.socket.remoteAddress) || '';
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  return loopback && req.headers[CONTROL_HEADER] === String(CONTROL_VERSION);
}

// Whole startup check, in one call for main.js. Looks at each port in
// `ports` (the saved feed port and the default 8780, which may differ
// when a rival copy keeps its own settings) and acts on the first copy
// found. Resolves { action, version, port }; for 'takeover' it has
// already asked the old copy to leave and waited for it.
async function checkForRunningCopy({ ports, myVersion, log = () => {} }) {
  for (const port of [...new Set(ports)]) {
    const d = decide(await probe(port), myVersion);
    if (d.action === 'start') continue;
    log(`[instance] found DeskHub Companion ${d.version || '(version unknown, pre-1.2.3)'} on port ${port}: ${d.action}`);
    if (d.action === 'focus') {
      await sendControl(port, 'focus');
      return { ...d, port };
    }
    if (d.action === 'takeover') {
      const acked = await sendControl(port, 'handover');
      const gone = acked && await waitForExit(port);
      log(`[instance] handover from ${d.version}: ${gone ? 'old copy exited' : 'old copy did not exit'}`);
      // If it would not leave, defer to it rather than fight for the port.
      if (!gone) await sendControl(port, 'focus');
      return gone ? { ...d, port } : { action: 'focus', version: d.version, port };
    }
    return { ...d, port }; // blocked
  }
  return { action: 'start' };
}

module.exports = {
  CONTROL_HEADER, CONTROL_VERSION,
  compareVersions, decide, probe, sendControl, waitForExit,
  isControlRequest, checkForRunningCopy,
};
