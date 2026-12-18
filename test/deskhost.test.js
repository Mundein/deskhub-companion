'use strict';
// Route tests for the DeskHost server: the /state envelope and tab
// order, the fixed endpoints the board polls (photos, firmware,
// catalog), the action dispatch, and the board's shortcut tap surface.
// Everything runs against a temp data dir with empty host settings —
// no network, no real launches (the opener is stubbed).
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DeskHost } = require('../src/core/deskhost');
const settingsStore = require('../src/core/settings');
const { companionTab } = require('../src/core/feed');

function makeHost(t, hostUpdate, runShortcut) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-host-'));
  let settings = { ...settingsStore.DEFAULTS };
  if (hostUpdate) {
    settings = settingsStore.applyUpdate(settings, { host: hostUpdate }).settings;
  }
  const host = new DeskHost({
    getSettings: () => settings,
    dataDir,
    getCompanionTab: () => companionTab('idle', 'test', 0),
    runShortcut: runShortcut || (() => { throw new Error('must not launch'); }),
    log: () => {},
  });
  t.after(() => host.dispose());
  return { host, dataDir };
}

async function serve(t, host) {
  const r = await host.listen(0, '127.0.0.1');
  assert.ok(r.ok, r.error);
  return host.server.address().port;
}

test('/state envelope: pluginhost order, companion last, ts + alerts', async (t) => {
  const { host } = makeHost(t);
  const port = await serve(t, host);
  const res = await fetch(`http://127.0.0.1:${port}/state`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.deepStrictEqual(Object.keys(body).sort(), ['alerts', 'tabs', 'ts']);
  assert.deepStrictEqual(body.alerts, []);
  assert.strictEqual(typeof body.ts, 'number');
  assert.deepStrictEqual(
    body.tabs.map((x) => x.id),
    ['weather', 'calendar', 'photos', 'shortcuts', 'music', 'companion']);
  // Empty-install shapes: weather asks for a location, calendar is
  // unavailable, music is not configured.
  assert.strictEqual(body.tabs[0].cards[0].sub, 'set your location in setup');
  assert.strictEqual(body.tabs[1].cards[0].sub, 'unavailable');
  assert.strictEqual(body.tabs[4].configured, false);
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.host, true);
});

test('fixed endpoints the board polls answer in the production shapes', async (t) => {
  const { host } = makeHost(t);
  const port = await serve(t, host);
  const base = `http://127.0.0.1:${port}`;

  const photo = await fetch(`${base}/idle/photo.jpg`);
  assert.strictEqual(photo.status, 404);
  assert.deepStrictEqual(await photo.json(), { error: 'no photos' });

  const map = await fetch(`${base}/idle/photo.jpg?src=map&accent=cyan`);
  assert.strictEqual(map.status, 404);

  const info = await fetch(`${base}/firmware/info`);
  assert.strictEqual(info.status, 404);
  assert.deepStrictEqual(await info.json(), { error: 'no firmware staged' });

  const catalog = await (await fetch(`${base}/firmware/catalog?offset=0&limit=5`)).json();
  assert.deepStrictEqual(catalog, { staged: null, versions: [], total: 0, offset: 0 });
  const catalogBare = await (await fetch(`${base}/firmware/catalog`)).json();
  assert.deepStrictEqual(catalogBare, { staged: null, versions: [] });

  const plugins = await (await fetch(`${base}/plugins`)).json();
  assert.deepStrictEqual(plugins.plugins.map((p) => p.id),
    ['weather', 'calendar', 'photos', 'shortcuts', 'spotify']);
  assert.ok(plugins.plugins.every((p) => p.enabled && p.version && p.blurb));

  const themes = await (await fetch(`${base}/themes`)).json();
  assert.deepStrictEqual(themes, { themes: [], current: null, catalogs: {} });

  const probe = await fetch(`${base}/p18/probe`, { method: 'POST', body: '{"probe":1}' });
  assert.strictEqual(probe.status, 200);
  assert.deepStrictEqual(await probe.json(), { ok: true });

  const missing = await fetch(`${base}/nope`);
  assert.strictEqual(missing.status, 404);
});

test('photos placed in the data dir are served on the frame surface', async (t) => {
  const { host, dataDir } = makeHost(t);
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02]);
  fs.writeFileSync(path.join(dataDir, 'photos', 'one.jpg'), bytes);
  const port = await serve(t, host);
  const res = await fetch(`http://127.0.0.1:${port}/idle/photo.jpg`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('x-photo-name'), 'one.jpg');
  assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), bytes);

  // ?src=map falls back to the photo (production semantics).
  const mapRes = await fetch(`http://127.0.0.1:${port}/idle/photo.jpg?src=map&accent=cyan`);
  assert.strictEqual(mapRes.status, 200);
  assert.deepStrictEqual(Buffer.from(await mapRes.arrayBuffer()), bytes);
  const named = await fetch(`http://127.0.0.1:${port}/plugin/photos/file/one.jpg`);
  assert.strictEqual(named.status, 200);
  const walk = await fetch(`http://127.0.0.1:${port}/plugin/photos/file/..%2Fsettings.json`);
  assert.strictEqual(walk.status, 404);
});

test('/action dispatch follows the pluginhost route_action semantics', async (t) => {
  const { host } = makeHost(t);
  const port = await serve(t, host);
  const post = (body) => fetch(`http://127.0.0.1:${port}/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const unknown = await post({ plugin: 'nope', action: 'x', args: {} });
  assert.strictEqual(unknown.status, 404);
  assert.match((await unknown.json()).error, /unknown or disabled plugin/);

  const noActions = await post({ plugin: 'weather', action: 'x', args: {} });
  assert.strictEqual(noActions.status, 400);
  assert.match((await noActions.json()).error, /handles no actions/);

  const noPhotos = await post({ plugin: 'photos', action: 'next', args: {} });
  assert.strictEqual(noPhotos.status, 200);
  assert.deepStrictEqual(await noPhotos.json(), { ok: false, error: 'no photos yet' });

  const noTokens = await post({ plugin: 'spotify', action: 'play', args: {} });
  assert.strictEqual(noTokens.status, 200);
  assert.deepStrictEqual(await noTokens.json(),
    { ok: false, error: 'spotify not authorized (no token file)' });
});

test('the board shortcut tap surface launches through the stubbed opener', async (t) => {
  const calls = [];
  const { host } = makeHost(t, {
    shortcuts: {
      items: [
        { name: 'News', kind: 'url', target: 'https://news.example.com' },
        { name: 'Notes', kind: 'app', target: 'notepad.exe' },
      ],
    },
  }, (cmd) => calls.push(cmd));
  const port = await serve(t, host);
  const post = (body) => fetch(`http://127.0.0.1:${port}/plugin/shortcuts/board`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const ok = await post({ action: 'launch:1' });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(await ok.json(), { ok: true, launched: 'Notes' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][calls[0].length - 1], 'notepad.exe');

  const bad = await post({ action: 'dance:0' });
  assert.strictEqual(bad.status, 400);
  const missing = await post({ action: 'launch:9' });
  assert.strictEqual(missing.status, 200);
  assert.deepStrictEqual(await missing.json(), { ok: false, error: 'no such shortcut' });
  assert.strictEqual(calls.length, 1); // nothing else launched
});

test('status page shows the board setup line', async (t) => {
  const { host } = makeHost(t);
  const port = await serve(t, host);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.strictEqual(res.status, 200);
  const html = await res.text();
  assert.match(html, /Settings &gt; Host &gt;|Settings > Host >/);
  assert.match(html, /Connect Spotify/);
});

test('board sightings: non-loopback fetches mark the board present, loopback does not', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-board-'));
  const settings = { ...settingsStore.DEFAULTS };
  const host = new DeskHost({
    getSettings: () => settings,
    dataDir,
    getCompanionTab: () => companionTab('idle', 'test', 0),
    log: () => {},
  });
  assert.deepStrictEqual(host.boardStatus().connected, false);
  // The owner browsing the status page from this machine is not a board.
  host._noteRequest({ socket: { remoteAddress: '127.0.0.1' } }, '/state');
  assert.strictEqual(host.boardStatus().seen, false);
  // Another machine fetching a board route is.
  host._noteRequest({ socket: { remoteAddress: '10.0.0.50' } }, '/state');
  const st = host.boardStatus();
  assert.strictEqual(st.seen, true);
  assert.strictEqual(st.connected, true);
  // An hour later it no longer counts as connected.
  assert.strictEqual(host.boardStatus(Date.now() + 61 * 60 * 1000).connected, false);
  // The status page path never counts, even from another machine.
  const host2 = new DeskHost({
    getSettings: () => settings, dataDir,
    getCompanionTab: () => companionTab('idle', 'test', 0), log: () => {},
  });
  host2._noteRequest({ socket: { remoteAddress: '10.0.0.50' } }, '/');
  assert.strictEqual(host2.boardStatus().seen, false);
});
