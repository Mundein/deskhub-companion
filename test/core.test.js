'use strict';
// Unit tests for the Electron-free core: state priority, the Busy ->
// building mapping, the sleep clock rule, FOR formatting/reset, the
// mirror parser, settings validation, and the live HTTP feed.
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { decideState, formatDuration, StateClock, Feed, WIRE_STATES } = require('../src/core/feed');
const { parseCompanion } = require('../src/core/mirror');
const settings = require('../src/core/settings');

const noon = new Date(2026, 11, 17, 12, 0, 0);
const night = new Date(2026, 11, 17, 23, 30, 0);
const early = new Date(2026, 11, 18, 5, 59, 0);
const six = new Date(2026, 11, 18, 6, 0, 0);

test('priority: override beats sleep rule beats idle default', () => {
  const base = { sleepRule: true, foregroundApp: 'Code' };
  assert.deepStrictEqual(decideState({ ...base, override: 'auto', now: noon }), { state: 'idle', detail: 'Code' });
  assert.strictEqual(decideState({ ...base, override: 'auto', now: night }).state, 'sleep');
  assert.strictEqual(decideState({ ...base, override: 'auto', now: early }).state, 'sleep');
  assert.strictEqual(decideState({ ...base, override: 'auto', now: six }).state, 'idle');
  assert.strictEqual(decideState({ ...base, override: 'idle', now: night }).state, 'idle');
  assert.deepStrictEqual(decideState({ ...base, override: 'music', now: night }), { state: 'music', detail: 'Code' });
  assert.strictEqual(decideState({ ...base, sleepRule: false, override: 'auto', now: night }).state, 'idle');
});

test('Busy maps to the wire state "building"', () => {
  assert.strictEqual(decideState({ override: 'busy', sleepRule: true, foregroundApp: 'x', now: night }).state, 'building');
});

test('unknown foreground app gives an empty detail, not a guess', () => {
  assert.strictEqual(decideState({ override: 'auto', sleepRule: false, foregroundApp: null, now: noon }).detail, '');
});

test('every produced state is in the firmware set', () => {
  for (const override of settings.OVERRIDE_CHOICES) {
    for (const now of [noon, night]) {
      assert.ok(WIRE_STATES.includes(decideState({ override, sleepRule: true, foregroundApp: 'a', now }).state));
    }
  }
});

test('FOR formatting matches the host (_fmt_dur)', () => {
  assert.strictEqual(formatDuration(0), '0m');
  assert.strictEqual(formatDuration(59), '0m');
  assert.strictEqual(formatDuration(13 * 60), '13m');
  assert.strictEqual(formatDuration(3600 + 5 * 60), '1h 05m');
  assert.strictEqual(formatDuration(-4), '0m');
});

test('state clock resets on state change only', () => {
  const c = new StateClock();
  assert.strictEqual(c.observe('idle', 0), 0);
  assert.strictEqual(c.observe('idle', 60000), 60);
  assert.strictEqual(c.observe('music', 61000), 0);
  assert.strictEqual(c.observe('music', 121000), 60);
});

test('mirror parser finds the companion tab among others', () => {
  const payload = { tabs: [
    { id: 'home', type: 'cards', cards: [] },
    { id: 'companion', title: 'Companion', type: 'companion', cards: [
      { label: 'STATE', value: 'printing', sub: 'Ender-3 V3 KE · 42%' },
      { label: 'FOR', value: '1h 05m', sub: 'in this state' }] },
  ] };
  const c = parseCompanion(payload);
  assert.strictEqual(c.ok, true);
  assert.strictEqual(c.state, 'printing');
  assert.strictEqual(c.detail, 'Ender-3 V3 KE · 42%');
  assert.strictEqual(c.forValue, '1h 05m');
  assert.strictEqual(c.knownState, true);
  assert.strictEqual(parseCompanion({ tabs: [] }).ok, false);
  assert.strictEqual(parseCompanion(null).ok, false);
});

test('settings: defaults, validation, round trip, collision', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhc-'));
  const s0 = settings.load(dir);
  assert.deepStrictEqual(s0, { ...settings.DEFAULTS });
  const { settings: s1, errors } = settings.applyUpdate(s0,
    { mirrorHost: ' http://10.0.0.5:8780/state ', feedPort: '99999', override: 'busy' });
  assert.strictEqual(s1.mirrorHost, '10.0.0.5');
  assert.strictEqual(s1.feedPort, 8780); // rejected, kept
  assert.strictEqual(s1.override, 'busy');
  assert.strictEqual(errors.length, 1);
  settings.save(dir, s1);
  assert.deepStrictEqual(settings.load(dir), s1);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{not json');
  assert.deepStrictEqual(settings.load(dir), { ...settings.DEFAULTS });
  assert.strictEqual(settings.mirrorCollision({ ...s0, mirrorHost: '192.0.2.1' }), null);
  assert.ok(settings.mirrorCollision({ ...s0, mirrorHost: '127.0.0.1' }));
  assert.strictEqual(settings.mirrorCollision({ ...s0, mirrorHost: 'localhost', feedPort: 8781 }), null);
});

test('feed HTTP server serves /state and /health; reports a busy port', async () => {
  const feed = new Feed(() => ({ override: 'busy', sleepRule: false, foregroundApp: 'Test' }));
  const r = await feed.listen(0, '127.0.0.1'); // port 0 = any free port
  assert.ok(r.ok);
  const port = feed.server.address().port;
  const state = await (await fetch(`http://127.0.0.1:${port}/state`)).json();
  assert.strictEqual(state.tabs.length, 1);
  assert.strictEqual(state.tabs[0].type, 'companion');
  assert.strictEqual(state.tabs[0].cards[0].value, 'building');
  assert.strictEqual(state.tabs[0].cards[1].label, 'FOR');
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.strictEqual(health.ok, true);
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/nope`)).status, 404);

  const other = new Feed(() => ({ override: 'auto', sleepRule: false, foregroundApp: null }));
  const clash = await other.listen(port, '127.0.0.1');
  assert.strictEqual(clash.ok, false);
  assert.match(clash.error, /already in use/);
  await other.dispose();
  await feed.dispose();
});

test('companion selection: default flux, validated, carried in the tab', () => {
  const s0 = { ...settings.DEFAULTS };
  assert.strictEqual(s0.companion, 'flux');
  const ok = settings.applyUpdate(s0, { companion: 'dip' });
  assert.deepStrictEqual(ok.errors, []);
  assert.strictEqual(ok.settings.companion, 'dip');
  const bad = settings.applyUpdate(s0, { companion: 'banana' });
  assert.strictEqual(bad.settings.companion, 'flux');
  assert.ok(bad.errors.length > 0);
  // The wire field: companionTab carries the id; absent means flux.
  const { companionTab } = require('../src/core/feed');
  assert.strictEqual(companionTab('idle', '', 0).companion, 'flux');
  assert.strictEqual(companionTab('idle', '', 0, 'moon').companion, 'moon');
  // A Feed built with a companion input serves it in its snapshot.
  const feed = new Feed(() => ({
    override: 'auto', sleepRule: false, foregroundApp: null, companion: 'dip',
  }));
  assert.strictEqual(feed.snapshot().companion, 'dip');
  feed.dispose();
  // The mirror parser surfaces the field when a host sends it.
  const parsed = parseCompanion({
    tabs: [{ type: 'companion', companion: 'moon', cards: [{ value: 'idle', sub: '' }] }],
  });
  assert.strictEqual(parsed.companion, 'moon');
});

test('updates settings (v1.4.0): only autoCheck; a feed address is refused and a stored one dropped', () => {
  const s0 = { ...settings.DEFAULTS };
  assert.deepStrictEqual(s0.updates, { autoCheck: true });
  assert.strictEqual(settings.DEFAULT_FEED_URL, undefined, 'no feed address lives in settings');
  const tried = settings.applyUpdate(s0, { updates: { feedUrl: 'https://example.invalid/updates' } });
  assert.ok(tried.errors.length > 0, 'refused, with a reason');
  assert.deepStrictEqual(tried.settings.updates, { autoCheck: true });
  const off = settings.applyUpdate(s0, { updates: { autoCheck: false } });
  assert.strictEqual(off.settings.updates.autoCheck, false);
  // An upgrade from 1.3.x carries a stored override: it is ignored.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-set-'));
  fs.writeFileSync(path.join(dir, 'settings.json'),
    JSON.stringify({ updates: { feedUrl: 'http://192.0.2.5:8890/updates', autoCheck: false } }));
  assert.deepStrictEqual(settings.load(dir).updates, { autoCheck: false });
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-set-'));
  fs.writeFileSync(path.join(dir2, 'settings.json'), JSON.stringify({ override: 'music' }));
  assert.deepStrictEqual(settings.load(dir2).updates, { autoCheck: true });
});

test('mDNS service definition pins the discovery contract', () => {
  const { serviceDefinition, SERVICE_TYPE, SERVICE_NAME } = require('../src/core/mdns');
  assert.strictEqual(SERVICE_TYPE, 'deskhub');
  assert.strictEqual(SERVICE_NAME, 'DeskHub Companion');
  assert.deepStrictEqual(serviceDefinition({ port: 8780, version: '1.2.0' }), {
    name: 'DeskHub Companion',
    type: 'deskhub',
    port: 8780,
    txt: { app: 'deskhub-companion', role: 'host', version: '1.2.0', path: '/state' },
  });
});

test('mDNS interface pick: Tailscale/link-local excluded, LAN wins', () => {
  const { pickLanInterface } = require('../src/core/mdns');
  // A multi-adapter Windows machine, ROG-shaped: a Tailscale address
  // (CGNAT range), a self-assigned link-local, a leftover virtual
  // adapter, and the real WiFi LAN whose subnet holds the gateway.
  const rog = {
    Tailscale: [{ address: '100.101.12.34', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.20.80.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    Ethernet: [{ address: '169.254.4.9', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    WiFi: [{ address: '10.0.0.50', netmask: '255.255.255.0', family: 'IPv4', internal: false, gateway: '10.0.0.1' }],
    Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    WiFi6: [{ address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false }],
  };
  assert.deepStrictEqual(pickLanInterface(rog), { name: 'WiFi', address: '10.0.0.50' });
});

test('mDNS interface pick: gateway-subnet preference beats order, fallback is first usable', () => {
  const { pickLanInterface } = require('../src/core/mdns');
  // The virtual adapter enumerates first, but only the LAN adapter's
  // subnet contains the gateway — the gateway test must win.
  const withGateway = {
    'vEthernet (WSL)': [{ address: '172.20.80.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    WiFi: [{ address: '10.0.0.50', netmask: '255.255.255.0', family: 'IPv4', internal: false, gateway: '10.0.0.1' }],
  };
  assert.strictEqual(pickLanInterface(withGateway).address, '10.0.0.50');
  // No gateway reported anywhere (the common Node case): the first
  // usable candidate wins, and excluded ranges never do.
  const noGateway = {
    Tailscale: [{ address: '100.64.0.1', netmask: '255.192.0.0', family: 'IPv4', internal: false }],
    WiFi: [{ address: '10.0.0.50', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  assert.strictEqual(pickLanInterface(noGateway).address, '10.0.0.50');
  // Nothing usable at all -> null (the advertiser then falls back to
  // the OS default rather than crashing).
  const noneUsable = {
    Tailscale: [{ address: '100.101.12.34', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
    Ethernet: [{ address: '169.254.4.9', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  };
  assert.strictEqual(pickLanInterface(noneUsable), null);
  assert.strictEqual(pickLanInterface({}), null);
  assert.strictEqual(pickLanInterface(null), null);
});

test('mDNS self-check: only this app\'s own announcement counts', () => {
  const { isOwnAnnouncement } = require('../src/core/mdns');
  const mine = {
    name: 'DeskHub Companion', port: 8780,
    txt: { app: 'deskhub-companion', role: 'host' },
    addresses: ['10.0.0.50', '100.101.12.34'],
  };
  assert.strictEqual(isOwnAnnouncement(mine, { port: 8780, address: '10.0.0.50' }), true);
  // A sighting without address info still counts on name+port+txt.
  const noAddrs = { ...mine, addresses: [] };
  assert.strictEqual(isOwnAnnouncement(noAddrs, { port: 8780, address: '10.0.0.50' }), true);
  // Someone else's DeskHub Companion (a bench copy): its addresses do
  // not include ours, so it must not pass our self-check for us.
  const bench = { ...mine, addresses: ['10.0.0.175'] };
  assert.strictEqual(isOwnAnnouncement(bench, { port: 8780, address: '10.0.0.50' }), false);
  // Wrong port or wrong TXT marker: not ours.
  assert.strictEqual(isOwnAnnouncement({ ...mine, port: 8782 }, { port: 8780, address: null }), false);
  assert.strictEqual(isOwnAnnouncement({ ...mine, txt: { app: 'other' } }, { port: 8780, address: null }), false);
  assert.strictEqual(isOwnAnnouncement(null, { port: 8780, address: null }), false);
});

test('mDNS self-check: visible announcement reads ok, invisible reads problem', async () => {
  const { EventEmitter } = require('node:events');
  const { MdnsAdvertiser } = require('../src/core/mdns');
  const fakeAdvertiser = (browser) => {
    const logs = [];
    const adv = new MdnsAdvertiser({
      platform: 'linux', // the bonjour-service path, also when run on a Mac
      log: (m) => logs.push(m),
      selfCheckMs: 40,
      bonjour: () => ({
        publish: () => ({}),
        destroy: () => {},
        find: () => browser,
      }),
    });
    return { adv, logs };
  };

  // Our own announcement comes back: status ok.
  const b1 = new EventEmitter(); b1.stop = () => {};
  const seen = fakeAdvertiser(b1);
  seen.adv.start(8780, '1.2.2');
  b1.emit('up', {
    name: 'DeskHub Companion', port: 8780,
    txt: { app: 'deskhub-companion' }, addresses: [],
  });
  assert.strictEqual(seen.adv.discoveryStatus().status, 'ok');
  seen.adv.stop();

  // Nothing comes back inside the window: status problem, and the
  // failure is in the log in words — this class must never be silent.
  const b2 = new EventEmitter(); b2.stop = () => {};
  const unseen = fakeAdvertiser(b2);
  unseen.adv.start(8780, '1.2.2');
  assert.strictEqual(unseen.adv.discoveryStatus().status, 'checking');
  await new Promise((r) => setTimeout(r, 90));
  const st = unseen.adv.discoveryStatus();
  assert.strictEqual(st.status, 'problem');
  assert.match(st.detail, /not visible/);
  assert.ok(unseen.logs.some((l) => l.includes('self-check FAILED')), 'failure is logged, not silent');
  unseen.adv.stop();
});

test('mDNS advertised addresses: pinned to the picked interface only', () => {
  const { pinAddressRecords } = require('../src/core/mdns');
  // A Docker-host-shaped announcement before the pin: the LAN address
  // plus a Docker bridge gateway and a Tailscale address, and IPv6
  // addresses from two different interfaces. This is the record set
  // that wedged board #1 on 172.18.0.1 during the 2026-12-18 OTA
  // proof: the board took the bridge address and retried a dead
  // endpoint while the app claimed it advertised the LAN address.
  const host = 'own-pc.local';
  const records = [
    { name: '_deskhub._tcp.local', type: 'PTR', data: 'DeskHub Companion._deskhub._tcp.local' },
    { name: 'DeskHub Companion._deskhub._tcp.local', type: 'SRV', data: { port: 8782, target: host } },
    { name: 'DeskHub Companion._deskhub._tcp.local', type: 'TXT', data: { app: 'deskhub-companion' } },
    { name: host, type: 'A', data: '10.0.0.5' },
    { name: host, type: 'A', data: '172.18.0.1' },
    { name: host, type: 'A', data: '100.101.12.34' },
    { name: host, type: 'AAAA', data: 'fe80::1111' },
    { name: host, type: 'AAAA', data: 'fd00::2222' },
  ];
  const interfaces = {
    Ethernet: [
      { address: '10.0.0.5', family: 'IPv4', internal: false },
      { address: 'fe80::1111', family: 'IPv6', internal: false },
    ],
    docker0: [
      { address: '172.18.0.1', family: 'IPv4', internal: false },
      { address: 'fd00::2222', family: 'IPv6', internal: false },
    ],
    tailscale0: [{ address: '100.101.12.34', family: 'IPv4', internal: false }],
  };
  const pinned = pinAddressRecords(records, { name: 'Ethernet', address: '10.0.0.5' }, interfaces);
  assert.deepStrictEqual(pinned.filter((r) => r.type === 'A').map((r) => r.data), ['10.0.0.5']);
  assert.deepStrictEqual(pinned.filter((r) => r.type === 'AAAA').map((r) => r.data), ['fe80::1111']);
  // Non-address records pass through untouched.
  assert.strictEqual(pinned.filter((r) => r.type !== 'A' && r.type !== 'AAAA').length, 3);
  // No picked interface: the list is returned as-is (same reference).
  assert.strictEqual(pinAddressRecords(records, null, interfaces), records);
  assert.strictEqual(pinAddressRecords(records, { name: 'Ethernet', address: null }, interfaces), records);
});

test('mDNS advertiser: published service announces only the picked interface address', () => {
  const { EventEmitter } = require('node:events');
  const { MdnsAdvertiser } = require('../src/core/mdns');
  // The fake service mimics bonjour-service: records() enumerates
  // every interface on the host. The advertiser must pin what the
  // service will announce down to the picked LAN address alone.
  const rawRecords = [
    { name: 'host.local', type: 'A', data: '10.0.0.5' },
    { name: 'host.local', type: 'A', data: '172.18.0.1' },
    { name: 'host.local', type: 'A', data: '100.101.12.34' },
    { name: '_deskhub._tcp.local', type: 'PTR', data: 'DeskHub Companion._deskhub._tcp.local' },
  ];
  const service = { records: () => rawRecords.map((r) => ({ ...r })) };
  const browser = new EventEmitter(); browser.stop = () => {};
  const adv = new MdnsAdvertiser({
    platform: 'linux',
    log: () => {},
    selfCheckMs: 20,
    interfaces: {
      docker0: [{ address: '172.18.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
      Ethernet: [{ address: '10.0.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false, gateway: '10.0.0.1' }],
      tailscale0: [{ address: '100.101.12.34', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
    },
    bonjour: () => ({
      publish: () => service,
      destroy: () => {},
      find: () => browser,
    }),
  });
  adv.start(8782, '1.4.1');
  const announced = service.records();
  assert.deepStrictEqual(announced.filter((r) => r.type === 'A').map((r) => r.data), ['10.0.0.5']);
  adv.stop();
});

// --- A busy port 5353 (v1.4.2) ---
// These two use the REAL bonjour-service against a real socket already
// holding port 5353 on the LAN address, as the OS responder does on
// macOS. v1.4.1 died there: the failed bind came back as an 'error'
// event nobody listened for. An uncaught exception fails this whole
// file under node --test, so simply surviving is itself an assertion.

// Hold 5353 on the LAN address. Resolves null when this host cannot
// simulate it (no LAN address, or the bind is refused).
async function holdMdnsPort(socketOpts) {
  const dgram = require('node:dgram');
  const { pickLanInterface } = require('../src/core/mdns');
  const picked = pickLanInterface(os.networkInterfaces());
  if (!picked) return null;
  const socket = dgram.createSocket({ type: 'udp4', ...socketOpts });
  const bound = await new Promise((resolve) => {
    socket.once('error', () => resolve(false));
    socket.bind(5353, picked.address, () => resolve(true));
  });
  if (bound) return socket;
  try { socket.close(); } catch { /* never opened */ }
  return null;
}

test('mDNS busy port: a responder that shares 5353 does not stop the advertiser', async () => {
  const { MdnsAdvertiser } = require('../src/core/mdns');
  const blocker = await holdMdnsPort({ reuseAddr: true });
  if (!blocker) return; // cannot be simulated on this host
  const logs = [];
  const adv = new MdnsAdvertiser({ platform: 'linux', log: (m) => logs.push(m), selfCheckMs: 300 });
  try {
    assert.strictEqual(adv.start(8782, '1.4.2').ok, true);
    await new Promise((r) => setTimeout(r, 800));
    assert.deepStrictEqual(logs.filter((l) => l.includes('mdns error')), []);
    assert.strictEqual(adv.advertisedPort, 8782, 'still running');
  } finally {
    adv.stop();
    blocker.close();
  }
});

test('mDNS busy port: an exclusive holder of 5353 degrades discovery, never kills the app', async () => {
  const { MdnsAdvertiser } = require('../src/core/mdns');
  const blocker = await holdMdnsPort({});
  if (!blocker) return; // cannot be simulated on this host
  const logs = [];
  const adv = new MdnsAdvertiser({ platform: 'linux', log: (m) => logs.push(m), selfCheckMs: 300 });
  try {
    assert.doesNotThrow(() => adv.start(8782, '1.4.2'));
    // Reaching the end of this wait is the point: see the note above.
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual(adv.discoveryStatus().status, 'problem');
    assert.ok(logs.some((l) => l.includes('[discovery] mdns error:')), 'the lost bind is logged');
  } finally {
    adv.stop();
    blocker.close();
  }
});

test('updater state machine (v1.4.0): baked source, downloaded via a fake backend, silent install', async () => {
  const { EventEmitter } = require('node:events');
  const { Updater } = require('../src/updater');
  const backend = new EventEmitter();
  const installs = [];
  backend.setFeedURL = () => { throw new Error('the source is baked; setFeedURL must not be called'); };
  backend.checkForUpdates = async () => {
    backend.emit('update-available', { version: '9.9.9' });
    backend.emit('update-downloaded', { version: '9.9.9' });
  };
  backend.quitAndInstall = (...args) => { installs.push(args); };
  const up = new Updater({
    getConfig: () => ({ autoCheck: false }), currentVersion: '1.4.0', isPackaged: true,
    log: () => {}, backend,
  });
  up.configure();
  assert.strictEqual(up.state.status, 'idle');
  await up.checkNow();
  assert.strictEqual(up.state.status, 'downloaded');
  assert.strictEqual(up.state.newVersion, '9.9.9');
  assert.strictEqual(up.quitAndInstall(), true);
  assert.deepStrictEqual(installs, [[true, true]]);
  up.dispose();
});

test('market list: catalog data intact, statuses in app terms', () => {
  const { marketList, catalog } = require('../src/core/market');
  assert.strictEqual(catalog().length, 6);
  const bare = marketList({ ...settings.DEFAULTS });
  const byId = Object.fromEntries(bare.map((e) => [e.id, e]));
  assert.strictEqual(byId.weather.status, 'Not set up yet');
  assert.strictEqual(byId.photos.status, 'Ready');
  assert.strictEqual(byId.hello.status, 'Not part of this app');
  assert.strictEqual(byId.hello.builtIn, false);
  const set = settings.applyUpdate({ ...settings.DEFAULTS }, {
    host: {
      weather: { latitude: 34.1, longitude: -118.4 },
      spotify: { clientId: 'abc' },
      shortcuts: { items: [{ name: 'Mail', kind: 'url', target: 'https://example.com' }] },
    },
  }).settings;
  const after = Object.fromEntries(marketList(set).map((e) => [e.id, e]));
  assert.strictEqual(after.weather.status, 'Ready');
  assert.strictEqual(after.spotify.status, 'Ready');
  assert.strictEqual(after.shortcuts.status, 'Ready');
});
