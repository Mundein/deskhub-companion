'use strict';
// ---------------------------------------------------------------------------
// Pins for the v1.2.3 fix build (spec: CLAUDE-app-1.2.3.md). One block
// per spec item. Every item has pins that FAIL on the 1.2.2 code and
// pass on the fix (checked by running this file against the 1.2.2
// source: 12 of 18 fail there). The rest are guards that 1.2.2 already
// met: the picker's init from settings, and the [hidden] CSS rule. The
// item-1 and item-2 bugs were elsewhere. The remaining ones exercise the
// new modules, core/instance.js and core/filelog.js.
//
// Render-level pins: there is no browser in this test run (no new
// dependencies, no display on the build box). Instead the real
// renderer.js runs in a Node vm against a small fake DOM built from the
// real index.html. The fake copies the one browser behaviour that
// matters here: HTML elements have a `hidden` property tied to the
// attribute, SVG elements have NO such property. Setting `.hidden` on
// an SVG element only creates a stray JS field, as it does in Chromium.
// Run: npm test
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');

const settingsStore = require('../src/core/settings');
const { Feed } = require('../src/core/feed');
const { DeskHost } = require('../src/core/deskhost');
const { FileLog } = require('../src/core/filelog');
const instance = require('../src/core/instance');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dh-123-${tag}-`));

// ------------------------------ fake DOM -------------------------------

class FakeEl {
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
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    };
  }
  hasAttribute(k) { return this._attrs.has(k); }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  setAttribute(k, v) { this._attrs.set(k, String(v)); }
  removeAttribute(k) { this._attrs.delete(k); }
  toggleAttribute(k, force) {
    const on = force === undefined ? !this._attrs.has(k) : Boolean(force);
    if (on) this._attrs.set(k, ''); else this._attrs.delete(k);
    return on;
  }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  dispatch(type) {
    for (const fn of this._listeners[type] || []) fn({ preventDefault() {}, target: this });
  }
  appendChild(c) { this.children.push(c); return c; }
  querySelectorAll() { return this._buttons; }
  set innerHTML(_v) { this.children = []; }
}

// HTML elements: `hidden` is a real property reflecting the attribute.
class FakeHtmlEl extends FakeEl {
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(v) { this.toggleAttribute('hidden', Boolean(v)); }
}
// SVG elements: deliberately no `hidden` accessor (as in Chromium).
class FakeSvgEl extends FakeEl {}

// Build every id'd element of the real index.html, keeping the tag (so
// the <svg> is an SVG element) and whether it starts out hidden. The
// two segmented controls get their real buttons.
function buildDocument() {
  const html = read('src/renderer/index.html');
  const byId = new Map();
  for (const m of html.matchAll(/<([a-zA-Z0-9]+)((?:\s+[^>]*?)?)\sid="([^"]+)"([^>]*)>/g)) {
    const [, tag, pre, id, post] = m;
    const attrText = `${pre} ${post}`;
    const attrs = {};
    if (/\shidden(\s|$|=)/.test(` ${attrText} `)) attrs.hidden = '';
    const src = attrText.match(/\ssrc="([^"]+)"/);
    if (src) attrs.src = src[1];
    const El = tag.toLowerCase() === 'svg' ? FakeSvgEl : FakeHtmlEl;
    byId.set(id, new El(tag, id, attrs));
  }
  for (const groupId of ['override', 'companion-picker']) {
    const block = html.split(`id="${groupId}"`)[1].split('</div>')[0];
    byId.get(groupId)._buttons = [...block.matchAll(/data-v="([^"]+)"/g)].map(([, v]) => {
      const b = new FakeHtmlEl('button', '');
      b.dataset.v = v;
      return b;
    });
  }
  return {
    byId,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new FakeHtmlEl(tag, ''),
      createTextNode: (t) => ({ textContent: t }),
    },
  };
}

// Run the real renderer.js against the fake DOM. Returns the elements,
// the list of updateSettings calls the window made, and a push()
// to deliver a later snapshot the way the main process does.
async function runRenderer(snap) {
  const { byId, document } = buildDocument();
  const sent = [];
  let onUpdate = null;
  const api = {
    getSnapshot: async () => snap,
    onUpdate: (fn) => { onUpdate = fn; },
    updateSettings: async (u) => { sent.push(u); return { errors: [] }; },
    connect: async () => ({ errors: [] }),
    installUpdate() {}, checkUpdate() {}, openPhotos() {}, spotifyConnect() {},
  };
  const window = { companion: api, scrollTo() {} };
  // Load the window's scripts the way the page does: every <script src>
  // in index.html, in order, sharing one global (v1.3.0 added flows.js
  // and connections.js ahead of renderer.js).
  const context = vm.createContext({ window, document, console, Date, setInterval, clearInterval, setTimeout, clearTimeout });
  const html = read('src/renderer/index.html');
  for (const [, src] of html.matchAll(/<script src="([^"]+)"><\/script>/g)) {
    vm.runInContext(read(`src/renderer/${src}`), context, { filename: src });
  }
  await new Promise((r) => setImmediate(r)); // let getSnapshot().then(render) run
  return { byId, sent, push: (s) => onUpdate(s) };
}

// A window snapshot shaped like main.js's snapshot().
function snapshotFor(settings, { tab, mirror, discovery } = {}) {
  const { companionTab } = require('../src/core/feed');
  return {
    settings,
    mirror: mirror || { status: 'disconnected', host: '', port: 0, companion: null },
    feed: {
      tab: tab || companionTab('idle', '', 5, settings.companion),
      listening: true, port: settings.feedPort, error: null,
      foregroundApp: null, foregroundReason: '',
    },
    host: {
      boardSetup: '', status: {}, board: { connected: false, seen: false },
      dataDir: '', photosDir: '',
    },
    updates: { status: 'idle', currentVersion: '1.2.3' },
    discovery: discovery || { status: 'ok', detail: '' },
    market: [],
    collision: null,
    platform: 'linux',
  };
}

const pickerState = (byId) => Object.fromEntries(byId.get('companion-picker')._buttons
  .map((b) => [b.dataset.v, b.classList.contains('sel') && b.getAttribute('aria-checked') === 'true']));

function getJson(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
    }).on('error', reject);
  });
}

function post(port, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(data);
  });
}

// A running "app": desk host server on a free loopback port, optionally
// speaking the 1.2.3 control protocol (appVersion + onAppControl).
async function startFakeApp(t, { version, control } = {}) {
  const dataDir = tmpDir('app');
  const settings = { ...settingsStore.DEFAULTS };
  const host = new DeskHost({
    getSettings: () => settings,
    dataDir,
    getCompanionTab: () => require('../src/core/feed').companionTab('idle', '', 0),
    log: () => {},
    appVersion: version,
    onAppControl: control,
  });
  const r = await host.listen(0, '127.0.0.1');
  assert.ok(r.ok, r.error);
  t.after(() => host.dispose());
  return { host, port: host.server.address().port };
}

// ======================= Item 1: companion survives =======================

test('item 1: a launch never rewrites an existing settings file', () => {
  // Compact JSON on purpose: any re-save by the launch path would
  // reformat it (2-space indent), so "bytes unchanged" proves no write.
  // 1.2.2 re-saved on every launch, which is how a copy that should
  // have stepped aside could write its own values over the user's.
  const dir = tmpDir('launch');
  const file = path.join(dir, 'settings.json');
  const original = JSON.stringify({ ...settingsStore.DEFAULTS, companion: 'moon' });
  fs.writeFileSync(file, original);
  const { settings, wrote } = settingsStore.loadForLaunch(dir);
  assert.strictEqual(settings.companion, 'moon');
  assert.strictEqual(wrote, false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), original, 'launch must not write the file');

  // First run still writes defaults, so the file is discoverable.
  const fresh = tmpDir('first');
  const first = settingsStore.loadForLaunch(fresh);
  assert.strictEqual(first.wrote, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(fresh, 'settings.json'), 'utf8')).companion, 'flux');
});

test('item 1: main.js startup reads before it writes, and only after the instance check', () => {
  const main = read('src/main.js');
  const ready = main.slice(main.indexOf('app.whenReady().then('));
  const check = ready.indexOf('startupInstanceCheck(');
  const load = ready.indexOf('settingsStore.loadForLaunch(settingsDir)');
  assert.ok(check > 0 && load > check, 'instance check must come before the launch load');
  // 1.2.2 had `persist(); // write defaults on first run` here, one save per launch.
  assert.ok(!/\bpersist\(\)/.test(ready.slice(0, ready.indexOf('deskhost = new DeskHost'))),
    'no persist() on the launch path');
});

test('item 1: the window draws the picker FROM settings and never sends a companion on its own', async () => {
  const s = { ...settingsStore.DEFAULTS, companion: 'moon' };
  const { byId, sent, push } = await runRenderer(snapshotFor(s));
  assert.deepStrictEqual(pickerState(byId), { flux: false, dip: false, moon: true });
  push(snapshotFor(s)); push(snapshotFor(s)); // the 1 s refresh ticks
  assert.deepStrictEqual(sent.filter((u) => 'companion' in u), [], 'no companion pushed without a click');
  // A click is the one way a companion value leaves the window.
  byId.get('companion-picker')._buttons.find((b) => b.dataset.v === 'dip').dispatch('click');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sent)), [{ companion: 'dip' }]); // vm realm -> plain
});

test('item 1 acceptance: set Moon, quit, relaunch: file, /state and window all say Moon', async (t) => {
  const dir = tmpDir('accept');
  // Session 1: first launch, the user picks Moon (main.js updateSettings path).
  let s = settingsStore.loadForLaunch(dir).settings;
  s = settingsStore.applyUpdate(s, { companion: 'moon' }).settings;
  settingsStore.save(dir, s);
  // Quit. Session 2: relaunch.
  const relaunched = settingsStore.loadForLaunch(dir).settings;
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).companion, 'moon', 'file');

  const feed = new Feed(() => ({
    override: relaunched.override, sleepRule: false, foregroundApp: null, companion: relaunched.companion,
  }));
  t.after(() => feed.dispose());
  const host = new DeskHost({
    getSettings: () => relaunched, dataDir: tmpDir('acc-data'),
    getCompanionTab: () => feed.snapshot(), log: () => {},
  });
  t.after(() => host.dispose());
  await host.listen(0, '127.0.0.1');
  const { json } = await getJson(host.server.address().port, '/state');
  const tab = json.tabs.find((x) => x.id === 'companion');
  assert.strictEqual(tab.companion, 'moon', '/state feed');

  const { byId } = await runRenderer(snapshotFor(relaunched, { tab }));
  assert.deepStrictEqual(pickerState(byId), { flux: false, dip: false, moon: true }, 'window picker');
  // Since 1.4.0 (design pass B1) the chip says WHO only; the state is
  // the headline's job.
  assert.match(byId.get('chip-companion').textContent, /^moon$/i, 'window chip');
});

// ======================= Item 2: Moon renders =======================

test('item 2: choosing Moon un-hides the inline SVG (and hides Flux); back again', async () => {
  const flux = { ...settingsStore.DEFAULTS, companion: 'flux' };
  const moon = { ...flux, companion: 'moon' };
  const { byId, push } = await runRenderer(snapshotFor(moon));
  const art = byId.get('moon-art');
  const img = byId.get('flux-img');
  assert.ok(art instanceof FakeSvgEl, 'moon-art is an SVG element in the markup');
  // 1.2.2 set art.hidden = false: on SVG that leaves the attribute in place.
  assert.strictEqual(art.hasAttribute('hidden'), false, 'Moon art must be visible');
  assert.strictEqual(img.hasAttribute('hidden'), true, 'Flux image hidden while Moon shows');
  push(snapshotFor(flux));
  assert.strictEqual(art.hasAttribute('hidden'), true);
  assert.strictEqual(img.hasAttribute('hidden'), false);
  push(snapshotFor({ ...flux, companion: 'dip' }));
  assert.ok(img.src.endsWith('flux/dip-idle.png'));
  assert.strictEqual(art.hasAttribute('hidden'), true);
});

test('item 2: the stylesheet lets an un-hidden Moon take real space', () => {
  const css = read('src/renderer/style.css');
  // [hidden] must win (that is what hides the art when it should be hidden)…
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  // …and once the attribute is gone the SVG has a real size, so the stage
  // cannot collapse to its padding as in the reference screenshot.
  const rule = css.match(/\.stage svg\s*\{([^}]*)\}/);
  assert.ok(rule, '.stage svg rule exists');
  assert.match(rule[1], /width:\s*[1-9]\d*px/);
  assert.match(rule[1], /height:\s*[1-9]\d*px/);
});

// =================== Item 3: one copy, any channel/version ===================

test('item 3: version compare and the start/focus/takeover/blocked decision', () => {
  assert.strictEqual(instance.compareVersions('1.2.10', '1.2.9'), 1);
  assert.strictEqual(instance.compareVersions('1.2.3', '1.2.3'), 0);
  assert.strictEqual(instance.compareVersions('1.2.2', '1.2.3'), -1);
  const ctl = (version) => ({ service: 'deskhub-companion', version, control: 1 });
  assert.deepStrictEqual(instance.decide(null, '1.2.3'), { action: 'start' });
  assert.deepStrictEqual(instance.decide({ service: 'something-else' }, '1.2.3'), { action: 'start' });
  assert.strictEqual(instance.decide(ctl('1.2.3'), '1.2.3').action, 'focus');
  assert.strictEqual(instance.decide(ctl('1.2.4'), '1.2.3').action, 'focus');
  assert.strictEqual(instance.decide(ctl('1.2.3'), '1.2.4').action, 'takeover');
  // A 1.2.2 copy: /health has no version and no control field.
  assert.deepStrictEqual(instance.decide({ ok: true, service: 'deskhub-companion', port: 8780, host: true }, '1.2.3'),
    { action: 'blocked', version: null });
});

test('item 3: /health advertises version + control; /app/control is loopback + header only', async (t) => {
  const calls = [];
  const { port } = await startFakeApp(t, { version: '1.2.3', control: (a) => calls.push(a) });
  const { json } = await getJson(port, '/health');
  assert.strictEqual(json.version, '1.2.3');
  assert.strictEqual(json.control, 1);
  // No header (what a web page could send without a preflight): refused.
  assert.strictEqual(await post(port, '/app/control', { action: 'handover' }), 404);
  assert.strictEqual(await post(port, '/app/control', { action: 'explode' }, { 'x-deskhub-control': '1' }), 400);
  assert.strictEqual(await post(port, '/app/control', { action: 'focus' }, { 'x-deskhub-control': '1' }), 200);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(calls, ['focus']);
  // A LAN peer with the header is still refused.
  assert.strictEqual(instance.isControlRequest({
    socket: { remoteAddress: '192.0.2.7' }, headers: { 'x-deskhub-control': '1' },
  }), false);
});

test('item 3 trace: second launch of the same version focuses the running copy', async (t) => {
  const calls = [];
  const { port } = await startFakeApp(t, { version: '1.2.3', control: (a) => calls.push(a) });
  const r = await instance.checkForRunningCopy({ ports: [port], myVersion: '1.2.3' });
  assert.strictEqual(r.action, 'focus');
  await new Promise((res) => setImmediate(res));
  assert.deepStrictEqual(calls, ['focus']);
});

test('item 3 trace: a newer copy takes over from an older 1.2.3+ copy, which exits', async (t) => {
  let app;
  app = await startFakeApp(t, { version: '1.2.3', control: (a) => { if (a === 'handover') app.host.close(); } });
  const r = await instance.checkForRunningCopy({ ports: [app.port], myVersion: '1.2.4' });
  assert.strictEqual(r.action, 'takeover');
  assert.strictEqual(await instance.probe(app.port), null, 'old copy has let go of the port');
});

test('item 3 trace: a pre-1.2.3 copy (the ROG scenario) blocks the start instead of a rival', async (t) => {
  // Shaped like 1.2.2: /health without version/control, no control route.
  const { port } = await startFakeApp(t, {});
  const r = await instance.checkForRunningCopy({ ports: [8, port], myVersion: '1.2.3' });
  assert.strictEqual(r.action, 'blocked');
  assert.strictEqual(r.port, port);
  assert.strictEqual(await post(port, '/app/control', { action: 'focus' }, { 'x-deskhub-control': '1' }), 404);
});

test('item 3: nothing on the port means start', async () => {
  const srv = http.createServer(); // grab a free port, then free it
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  assert.deepStrictEqual(await instance.checkForRunningCopy({ ports: [port], myVersion: '1.2.3' }), { action: 'start' });
});

test('item 3: main.js pins userData by name before taking the lock', () => {
  const main = read('src/main.js');
  const pin = main.indexOf("app.setPath('userData', path.join(app.getPath('appData'), 'DeskHub Companion'))");
  assert.ok(pin > 0 && pin < main.indexOf('app.requestSingleInstanceLock()'));
  assert.match(main, /appVersion: app\.getVersion\(\),\s*onAppControl,/);
  // A failed lock must not end the copy before the check: on Windows the
  // upgrade is "start the new zip while the old copy runs" and both share
  // the lock, so the new copy has to be able to take over and retry it.
  assert.ok(!/requestSingleInstanceLock\(\)\)\s*\{\s*app\.quit\(\);\s*process\.exit/.test(main),
    'no immediate exit on a failed lock');
  assert.match(main, /if \(r\.action === 'takeover' && !gotLock\)[\s\S]*?gotLock = app\.requestSingleInstanceLock\(\);/);
});

// ================= Item 4: discovery log persists, warning always shown =================

test('item 4: FileLog appends timestamped lines and rotates at its cap', () => {
  const dir = tmpDir('log');
  let t = Date.UTC(2026, 11, 18, 3, 0, 0);
  const log = new FileLog({ dir, name: 'discovery.log', maxBytes: 200, now: () => new Date(t += 1000) });
  log.write('[discovery] interface chosen: eth0 (192.0.2.10)');
  const first = fs.readFileSync(path.join(dir, 'discovery.log'), 'utf8');
  assert.match(first, /^2026-12-18T03:00:01\.000Z \[discovery\] interface chosen: eth0 \(192\.0\.2\.10\)\n$/);
  for (let i = 0; i < 20; i++) log.write(`[discovery] line ${i}`);
  const main = fs.readFileSync(path.join(dir, 'discovery.log'), 'utf8');
  const old = fs.readFileSync(path.join(dir, 'discovery.log.1'), 'utf8');
  assert.ok(main.length <= 200 + 60, 'main file stays near the cap');
  assert.ok(old.length >= 200, 'rotated file holds the older lines');
  assert.match(main, /line 19\n$/, 'newest line is in the main file');
  // An unwritable folder must not throw (logging never breaks the app).
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const origError = console.error;
  console.error = () => {};
  try {
    assert.doesNotThrow(() => new FileLog({ dir: blocker, name: 'x.log' }).write('hi'));
  } finally { console.error = origError; }
});

test('item 4: the advertiser logs its interface choice and self-check verdict; main sends them to the file', async () => {
  const { EventEmitter } = require('node:events');
  const { MdnsAdvertiser } = require('../src/core/mdns');
  const dir = tmpDir('disc');
  const file = new FileLog({ dir, name: 'discovery.log' });
  const browser = new EventEmitter(); browser.stop = () => {};
  const adv = new MdnsAdvertiser({
    platform: 'linux', // the bonjour-service path, also when run on a Mac
    log: (m) => file.write(m),
    selfCheckMs: 30,
    interfaces: { eth0: [{ family: 'IPv4', address: '192.0.2.10', netmask: '255.255.255.0', internal: false }] },
    bonjour: () => ({ publish: () => ({}), destroy: () => {}, find: () => browser }),
  });
  adv.start(8780, '1.2.3');
  await new Promise((r) => setTimeout(r, 70));
  adv.stop();
  const text = fs.readFileSync(path.join(dir, 'discovery.log'), 'utf8');
  assert.match(text, /Z \[discovery\] interface chosen: eth0 \(192\.0\.2\.10\)/);
  assert.match(text, /Z \[discovery\] self-check FAILED/);
  // The app wires the advertiser to the file logger, not console only.
  const main = read('src/main.js');
  assert.match(main, /new FileLog\(\{ dir: path\.join\(settingsDir, 'logs'\), name: 'discovery\.log' \}\)/);
  assert.match(main, /new MdnsAdvertiser\(\{\s*log: logDiscovery,/);
});

test('item 4: the "Discovery problem" line shows in mirror mode too', async () => {
  const s = { ...settingsStore.DEFAULTS, mirrorHost: 'deskhub-host.example' };
  const problem = { status: 'problem', detail: 'own announcement not visible on this network after 8s' };
  const { byId } = await runRenderer(snapshotFor(s, {
    discovery: problem,
    mirror: { status: 'connected', host: s.mirrorHost, port: 8780, companion: { state: 'idle', detail: '', forValue: '1m' } },
  }));
  const warn = byId.get('discovery-warn');
  assert.strictEqual(warn.hidden, false, '1.2.2 suppressed this in mirror mode');
  assert.match(warn.textContent, /^Discovery problem — own announcement not visible/);
});

// ===================== Item 5: mirror-clear =====================

test('item 5: an explicitly empty mirror host turns mirroring off; invalid is still rejected', () => {
  const on = settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, { mirrorHost: 'deskhub-host.example' }).settings;
  assert.strictEqual(on.mirrorHost, 'deskhub-host.example');
  for (const cleared of ['', '   ', null]) {
    const r = settingsStore.applyUpdate(on, { mirrorHost: cleared });
    assert.strictEqual(r.settings.mirrorHost, '', `clearing with ${JSON.stringify(cleared)}`);
    assert.deepStrictEqual(r.errors, []);
  }
  const bad = settingsStore.applyUpdate(on, { mirrorHost: 'two words' });
  assert.strictEqual(bad.settings.mirrorHost, 'deskhub-host.example', 'invalid keeps the old host');
  assert.strictEqual(bad.errors.length, 1);
  const badType = settingsStore.applyUpdate(on, { mirrorHost: 42 });
  assert.strictEqual(badType.settings.mirrorHost, 'deskhub-host.example');
  assert.strictEqual(badType.errors.length, 1);
});

test('item 5: cleared mirror survives a save/load round trip and has no collision', () => {
  const dir = tmpDir('mirror');
  let s = settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, { mirrorHost: '127.0.0.1' }).settings;
  assert.ok(settingsStore.mirrorCollision(s), 'loopback on the same port collides');
  s = settingsStore.applyUpdate(s, { mirrorHost: '' }).settings;
  settingsStore.save(dir, s);
  const back = settingsStore.load(dir);
  assert.strictEqual(back.mirrorHost, '');
  assert.strictEqual(settingsStore.mirrorCollision(back), null);
  // main.js stops polling when the host is cleared.
  assert.match(read('src/main.js'), /if \(!next\.mirrorHost && mirror\.connected\) mirror\.disconnect\(\);/);
});
