'use strict';
// ---------------------------------------------------------------------------
// Mirror: poll a DeskHub host's GET /state (the same URL the board polls)
// and pull out the companion tab, so the window can show what the board is
// showing. Read-only: this only ever issues GETs.
//
// No Electron here either. Uses Node's plain http module rather than
// fetch(): fetch refuses a list of "bad ports" from the browser spec (1,
// 6000, 6665-6669, 10080, ...), and a user-configured host port must not be
// silently refused for that reason.
// ---------------------------------------------------------------------------

const http = require('http');
const { WIRE_STATES } = require('./feed');

// Poll cadence: the next request starts 2 s after the previous one ENDS
// (the brief asks for ~2 s). The timeout is deliberately much longer than
// that: the real DeskHub host builds ~30 tabs per /state and was measured
// answering in 3-5 s on 2026-12-17, so a 2 s timeout would mark a healthy
// host "unreachable". Because requests are chained, they never overlap.
const POLL_MS = 2000;
const TIMEOUT_MS = 8000;

// Find and read the companion tab inside a full /state payload.
// Returns { ok: true, state, detail, forValue, forSub, knownState }
// or { ok: false, error } when the payload doesn't have a usable one.
function parseCompanion(payload) {
  if (!payload || !Array.isArray(payload.tabs)) {
    return { ok: false, error: 'payload has no "tabs" array' };
  }
  // Match on type first (what the firmware renders by), id as a fallback.
  const tab = payload.tabs.find((t) => t && t.type === 'companion')
    || payload.tabs.find((t) => t && t.id === 'companion');
  if (!tab) return { ok: false, error: 'no companion tab in /state' };

  const cards = Array.isArray(tab.cards) ? tab.cards : [];
  const stateCard = cards[0] || {};
  // The FOR card is cards[1] on the host; look it up by label too in case
  // the order ever changes.
  const forCard = cards.find((c) => c && c.label === 'FOR') || cards[1] || {};
  const state = typeof stateCard.value === 'string' ? stateCard.value : '';
  if (!state) return { ok: false, error: 'companion tab has no state card' };

  return {
    ok: true,
    state,
    detail: typeof stateCard.sub === 'string' ? stateCard.sub : '',
    forValue: typeof forCard.value === 'string' ? forCard.value : '',
    forSub: typeof forCard.sub === 'string' ? forCard.sub : '',
    // Which companion the host's feed says the board is being
    // (tab-level field; null on feeds older than the selection).
    companion: typeof tab.companion === 'string' ? tab.companion : null,
    // A state word outside the firmware's set is shown as-is, but flagged.
    knownState: WIRE_STATES.includes(state),
  };
}

function stateUrl(host, port) {
  // Bracket bare IPv6 literals so the URL parses.
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}:${port}/state`;
}

// Cap on the response size: the real host's /state is ~10 KB; anything
// past 2 MB is not a DeskHub host and isn't worth buffering.
const MAX_BYTES = 2 * 1024 * 1024;

// Plain words for the network errors people actually hit.
const FRIENDLY = {
  ECONNREFUSED: 'connection refused (nothing listening on that port)',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ENOTFOUND: 'host name not found',
  ECONNRESET: 'connection reset',
};

// One raw GET. Resolves { status, text } or rejects with a short reason.
function httpGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Accept: 'application/json' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) req.destroy(new Error('response too large'));
        else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    // One deadline for the whole exchange (connect + headers + body).
    const timer = setTimeout(() => req.destroy(new Error('timed out')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => reject(new Error(FRIENDLY[err.code] || err.code || err.message)));
  });
}

// One GET + parse. Resolves to { ok, reachable, companion?, error? };
// never throws. `reachable` separates "nobody answered" from "something
// answered, but not with a usable companion tab".
async function fetchCompanion(host, port, timeoutMs = TIMEOUT_MS) {
  let res;
  try {
    res = await httpGet(stateUrl(host, port), timeoutMs);
  } catch (err) {
    return { ok: false, reachable: false, error: err.message || 'request failed' };
  }
  if (res.status !== 200) return { ok: false, reachable: true, error: `HTTP ${res.status}` };
  let body;
  try {
    body = JSON.parse(res.text);
  } catch {
    return { ok: false, reachable: true, error: 'response was not JSON' };
  }
  const c = parseCompanion(body);
  if (!c.ok) return { ok: false, reachable: true, error: c.error };
  return { ok: true, reachable: true, companion: c };
}

// The poller. status is one of:
//   'disconnected' – user hasn't connected (or disconnected)
//   'connecting'   – connected, first poll still in flight
//   'connected'    – last poll succeeded and had a companion tab
//   'unreachable'  – last poll failed (network error, timeout, bad payload)
// lastOkAt is the epoch ms of the last successful poll (kept across failures
// so the UI can say "last good poll 40 s ago").
class Mirror {
  constructor(onChange) {
    this.onChange = onChange || (() => {});
    this.timer = null;
    this.generation = 0; // bumps on connect/disconnect; stale polls are ignored
    this.view = {
      status: 'disconnected', host: '', port: 0,
      error: null, lastOkAt: null, companion: null,
    };
  }

  connect(host, port) {
    this.disconnect(false);
    const gen = ++this.generation;
    this.view = {
      status: 'connecting', host, port,
      error: null, lastOkAt: null, companion: null,
    };
    this.onChange(this.view);
    // setTimeout chaining (not setInterval) so a slow host never gets
    // overlapping requests piled up.
    const tick = async () => {
      const r = await fetchCompanion(host, port);
      if (gen !== this.generation) return; // disconnected meanwhile
      if (r.ok) {
        this.view = { ...this.view, status: 'connected', error: null,
          lastOkAt: Date.now(), companion: r.companion };
      } else {
        // Keep the last companion reading visible but marked stale by status.
        this.view = { ...this.view, status: 'unreachable', error: r.error, reachable: r.reachable };
      }
      this.onChange(this.view);
      this.timer = setTimeout(tick, POLL_MS);
    };
    tick();
  }

  disconnect(notify = true) {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.view = { ...this.view, status: 'disconnected', error: null };
    if (notify) this.onChange(this.view);
  }

  get connected() {
    return this.view.status !== 'disconnected';
  }
}

// Plain words for why a connect failed, from the actual poll error
// (v1.3.0 guided flow). Three kinds the person can act on:
//   'unreachable'  nothing answered at that address (off, asleep,
//                  another network, or a firewall)
//   'wrong-port'   the machine answered but nothing listens on that port
//   'not-deskhub'  something answered, but not with a DeskHub /state
// Returns { kind, text }.
function explainFailure(error, reachable, host, port) {
  const e = String(error || '');
  if (/connection refused/.test(e)) {
    return { kind: 'wrong-port', text: `${host} answered, but nothing is listening on port ${port}` };
  }
  if (reachable) {
    return { kind: 'not-deskhub', text: `Something at ${host}:${port} answered, but it is not a DeskHub host (${e})` };
  }
  if (/host name not found/.test(e)) {
    return { kind: 'unreachable', text: `No machine called ${host} was found on this network` };
  }
  if (/timed out/.test(e)) {
    return { kind: 'unreachable', text: `${host} did not answer within ${TIMEOUT_MS / 1000} seconds. It may be off, asleep, or on another network` };
  }
  return { kind: 'unreachable', text: `Could not reach ${host}: ${e || 'no answer'}` };
}

module.exports = {
  parseCompanion, fetchCompanion, stateUrl, Mirror, POLL_MS, explainFailure,
};
