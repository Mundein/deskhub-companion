'use strict';
// ---------------------------------------------------------------------------
// Pins for the v1.3.0 stage (spec: CLAUDE-app-guided-connections.md):
//   - the guided flows, driven end to end in the real window scripts
//     (flows.js + connections.js + renderer.js) against a fake DOM and a
//     fake main-process API, clicking the same buttons a person would;
//   - the main-process work behind them (core/guided.js, the Spotify
//     sign-in tracking and verify call, the host browse);
//   - release prep: the feed-script Windows guard and the baked publish
//     URL.
// The fake DOM is the 1.2.3 harness's idea, extended for the flows:
// created elements can carry ids, and timers are driven by the test.
// Run: npm test
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const settingsStore = require('../src/core/settings');
const { companionTab } = require('../src/core/feed');
const { DeskHost } = require('../src/core/deskhost');
const { Mirror, explainFailure } = require('../src/core/mirror');
const { connectMirror, disconnectMirror } = require('../src/core/guided');
const { createSpotify, verifyAppCredentials } = require('../src/core/spotify');
const { hostsFromServices, browseHosts } = require('../src/core/mdns');
const { planFeed, run: runFeed } = require('../scripts/make-feed');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dh-130-${tag}-`));
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// The fake DOM and boot() harness live in test/support/window.js.
const {
  textOf, buttons, inputs, button, stepOf, titleOf, resultOf, primaryOf,
  snapshotFor, boot,
} = require('./support/window');

// ======================= Spotify flow =======================

const spotifyStatus = (o = {}) => ({
  appSaved: false, connected: false, account: null, nowPlaying: null,
  signIn: { state: 'idle', error: '', at: 0 },
  redirectUri: 'http://127.0.0.1:8780/plugin/spotify/callback',
  ...o,
});

test('spotify flow: walkthrough to "Connected as X" with now playing; inputs only on the one values step', async () => {
  let status = spotifyStatus();
  let saveAnswer = { ok: false, error: 'Spotify did not accept that Client ID and Client secret. Copy both again from your app\'s settings page' };
  const w = await boot(snapshotFor(), {
    spotifyStatus: () => status,
    spotifySaveApp: () => saveAnswer,
  });
  const inputSteps = new Set();
  const note = () => { if (inputs(w.flowBody).length) inputSteps.add(stepOf(w.flowBody)); };

  w.el('h-sp-connect').dispatch('click'); await flush();
  assert.strictEqual(w.el('view-flow').hidden, false, 'flow view shows');
  assert.strictEqual(stepOf(w.flowBody), 'intro'); note();
  assert.strictEqual(titleOf(w.flowBody), 'Show your music on the desk');

  await w.click('Connect Spotify');
  assert.strictEqual(stepOf(w.flowBody), 'dashboard'); note();
  assert.match(textOf(w.flowBody), /Step 1 of 5 · Your Spotify app/);
  await w.click('Open the dashboard');
  assert.strictEqual(w.calledWith('openSpotifyDashboard').length, 1);
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'ok', text: 'Opened developer.spotify.com in your browser' });
  await w.click('Continue');

  assert.strictEqual(stepOf(w.flowBody), 'create'); note();
  await w.click('Next');

  assert.strictEqual(stepOf(w.flowBody), 'redirect'); note();
  assert.match(textOf(w.flowBody), /http:\/\/127\.0\.0\.1:8780\/plugin\/spotify\/callback/, 'exact redirect shown where needed');
  await w.click('Copy');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.calledWith('copyText'))), [[status.redirectUri]]);
  assert.strictEqual(resultOf(w.flowBody).text, 'Copied to the clipboard');
  await w.click('Added and saved');

  assert.strictEqual(stepOf(w.flowBody), 'values'); note();
  for (const [id, v] of [['sp-id', 'a'.repeat(32)], ['sp-secret', 'b'.repeat(32)]]) {
    const box = w.dom.document.getElementById(id);
    box.value = v; box.dispatch('input');
  }
  await w.click('Check with Spotify');
  assert.strictEqual(resultOf(w.flowBody).tone, 'bad', 'a rejected pair says so');
  assert.match(resultOf(w.flowBody).text, /did not accept/);
  // The rejected values are still in the boxes after the re-render.
  assert.strictEqual(w.dom.document.getElementById('sp-id').value, 'a'.repeat(32), 'typing survives a failed check');
  saveAnswer = { ok: true, error: '' };
  await w.click('Check with Spotify');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.calledWith('spotifySaveApp')[1])), [{ clientId: 'a'.repeat(32), clientSecret: 'b'.repeat(32) }]);
  assert.strictEqual(resultOf(w.flowBody).tone, 'ok');
  await w.click('Continue');

  assert.strictEqual(stepOf(w.flowBody), 'sign-in'); note();
  await w.click('Sign in with Spotify');
  assert.strictEqual(w.calledWith('spotifyConnect').length, 1, 'opens Spotify\'s own page');
  assert.strictEqual(stepOf(w.flowBody), 'waiting'); note();
  assert.strictEqual(resultOf(w.flowBody).tone, 'wait');

  // Still waiting: the line says so (observed, not invented).
  status = spotifyStatus({ appSaved: true, signIn: { state: 'waiting', error: '', at: 1 } });
  await w.tick();
  assert.match(resultOf(w.flowBody).text, /^Waiting for Spotify to send you back · \d+:\d\d$/);
  // The callback lands: the app detects it by itself, no code to paste.
  status = spotifyStatus({
    appSaved: true, connected: true, account: 'Alex',
    nowPlaying: { playing: true, track: 'Song', artist: 'Band' }, signIn: { state: 'ok', error: '', at: 2 },
  });
  await w.tick();
  assert.strictEqual(stepOf(w.flowBody), 'connected'); note();
  assert.strictEqual(titleOf(w.flowBody), 'Connected as Alex');
  assert.match(textOf(w.flowBody), /Now playing: Song · Band/);
  assert.deepStrictEqual([...inputSteps], ['values'], 'typing happens on the values step only');

  // Disconnect is its own step, with its result.
  await w.click('Disconnect');
  assert.strictEqual(stepOf(w.flowBody), 'disconnect');
  // 1.4.0 (C8): the destructive primary names what it removes, in red.
  assert.match(primaryOf(w.flowBody).className, /btn-danger/);
  await w.click('Disconnect Spotify');
  assert.strictEqual(w.calledWith('spotifyDisconnect').length, 1);
  assert.strictEqual(titleOf(w.flowBody), 'Spotify is disconnected');
  await w.click('Done');
  assert.strictEqual(w.el('view-flow').hidden, true);
  assert.strictEqual(w.el('view-settings').hidden, false, 'Done returns to where the flow opened');
});

test('spotify flow: connected opens on the connected screen; nothing playing is said honestly', async () => {
  const w = await boot(snapshotFor({ spotifyOn: true }), {
    spotifyStatus: () => spotifyStatus({ appSaved: true, connected: true, account: 'Alex' }),
  });
  w.el('h-sp-connect').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'connected');
  assert.match(textOf(w.flowBody), /Nothing playing right now/);
});

test('spotify flow: a saved app skips the walkthrough; a refused sign-in shows Spotify\'s answer', async () => {
  let status = spotifyStatus({ appSaved: true });
  const w = await boot(snapshotFor(), { spotifyStatus: () => status });
  w.el('h-sp-connect').dispatch('click'); await flush();
  await w.click('Connect Spotify');
  assert.strictEqual(stepOf(w.flowBody), 'sign-in');
  assert.ok(buttons(w.flowBody).some((b) => b.textContent === 'Use a different Spotify app'));
  await w.click('Sign in with Spotify');
  status = spotifyStatus({ appSaved: true, signIn: { state: 'error', error: 'You chose not to allow access on the Spotify page', at: 3 } });
  await w.tick();
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'bad', text: 'You chose not to allow access on the Spotify page' });
  assert.ok(buttons(w.flowBody).some((b) => b.textContent === 'Back'), 'a way back');
});

// ======================= Mirror flow =======================

test('mirror flow: the app finds hosts, connect shows the first poll, stop mirroring ends hosting', async () => {
  const found = { hosts: [{ name: 'DeskHub Companion', label: 'rog', address: '192.0.2.20', port: 8780, version: '1.3.0' }], error: '' };
  const w = await boot(snapshotFor(), { discoverHosts: found, mirrorConnectGuided: { ok: true, firstPollAt: Date.now() } });
  w.el('m-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'intro');
  assert.strictEqual(inputs(w.flowBody).length, 0, 'first screen asks for nothing');
  await w.click('Look for hosts');
  assert.strictEqual(stepOf(w.flowBody), 'find');
  assert.strictEqual(inputs(w.flowBody).length, 0, 'the pick list is not a form');
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'ok', text: 'Found 1 host. Pick it to connect' });
  assert.strictEqual(primaryOf(w.flowBody).disabled, true, 'Connect waits for a pick');
  const row = buttons(w.flowBody).find((b) => b.className.startsWith('pick'));
  // 1.4.0 (design pass A5): the row shows the name only.
  assert.strictEqual(textOf(row).trim(), 'rog');
  assert.doesNotMatch(textOf(w.flowBody), /192\.0\.2\.20|8780|version/);
  row.dispatch('click'); await flush();
  await w.click('Connect');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.calledWith('mirrorConnectGuided'))), [[{ host: '192.0.2.20', port: 8780, label: 'rog' }]]);
  assert.strictEqual(stepOf(w.flowBody), 'mirroring');
  assert.strictEqual(titleOf(w.flowBody), 'Mirroring rog');
  assert.match(textOf(w.flowBody), /Showing rog's companion here/);

  await w.click('Stop mirroring');
  assert.strictEqual(stepOf(w.flowBody), 'stop');
  await w.click('Stop mirroring');
  assert.strictEqual(w.calledWith('mirrorDisconnectGuided').length, 1);
  assert.strictEqual(titleOf(w.flowBody), 'Mirroring is off');
  assert.match(textOf(w.flowBody), /stays off when the app restarts/);
});

test('mirror flow: a failed connect says why from the real error, and keeps nothing', async () => {
  const w = await boot(snapshotFor(), {
    discoverHosts: { hosts: [{ label: 'rog', address: '192.0.2.20', port: 9999, version: '' }], error: '' },
    mirrorConnectGuided: { ok: false, kind: 'wrong-port', text: '192.0.2.20 answered, but nothing is listening on port 9999' },
  });
  w.el('m-btn').dispatch('click'); await flush();
  await w.click('Look for hosts');
  buttons(w.flowBody).find((b) => b.className.startsWith('pick')).dispatch('click'); await flush();
  await w.click('Connect');
  assert.strictEqual(stepOf(w.flowBody), 'connect');
  assert.strictEqual(titleOf(w.flowBody), 'Could not connect to rog');
  assert.deepStrictEqual(resultOf(w.flowBody), {
    tone: 'bad',
    text: '192.0.2.20 answered, but nothing is listening on port 9999. Nothing was saved; this app is still the host',
  });
  assert.ok(buttons(w.flowBody).some((b) => b.textContent === 'Try again'));
  assert.ok(buttons(w.flowBody).some((b) => b.textContent === 'Back'));
});

test('mirror flow: nothing found offers Search again (the re-entered step keeps its own result) and the advanced fallback', async () => {
  let answer = { hosts: [], error: '' };
  const w = await boot(snapshotFor(), { discoverHosts: () => answer });
  w.el('m-btn').dispatch('click'); await flush();
  await w.click('Look for hosts');
  assert.strictEqual(resultOf(w.flowBody).tone, 'bad');
  assert.match(resultOf(w.flowBody).text, /^No DeskHub hosts answered on this network/);
  answer = { hosts: [{ label: 'rog', address: '192.0.2.20', port: 8780, version: '' }], error: '' };
  await w.click('Search again');
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'ok', text: 'Found 1 host. Pick it to connect' });
  // The typed address lives behind the flow, never as its first screen.
  await w.click('Enter an address');
  assert.strictEqual(stepOf(w.flowBody), 'manual');
  assert.match(textOf(w.flowBody), /Advanced/);
  assert.strictEqual(inputs(w.flowBody).length, 2);
});

// ======================= Board pairing flow =======================

test('board flow: shows the announcement check, waits for the board, ends on "You are the host now"', async () => {
  const w = await boot(snapshotFor());
  assert.strictEqual(w.el('pair-btn').hidden, false, 'offered on main while no board is connected');
  w.el('pair-btn').dispatch('click'); await flush();
  await w.click('Start');
  assert.strictEqual(stepOf(w.flowBody), 'announce');
  assert.strictEqual(resultOf(w.flowBody).tone, 'ok');
  assert.strictEqual(resultOf(w.flowBody).text, 'This computer can be found on your Wi-Fi');
  await w.click('Continue');
  assert.strictEqual(stepOf(w.flowBody), 'board');
  // 1.4.0 (C3): a counting banner and no button while waiting.
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'wait', text: 'Waiting for your board · 0:00' });
  assert.ok(!primaryOf(w.flowBody), 'the board moves this step on, not a click');
  await w.push(snapshotFor({ board: { seen: true, connected: true, lastSeenAt: Date.now(), address: '192.0.2.30' } }));
  assert.strictEqual(stepOf(w.flowBody), 'hosting');
  assert.strictEqual(titleOf(w.flowBody), 'You are the host now');
  assert.match(textOf(w.flowBody), /Your board asked for its tabs/);
  assert.doesNotMatch(textOf(w.flowBody), /192\.0\.2\.30/, 'no addresses (A4)');
});

test('board flow: while mirroring, the first step is stopping the mirror; a discovery problem is shown', async () => {
  const w = await boot(snapshotFor({
    settings: { mirrorHost: '192.0.2.20' },
    discovery: { status: 'problem', detail: 'own announcement not visible on this network after 6s' },
  }));
  w.el('h-board-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'stop-mirror');
  await w.click('Stop mirroring');
  assert.strictEqual(stepOf(w.flowBody), 'announce');
  assert.strictEqual(resultOf(w.flowBody).tone, 'bad');
  assert.match(resultOf(w.flowBody).text, /not visible on this network yet\. Your board cannot find it/);
  // C2: Check again is the primary; Continue anyway is a text button.
  assert.strictEqual(primaryOf(w.flowBody).textContent, 'Check again');
  assert.ok(buttons(w.flowBody).some((b) => b.textContent === 'Continue anyway' && /btn-text/.test(b.className)));
});

test('no flow input outside the allowed places', () => {
  // Spotify's walkthrough values step, the mirror's advanced fallback,
  // and (1.3.1) the calendar's pasted address and the weather place's
  // name, both spec-sanctioned (see guided-1.3.1.test.js).
  const ids = [...read('src/renderer/connections.js').matchAll(/field\('([^']+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(ids.sort(), ['cal-url', 'mh-host', 'mh-port', 'sp-id', 'sp-secret', 'wx-name']);
  // And the old Settings forms for these are gone.
  const html = read('src/renderer/index.html');
  for (const gone of ['h-sp-id', 'h-sp-secret', 'm-host', 'm-port', 'm-form']) {
    assert.ok(!html.includes(`id="${gone}"`), `${gone} removed from Settings`);
  }
});

// ===================== guided mirror, real poller =====================

function settingsHarness(dir, initial = {}) {
  let settings = settingsStore.loadForLaunch(dir).settings;
  settings = { ...settings, ...initial };
  return {
    get: () => settings,
    update: async (u) => {
      const r = settingsStore.applyUpdate(settings, u);
      settings = r.settings;
      settingsStore.save(dir, settings);
      return { errors: r.errors };
    },
  };
}

async function listen(t, handler) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  return srv.address().port;
}

test('guided mirror acceptance: connect reports the first poll; disconnect leaves mirrorHost empty after a relaunch', async (t) => {
  const dir = tmpDir('mirror');
  const s = settingsHarness(dir);
  const host = new DeskHost({
    getSettings: () => ({ ...settingsStore.DEFAULTS }), dataDir: tmpDir('mh'),
    getCompanionTab: () => companionTab('idle', 'remote', 3), log: () => {},
  });
  t.after(() => host.dispose());
  await host.listen(0, '127.0.0.1');
  const port = host.server.address().port;
  const mirror = new Mirror(() => {});
  t.after(() => mirror.disconnect(false));

  const before = Date.now();
  const r = await connectMirror({ host: '127.0.0.1', port }, { updateSettings: s.update, getSettings: s.get, mirror });
  assert.strictEqual(r.ok, true, r.text);
  assert.ok(r.firstPollAt >= before, 'first poll time reported');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).mirrorHost, '127.0.0.1');

  const d = await disconnectMirror({ updateSettings: s.update, mirror, settingsDir: dir });
  assert.deepStrictEqual({ ok: d.ok, verified: d.verified }, { ok: true, verified: true });
  assert.strictEqual(mirror.connected, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).mirrorHost, '', 'settings.json');
  assert.strictEqual(settingsStore.loadForLaunch(dir).settings.mirrorHost, '', 'after a relaunch: hosting');
});

test('guided mirror: wrong port and not-a-DeskHub-host are told apart, and nothing is kept', async (t) => {
  const dir = tmpDir('mirror-fail');
  const s = settingsHarness(dir);
  const mirror = new Mirror(() => {});
  t.after(() => mirror.disconnect(false));

  const closed = await new Promise((r) => { const x = http.createServer(); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => r(p)); }); });
  const a = await connectMirror({ host: '127.0.0.1', port: closed }, { updateSettings: s.update, getSettings: s.get, mirror });
  assert.strictEqual(a.kind, 'wrong-port');
  assert.strictEqual(a.text, `127.0.0.1 answered, but nothing is listening on port ${closed}`);
  assert.strictEqual(s.get().mirrorHost, '', 'a failed connect keeps nothing');
  assert.strictEqual(mirror.connected, false);

  const other = await listen(t, (_q, res) => { res.setHeader('content-type', 'application/json'); res.end('{"hello":"world"}'); });
  const b = await connectMirror({ host: '127.0.0.1', port: other }, { updateSettings: s.update, getSettings: s.get, mirror });
  assert.strictEqual(b.kind, 'not-deskhub');
  assert.match(b.text, /answered, but it is not a DeskHub host \(payload has no "tabs" array\)/);
  assert.strictEqual(s.get().mirrorHost, '');
});

test('mirror failure words: unreachable kinds', () => {
  assert.strictEqual(explainFailure('timed out', false, 'rog', 8780).kind, 'unreachable');
  assert.match(explainFailure('timed out', false, 'rog', 8780).text, /did not answer within 8 seconds/);
  assert.strictEqual(explainFailure('host name not found', false, 'rog', 8780).text, 'No machine called rog was found on this network');
  assert.strictEqual(explainFailure('HTTP 404', true, 'rog', 8780).kind, 'not-deskhub');
});

// ===================== Spotify core =====================

function fakeSpotifyHttp(log = []) {
  return async (method, url, opts = {}) => {
    log.push([method, url, opts.form]);
    const json = (status, body) => ({ status, json: body, raw: Buffer.from(JSON.stringify(body || {})) });
    if (url.endsWith('/api/token')) {
      const auth = (opts.headers || {}).Authorization || '';
      const [id] = Buffer.from(auth.replace('Basic ', ''), 'base64').toString().split(':');
      if (id !== 'c'.repeat(32)) return json(400, { error: 'invalid_client' });
      if (opts.form.grant_type === 'client_credentials') return json(200, { access_token: 'app', expires_in: 3600 });
      return json(200, { access_token: 'user-at', refresh_token: 'user-rt', expires_in: 3600 });
    }
    if (url.endsWith('/v1/me')) return json(200, { id: 'alex123', display_name: 'Alex' });
    if (url.endsWith('/v1/me/player')) {
      return json(200, {
        is_playing: true, progress_ms: 1,
        item: { name: 'Song', uri: 'spotify:track:abc', duration_ms: 9, artists: [{ name: 'Band' }], album: { name: 'LP', images: [] } },
        device: { name: 'PC' },
      });
    }
    if (url.includes('/me/library/contains')) return json(200, [false]);
    return json(404, {});
  };
}

test('spotify verify: Spotify itself checks the pair; errors in plain words', async () => {
  const h = fakeSpotifyHttp();
  assert.deepStrictEqual(await verifyAppCredentials({ clientId: 'c'.repeat(32), clientSecret: 's'.repeat(32), http: h }), { ok: true, error: '' });
  const bad = await verifyAppCredentials({ clientId: 'd'.repeat(32), clientSecret: 's', http: h });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /^Spotify did not accept that Client ID and Client secret/);
  assert.match((await verifyAppCredentials({ clientId: 'short', clientSecret: 's', http: h })).error, /does not look right/);
  assert.match((await verifyAppCredentials({ clientId: '', clientSecret: '', http: h })).error, /Both values are needed/);
  const offline = await verifyAppCredentials({ clientId: 'c'.repeat(32), clientSecret: 's', http: async () => { throw new Error('ENOTFOUND'); } });
  assert.match(offline.error, /^Could not reach Spotify/);
});

test('spotify sign-in: tracked from auth to callback (across a feature rebuild); account, now playing, disconnect', async () => {
  const dir = tmpDir('sp');
  const mk = () => createSpotify({
    config: { clientId: 'c'.repeat(32), clientSecret: 's'.repeat(32), redirectUri: 'http://127.0.0.1:8780/plugin/spotify/callback' },
    musicDir: dir, http: fakeSpotifyHttp(),
  });
  const first = mk();
  assert.strictEqual((await first.flowStatus()).signIn.state, 'idle');
  const auth = await first.httpRoute('GET', 'auth', {});
  assert.strictEqual(auth.status, 302);
  const state = new URL(auth.headers.Location).searchParams.get('state');
  assert.strictEqual((await first.flowStatus()).signIn.state, 'waiting');

  // The host rebuilds its features when settings change; the sign-in
  // under way must survive that.
  const sp = mk();
  const cb = await sp.httpRoute('GET', 'callback', { code: 'xyz', state });
  assert.match(cb.body, /Spotify connected/);
  assert.ok(!/!/.test(cb.body.replace(/<!DOCTYPE/, '')), 'no exclamation marks in the page copy');
  const st = await sp.flowStatus();
  assert.strictEqual(st.connected, true);
  assert.strictEqual(st.signIn.state, 'ok');
  assert.strictEqual(st.account, 'Alex');
  assert.deepStrictEqual(st.nowPlaying, { playing: true, track: 'Song', artist: 'Band' });
  assert.ok(!JSON.stringify(st).includes('user-at'), 'tokens never leave the module');

  assert.strictEqual(sp.disconnect(), true);
  assert.strictEqual(fs.existsSync(path.join(dir, 'spotify_tokens.json')), false);
  const after = await sp.flowStatus();
  assert.deepStrictEqual([after.connected, after.account, after.signIn.state], [false, null, 'idle']);
});

test('spotify sign-in: a refusal and a mismatched answer are recorded in plain words', async () => {
  const dir = tmpDir('sp2');
  const sp = createSpotify({ config: { clientId: 'c'.repeat(32), clientSecret: 's', redirectUri: 'x' }, musicDir: dir, http: fakeSpotifyHttp() });
  await sp.httpRoute('GET', 'auth', {});
  await sp.httpRoute('GET', 'callback', { error: 'access_denied' });
  assert.deepStrictEqual([(await sp.flowStatus()).signIn.state, (await sp.flowStatus()).signIn.error],
    ['error', 'You chose not to allow access on the Spotify page']);
  await sp.httpRoute('GET', 'auth', {});
  await sp.httpRoute('GET', 'callback', { code: 'x', state: 'not-the-one' });
  assert.match((await sp.flowStatus()).signIn.error, /did not match this sign-in/);
});

// ===================== host discovery =====================

test('host browse: own announcement dropped, duplicates merged, IPv4 preferred, .local trimmed', async () => {
  const svc = (o) => ({ name: 'DeskHub Companion', port: 8780, txt: { app: 'deskhub-companion', version: '1.3.0' }, ...o });
  const list = hostsFromServices([
    svc({ host: 'own-pc.local', addresses: ['192.0.2.10'] }), // this machine
    svc({ host: 'ROG.local', addresses: ['fe80::1', '192.0.2.20'] }),
    svc({ host: 'ROG.local', addresses: ['192.0.2.20'] }), // seen twice
    svc({ host: 'mac.local.', addresses: ['192.0.2.21'], port: 18781 }),
  ], { ownPort: 8780, ownAddresses: ['192.0.2.10', '127.0.0.1'] });
  assert.deepStrictEqual(list.map((x) => [x.label, x.address, x.port, x.version]), [
    ['ROG', '192.0.2.20', 8780, '1.3.0'],
    ['mac', '192.0.2.21', 18781, '1.3.0'],
  ]);

  const { EventEmitter } = require('node:events');
  const browser = new EventEmitter(); browser.stop = () => {};
  let destroyed = false;
  const p = browseHosts({ ms: 20, ownPort: 8780, ownAddresses: [], bonjour: () => ({ find: () => browser, destroy: () => { destroyed = true; } }) });
  browser.emit('up', svc({ host: 'ROG.local', addresses: ['192.0.2.20'] }));
  const r = await p;
  assert.deepStrictEqual(r.hosts.map((x) => x.label), ['ROG']);
  assert.ok(destroyed, 'the browse socket is closed after');
  const broken = await browseHosts({ ms: 5, bonjour: () => { throw new Error('no multicast'); } });
  assert.deepStrictEqual(broken, { hosts: [], error: 'could not search this network: no multicast' });
});

// ===================== release prep =====================

test('feed guard: no zip-named Windows latest.yml while the installer is the delivery vehicle', () => {
  const v = '1.3.0';
  const dist = [`DeskHub-Companion-${v}-win-x64.zip`, `DeskHub-Companion-${v}-linux-x64.zip`,
    `DeskHub-Companion-${v}-mac-arm64.zip`, `DeskHub-Companion-${v}-mac-x64.zip`];
  // Declared in package.json.
  const declared = planFeed({ version: v, distNames: dist, windowsDelivery: 'nsis', currentLatestYml: null });
  assert.match(declared.refusal, /refusing to write a Windows latest\.yml naming DeskHub-Companion-1\.3\.0-win-x64\.zip/);
  assert.deepStrictEqual(declared.writes, [], 'refusal writes nothing at all');
  // Installer in dist, nothing declared.
  assert.ok(planFeed({ version: v, distNames: [...dist, `DeskHub-Companion-Setup-${v}.exe`], currentLatestYml: null }).refusal);
  // The live feed already names an installer.
  const exeYml = 'version: 1.2.9\npath: DeskHub-Companion-Setup-1.2.9.exe\nsha512: x\n';
  assert.ok(planFeed({ version: v, distNames: dist, currentLatestYml: exeYml }).refusal);
  // Explicit override.
  const forced = planFeed({ version: v, distNames: dist, windowsDelivery: 'nsis', currentLatestYml: exeYml, allowWinZip: true });
  assert.strictEqual(forced.refusal, null);
  assert.deepStrictEqual(forced.writes.map((w) => w.yml), ['latest.yml', 'latest-linux.yml', 'latest-mac.yml']);
  assert.match(forced.notes.join('\n'), /overriding the Windows guard/);
  // No signal at all (a zip-only feed, as through 1.2.3): allowed.
  const plain = planFeed({ version: v, distNames: dist, currentLatestYml: 'path: DeskHub-Companion-1.2.3-win-x64.zip\n' });
  assert.strictEqual(plain.refusal, null);
  assert.strictEqual(plain.writes.find((w) => w.yml === 'latest-mac.yml').file, `DeskHub-Companion-${v}-mac-arm64.zip`);
  // Without a Windows zip, latest.yml is simply left alone.
  const noWin = planFeed({ version: v, distNames: dist.slice(1), windowsDelivery: 'nsis', currentLatestYml: exeYml });
  assert.strictEqual(noWin.refusal, null);
  assert.ok(!noWin.writes.some((w) => w.yml === 'latest.yml'));
});

test('feed guard end to end: refusing exits 2 and leaves the feed folder untouched', () => {
  const rootDir = tmpDir('feedroot');
  fs.mkdirSync(path.join(rootDir, 'dist'));
  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ version: '1.3.0', deskhub: { windowsDelivery: 'nsis' } }));
  for (const n of ['win-x64', 'linux-x64']) fs.writeFileSync(path.join(rootDir, 'dist', `DeskHub-Companion-1.3.0-${n}.zip`), n);
  const feed = tmpDir('feed');
  const yml = 'version: 1.2.9\npath: DeskHub-Companion-Setup-1.2.9.exe\n';
  fs.writeFileSync(path.join(feed, 'latest.yml'), yml);
  const errors = [];
  assert.strictEqual(runFeed([feed], { rootDir, log: () => {}, error: (m) => errors.push(m) }), 2);
  assert.match(errors[0], /Nothing was written/);
  assert.deepStrictEqual(fs.readdirSync(feed), ['latest.yml']);
  assert.strictEqual(fs.readFileSync(path.join(feed, 'latest.yml'), 'utf8'), yml, 'installer yml untouched');
  // With the override it writes, artifact first and yml naming it.
  assert.strictEqual(runFeed([feed, '--allow-win-zip'], { rootDir, log: () => {}, error: () => {} }), 0);
  assert.match(fs.readFileSync(path.join(feed, 'latest.yml'), 'utf8'), /^path: DeskHub-Companion-1\.3\.0-win-x64\.zip$/m);
});

test('release config: this tree declares the installer; the update source (1.4.0: GitHub) is baked in both places', () => {
  const pkg = JSON.parse(read('package.json'));
  // (The exact version is pinned by the current stage's test file.)
  assert.strictEqual(pkg.deskhub.windowsDelivery, 'nsis');
  assert.deepStrictEqual(pkg.build.publish, [{ provider: 'github', owner: 'Mundein', repo: 'deskhub-companion' }]);
  const yml = read('build/app-update.yml');
  assert.match(yml, /^provider: github$/m);
  assert.match(yml, /^owner: Mundein$/m);
  assert.match(yml, /^repo: deskhub-companion$/m);
  assert.ok(!/^url:/m.test(yml), 'no feed URL any more');
  assert.ok(!/\.ts\.net/.test(yml) && !/\.ts\.net/.test(JSON.stringify(pkg)));
  assert.ok(!yml.includes('example.invalid'));
  assert.ok(!JSON.stringify(pkg.build).includes('example.invalid'));
});
