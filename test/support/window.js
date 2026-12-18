'use strict';
// ---------------------------------------------------------------------------
// Shared window-test harness (moved out of guided-1.3.0.test.js in 1.3.1
// so the 1.3.0 and 1.3.1 flow tests drive the window the same way).
// A fake DOM built from index.html runs the real window scripts
// (flows.js + connections.js + renderer.js) in a vm context, against a
// fake main-process bridge; tests click the buttons a person would.
// Not a test file itself (npm test runs test/*.test.js only).
// ---------------------------------------------------------------------------

const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const settingsStore = require('../../src/core/settings');
const { companionTab } = require('../../src/core/feed');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// ------------------------------ fake DOM -------------------------------

function makeDom() {
  const dynamicIds = new Map();
  class El {
    constructor(tag, id, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this._attrs = new Map(Object.entries(attrs));
      this._listeners = {};
      this._buttons = [];
      this.children = [];
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.className = '';
      this.src = attrs.src || '';
      this.dataset = {};
      const classes = new Set();
      this.classList = {
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      };
    }
    get hidden() { return this._attrs.has('hidden'); }
    set hidden(v) { this.toggleAttribute('hidden', Boolean(v)); }
    hasAttribute(k) { return this._attrs.has(k); }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === 'id') { this.id = String(v); dynamicIds.set(String(v), this); }
    }
    removeAttribute(k) { this._attrs.delete(k); }
    toggleAttribute(k, force) {
      const on = force === undefined ? !this._attrs.has(k) : Boolean(force);
      if (on) this._attrs.set(k, ''); else this._attrs.delete(k);
      return on;
    }
    addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
    dispatch(type) { for (const fn of this._listeners[type] || []) fn({ preventDefault() {}, target: this }); }
    appendChild(c) { this.children.push(c); return c; }
    querySelectorAll() { return this._buttons; }
    set innerHTML(_v) { this.children = []; }
  }
  const html = read('src/renderer/index.html');
  const byId = new Map();
  for (const m of html.matchAll(/<([a-zA-Z0-9]+)((?:\s+[^>]*?)?)\sid="([^"]+)"([^>]*)>/g)) {
    const [, tag, pre, id, post] = m;
    const attrs = {};
    if (/\shidden(\s|$|=)/.test(` ${pre} ${post} `)) attrs.hidden = '';
    byId.set(id, new El(tag, id, attrs));
  }
  for (const groupId of ['override', 'companion-picker']) {
    const block = html.split(`id="${groupId}"`)[1].split('</div>')[0];
    byId.get(groupId)._buttons = [...block.matchAll(/data-v="([^"]+)"/g)].map(([, v]) => {
      const b = new El('button', ''); b.dataset.v = v; return b;
    });
  }
  const document = {
    getElementById: (id) => byId.get(id) || dynamicIds.get(id) || null,
    createElement: (tag) => new El(tag, ''),
    createTextNode: (t) => ({ textContent: t, children: [] }),
  };
  return { byId, document, html };
}

// Every node under `el`, depth first.
function* walk(el) {
  if (!el) return;
  yield el;
  for (const c of el.children || []) yield* walk(c);
}
const textOf = (el) => [...walk(el)].map((n) => n.textContent || '').join(' ');
const buttons = (el) => [...walk(el)].filter((n) => n.tagName === 'BUTTON');
const inputs = (el) => [...walk(el)].filter((n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA');
function button(el, label) {
  const b = buttons(el).find((n) => n.textContent === label);
  assert.ok(b, `button "${label}" on screen (have: ${buttons(el).map((n) => n.textContent).join(' | ')})`);
  return b;
}
const stepOf = (el) => {
  const s = [...walk(el)].find((n) => n.getAttribute && n.getAttribute('data-step'));
  return s ? s.getAttribute('data-step') : null;
};
const titleOf = (el) => {
  const t = [...walk(el)].find((n) => n.className === 'step-title');
  return t ? t.textContent : null;
};
const resultOf = (el) => {
  const r = [...walk(el)].find((n) => typeof n.className === 'string' && n.className.startsWith('result '));
  return r ? { tone: r.className.replace('result tone-', ''), text: textOf(r).trim() } : null;
};
const primaryOf = (el) => buttons(el).find((n) => /^btn-primary\b/.test(n.className));

// A window snapshot shaped like main.js's snapshot().
function snapshotFor(overrides = {}) {
  const settings = { ...settingsStore.DEFAULTS, ...(overrides.settings || {}) };
  return {
    settings,
    mirror: overrides.mirror || { status: 'disconnected', host: '', port: 0, companion: null },
    feed: {
      tab: companionTab('idle', '', 5, settings.companion),
      listening: true, port: settings.feedPort, error: null, foregroundApp: null, foregroundReason: '',
    },
    host: {
      boardSetup: '', status: { spotify: overrides.spotifyOn ? 'connected' : 'not connected' },
      board: overrides.board || { seen: false, connected: false, lastSeenAt: null, address: null },
      dataDir: '', photosDir: '',
    },
    updates: overrides.updates || { status: 'idle', currentVersion: '1.4.0' },
    discovery: overrides.discovery || { status: 'ok', detail: 'announcement visible on 192.0.2.10' },
    market: overrides.market || [], collision: null, platform: 'win32',
    // v1.4.0: time zone choices (friendly names only), the glance data
    // and the live AI agents.
    zones: overrides.zones || { options: [{ value: '', label: "This computer's time zone (Springfield)" }], current: '' },
    zone: overrides.zone || 'UTC',
    glance: overrides.glance || { weather: null, next: null, photos: [] },
    agents: overrides.agents || [],
  };
}

// Boot the real window scripts against the fake DOM. `api` overrides
// the fake main-process bridge. Timers are the test's to drive: tick()
// runs every active interval once.
async function boot(snap, api = {}) {
  const dom = makeDom();
  const calls = [];
  let onUpdate = null;
  const intervals = new Map();
  let nextId = 1;
  const rec = (name, ret) => async (...args) => { calls.push([name, ...args]); return typeof ret === 'function' ? ret(...args) : ret; };
  const bridge = {
    getSnapshot: async () => snap,
    onUpdate: (fn) => { onUpdate = fn; },
    updateSettings: rec('updateSettings', { errors: [] }),
    connect: rec('connect', { errors: [] }),
    installUpdate() {}, checkUpdate() {}, openPhotos() {},
    spotifyConnect: rec('spotifyConnect', { errors: [] }),
    spotifyStatus: rec('spotifyStatus', {}),
    spotifySaveApp: rec('spotifySaveApp', { ok: true, error: '' }),
    spotifyDisconnect: rec('spotifyDisconnect', { ok: true, error: '' }),
    openSpotifyDashboard: rec('openSpotifyDashboard', { ok: true }),
    copyText: rec('copyText', { ok: true }),
    discoverHosts: rec('discoverHosts', { hosts: [], error: '' }),
    mirrorConnectGuided: rec('mirrorConnectGuided', { ok: true, firstPollAt: Date.now() }),
    mirrorDisconnectGuided: rec('mirrorDisconnectGuided', { ok: true, verified: true }),
    // v1.4.0 bridge calls.
    discoveryRecheck: rec('discoveryRecheck', { ok: true }),
    photoData: rec('photoData', null),
    photoPick: rec('photoPick', { ok: false, canceled: true }),
    photoSave: rec('photoSave', { ok: true, name: 'photo.jpg' }),
    shortcutPickApp: rec('shortcutPickApp', { ok: false }),
  };
  for (const [k, v] of Object.entries(api)) bridge[k] = rec(k, v);
  const window = { companion: bridge, scrollTo() {} };
  const context = vm.createContext({
    window, document: dom.document, console, Date, setTimeout, clearTimeout,
    setInterval: (fn) => { const id = nextId++; intervals.set(id, fn); return id; },
    clearInterval: (id) => intervals.delete(id),
  });
  for (const [, src] of dom.html.matchAll(/<script src="([^"]+)"><\/script>/g)) {
    vm.runInContext(read(`src/renderer/${src}`), context, { filename: src });
  }
  await flush();
  const flowBody = dom.byId.get('flow-body');
  return {
    dom, calls, flowBody,
    el: (id) => dom.byId.get(id),
    push: async (s) => { onUpdate(s); await flush(); },
    tick: async () => { for (const fn of [...intervals.values()]) await fn(); await flush(); },
    click: async (label) => { button(flowBody, label).dispatch('click'); await flush(); },
    calledWith: (name) => calls.filter((c) => c[0] === name).map((c) => c.slice(1)),
  };
}

module.exports = {
  makeDom, walk, textOf, buttons, inputs, button, stepOf, titleOf, resultOf, primaryOf,
  snapshotFor, boot, flush, read,
};
