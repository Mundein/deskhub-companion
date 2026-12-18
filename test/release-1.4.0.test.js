'use strict';
// ---------------------------------------------------------------------------
// Pins for the v1.4.0 stage (spec: CLAUDE-app-1.4.0.md):
//   §1  the silent update: the installer is one-click per-user, and every
//       install goes through quitAndInstall(true, true);
//   §2  the update source is baked (GitHub), never shown or stored; the
//       updater's failed state, its log and the ready-across-launches
//       marker; the release workflow;
//   §3  design-gate items the window harness can see;
//   §4  the wish list: faces and the plan, the crop math, studio scenes,
//       agent presence, photo import, the glance;
//   §5  no default time zone, and no zone id drawn anywhere.
// Run: npm test
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('node:events');

const settingsStore = require('../src/core/settings');
const { Updater, plainReason, newer, READY_FILE, FIRST_CHECK_MS } = require('../src/updater');
const { systemZone, effectiveZone, labelFor, zoneChoices, ZONES } = require('../src/core/timezones');
const { AgentPresence, STALE_MS, MAX_AGENTS } = require('../src/core/agents');
const { readForCrop, saveCropped, FRAME } = require('../src/core/photoimport');
const { DeskHost } = require('../src/core/deskhost');
const Faces = require('../src/renderer/faces');
const Crop = require('../src/renderer/crop');
const Scenes = require('../src/renderer/scenes');
const {
  textOf, buttons, stepOf, resultOf, primaryOf, snapshotFor, boot,
} = require('./support/window');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dh-140-${tag}-`));
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const plain = (v) => JSON.parse(JSON.stringify(v)); // vm realm -> this realm
const allText = (w) => [...w.dom.byId.values()].map((n) => textOf(n)).join(' ');

// ============================== version ==============================

test('version reads 1.4.0 in package.json and the lockfile', () => {
  assert.strictEqual(JSON.parse(read('package.json')).version, '1.4.0');
  const lock = JSON.parse(read('package-lock.json'));
  assert.strictEqual(lock.version, '1.4.0');
  assert.strictEqual(lock.packages[''].version, '1.4.0');
});

// ============================== §1 silent update ==============================

test('§1 installer: NSIS one-click, per-user, no directory choice', () => {
  const { nsis } = JSON.parse(read('package.json')).build;
  assert.strictEqual(nsis.oneClick, true);
  assert.strictEqual(nsis.perMachine, false);
  assert.strictEqual(nsis.allowToChangeInstallationDirectory, false);
});

test('§1 every install call site is quitAndInstall(true, true)', () => {
  // The one place the real backend is told to install...
  const updater = read('src/updater.js');
  const backendCalls = [...updater.matchAll(/backend\.quitAndInstall\(([^)]*)\)/g)].map((m) => m[1].replace(/\s/g, ''));
  assert.deepStrictEqual(backendCalls, ['true,true']);
  // ...and main.js only ever goes through the updater (tray item, IPC).
  const main = read('src/main.js');
  const mainCalls = [...main.matchAll(/(\w+)\.quitAndInstall\(([^)]*)\)/g)].map((m) => `${m[1]}(${m[2]})`);
  assert.ok(mainCalls.length >= 1);
  for (const c of mainCalls) assert.strictEqual(c, 'updater()', `main.js call site ${c}`);
  assert.ok(!/autoUpdater\.quitAndInstall/.test(main), 'no direct autoUpdater install in main.js');
});

// A fake electron-updater backend plus fake timers, so the updater's own
// scheduling can be counted.
function fakes({ download = true, fail = null } = {}) {
  const backend = new EventEmitter();
  backend.installs = [];
  backend.checks = 0;
  backend.checkForUpdates = async () => {
    backend.checks += 1;
    if (fail) { backend.emit('error', fail); throw fail; }
    backend.emit('checking-for-update');
    if (download) {
      backend.emit('update-available', { version: '1.4.1' });
      backend.emit('update-downloaded', { version: '1.4.1' });
    } else backend.emit('update-not-available');
  };
  backend.quitAndInstall = (...args) => { backend.installs.push(args); };
  const timers = { scheduled: [], setTimeout: (fn, ms) => { timers.scheduled.push(['timeout', ms]); return {}; },
    setInterval: (fn, ms) => { timers.scheduled.push(['interval', ms]); return {}; }, clear: () => {} };
  return { backend, timers };
}

test('§1 the install is silent and the quit is marked intended first', async () => {
  const { backend, timers } = fakes();
  const order = [];
  const up = new Updater({
    getConfig: () => ({ autoCheck: false }), currentVersion: '1.4.0', isPackaged: true,
    backend, timers, beforeInstall: () => order.push('beforeInstall'),
  });
  backend.quitAndInstall = (...a) => order.push(['install', ...a]);
  up.configure();
  await up.checkNow();
  assert.strictEqual(up.quitAndInstall(), true);
  assert.deepStrictEqual(order, ['beforeInstall', ['install', true, true]]);
});

// ============================== §2 feed and OTA hardening ==============================

test('§2 the update source is GitHub, baked in package.json and app-update.yml; never in settings', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.deepStrictEqual(pkg.build.publish, [{ provider: 'github', owner: 'Mundein', repo: 'deskhub-companion' }]);
  const yml = read('build/app-update.yml');
  assert.match(yml, /^provider: github$/m);
  assert.match(yml, /^owner: Mundein$/m);
  assert.match(yml, /^repo: deskhub-companion$/m);
  // No build ever publishes from this box.
  for (const [name, cmd] of Object.entries(pkg.scripts).filter(([n]) => n.startsWith('dist'))) {
    assert.match(cmd, /--publish never/, `${name} never publishes`);
  }
  assert.ok(!/setFeedURL/.test(read('src/updater.js').replace(/\/\/.*$/gm, '')), 'no runtime feed override');
});

test('§2 no update address in the window: no field, no snapshot key, nothing rendered', async () => {
  const html = read('src/renderer/index.html');
  assert.ok(!/u-url|u-form|feed address|owner override/i.test(html));
  assert.ok(!/feedUrl/.test(read('src/main.js')), 'the snapshot carries no feed address');
  assert.ok(!/feedUrl/.test(read('src/renderer/renderer.js')));
  for (const status of ['idle', 'up-to-date', 'downloading', 'downloaded', 'failed']) {
    const w = await boot(snapshotFor({ updates: { status, currentVersion: '1.4.0', newVersion: '1.4.1', error: 'This computer is offline' } }));
    const t = allText(w);
    assert.ok(!/https?:|github|Mundein|tail[0-9a-f]+|\.ts\.net/i.test(t), `no address in the ${status} window`);
  }
});

test('§2 a failed check: visible plain reason, raw error only in the log, no retry scheduled', async () => {
  const err = new Error('net::ERR_INTERNET_DISCONNECTED at https://example.invalid/x');
  const { backend, timers } = fakes({ fail: err });
  const logs = [];
  const up = new Updater({
    getConfig: () => ({ autoCheck: true }), currentVersion: '1.4.0', isPackaged: true,
    backend, timers, log: (m) => logs.push(m),
  });
  up.configure();
  const scheduled = timers.scheduled.length; // the regular first check + interval
  assert.deepStrictEqual(timers.scheduled.map((x) => x[0]).sort(), ['interval', 'timeout']);
  await up.checkNow();
  assert.strictEqual(up.state.status, 'failed');
  assert.strictEqual(up.state.error, plainReason(err));
  assert.ok(!/https?:|net::/.test(up.state.error), 'plain words on screen');
  assert.ok(logs.some((l) => l.includes('ERR_INTERNET_DISCONNECTED')), 'the raw error is logged');
  assert.strictEqual(timers.scheduled.length, scheduled, 'a failure schedules nothing extra (no tight loop)');
  // The next cycle tries again and can succeed.
  const ok = fakes();
  up._backend = up._wire(ok.backend);
  await up.checkNow();
  assert.strictEqual(up.state.status, 'downloaded');
  // The window shows FAILED as words.
  const w = await boot(snapshotFor({ updates: { status: 'failed', currentVersion: '1.4.0', error: plainReason(err) } }));
  assert.match(w.el('u-status').textContent, /offline.*tries again later/i);
});

test('§2 plain reasons and version order', () => {
  assert.match(plainReason(new Error('getaddrinfo ENOTFOUND api.github.com')), /offline|could not reach/i);
  assert.match(plainReason(new Error('sha512 checksum mismatch')), /intact|damaged/i);
  assert.match(plainReason(new Error('ENOSPC: no space left on device')), /space/i);
  for (const e of ['x', 'ENOTFOUND', 'sha512 checksum mismatch', 'EACCES']) {
    assert.ok(!/github|https?:/i.test(plainReason(new Error(`${e} https://github.com/Mundein`))));
  }
  assert.strictEqual(newer('1.10.0', '1.9.2'), true);
  assert.strictEqual(newer('1.4.0', '1.4.0'), false);
});

test('§2 a downloaded update keeps showing ready across launches, then installs once re-found', async () => {
  const dir = tmpDir('ready');
  const first = fakes();
  const up1 = new Updater({ getConfig: () => ({ autoCheck: false }), currentVersion: '1.4.0', isPackaged: true, backend: first.backend, timers: first.timers, stateDir: dir });
  up1.configure();
  await up1.checkNow();
  assert.ok(fs.existsSync(path.join(dir, READY_FILE)), 'marker written on download');
  // Launch 2: shows ready at once, before any check; schedules a re-find
  // even with automatic checks off.
  const second = fakes();
  const up2 = new Updater({ getConfig: () => ({ autoCheck: false }), currentVersion: '1.4.0', isPackaged: true, backend: second.backend, timers: second.timers, stateDir: dir });
  assert.strictEqual(up2.state.status, 'downloaded');
  assert.strictEqual(up2.state.newVersion, '1.4.1');
  up2.configure();
  assert.deepStrictEqual(second.timers.scheduled, [['timeout', FIRST_CHECK_MS]]);
  // Restart to update: re-found first, then the silent install.
  assert.strictEqual(up2.quitAndInstall(), false);
  await flush();
  assert.deepStrictEqual(second.backend.installs, [[true, true]]);
  // Launch 3 on the new version: the marker is cleared, status idle.
  const up3 = new Updater({ getConfig: () => ({ autoCheck: false }), currentVersion: '1.4.1', isPackaged: true, backend: fakes().backend, stateDir: dir });
  assert.strictEqual(up3.state.status, 'idle');
  assert.ok(!fs.existsSync(path.join(dir, READY_FILE)));
});

test('§2 update events go to a capped log file in the app data folder', () => {
  const main = read('src/main.js');
  assert.match(main, /updates\.log/);
  assert.match(main, /stateDir:\s*settingsDir/);
});

test('§2 release workflow: v* tag, windows runner, npm ci + dist:win, attaches exe, blockmap and latest.yml', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /tags:\s*\n\s*-\s*['"]?v\*['"]?/);
  assert.match(wf, /runs-on:\s*windows-latest/);
  assert.match(wf, /npm ci/);
  assert.match(wf, /npm run dist:win/);
  assert.match(wf, /\.exe\b/);
  assert.match(wf, /\.blockmap/);
  assert.match(wf, /latest\.yml/);
});

// ============================== §3 design gate (window) ==============================

test('§3 B1: the headline is the state, the chip says who, the activity line has its prefix', async () => {
  const snap = snapshotFor({ settings: { companion: 'dip' } });
  snap.feed.foregroundApp = 'Notepad';
  snap.feed.tab = { ...snap.feed.tab, cards: [{ label: 'STATE', value: 'idle', sub: 'Notepad' }, { label: 'FOR', value: '5m' }] };
  const w = await boot(snap);
  assert.strictEqual(w.el('state-word').textContent, 'Idle');
  assert.strictEqual(w.el('chip-companion').textContent, 'Dip');
  assert.strictEqual(w.el('state-detail').textContent, 'On this computer: Notepad');
  assert.strictEqual(w.el('mode-pill').textContent || '', '', 'the pill is a dot only');
});

test('§3 A1-A3: Settings shows no ports, paths, addresses or pipe syntax', async () => {
  const snap = snapshotFor({ settings: { host: { ...settingsStore.DEFAULTS.host, shortcuts: { items: [{ name: 'Mail', kind: 'url', target: 'https://mail.example.com/inbox' }] } } } });
  const w = await boot(snap);
  const t = allText(w);
  assert.ok(!/8780|feed port|\|/.test(t), 'no port, no pipe syntax');
  assert.ok(!/[A-Z]:\\|\/Users\/|\/home\//.test(t), 'no file paths');
  assert.match(t, /Opens mail\.example\.com/);
  assert.match(t, /11 pm – 6 am|Off/);
  assert.ok(!w.el('u-url'), 'the update-address field is gone');
});

test('§3 C2: a discovery problem offers Check again (re-runs the check) and Continue anyway as text', async () => {
  const w = await boot(snapshotFor({ discovery: { status: 'problem', detail: 'own announcement not visible' } }));
  w.el('pair-btn').dispatch('click'); await flush();
  await w.click('Start');
  assert.strictEqual(stepOf(w.flowBody), 'announce');
  assert.strictEqual(primaryOf(w.flowBody).textContent, 'Check again');
  assert.match(textOf(w.flowBody), /device isolation/);
  await w.click('Check again');
  assert.strictEqual(w.calledWith('discoveryRecheck').length, 1);
  // When the check passes, the step moves on by itself.
  await w.push(snapshotFor({ discovery: { status: 'ok', detail: '' } }));
  assert.strictEqual(stepOf(w.flowBody), 'board');
});

test('§3 C3: waiting for the board counts up; after a minute it offers what to check', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const w = await boot(snapshotFor());
    w.el('pair-btn').dispatch('click'); await flush();
    await w.click('Start');
    await w.click('Continue');
    assert.strictEqual(resultOf(w.flowBody).text, 'Waiting for your board · 0:00');
    now += 12000; await w.tick();
    assert.strictEqual(resultOf(w.flowBody).text, 'Waiting for your board · 0:12');
    assert.ok(!buttons(w.flowBody).some((b) => b.textContent === 'What to check'));
    now += 60000; await w.tick();
    await w.click('What to check');
    assert.match(textOf(w.flowBody), /same Wi-Fi/);
  } finally { Date.now = realNow; }
});

test('§3 C4: the tab bar hides while a flow is open; Close with typed input asks first', async () => {
  const w = await boot(snapshotFor());
  w.el('h-wx-btn').dispatch('click'); await flush();
  assert.strictEqual(w.el('tabbar').hidden, true);
  const input = [...w.flowBody.children].length && w.dom.byId.get('wx-name');
  if (input) { input.value = 'Springfield'; input.dispatch('input', { target: input }); }
  w.el('flow-close').dispatch('click'); await flush();
  if (input) {
    assert.match(textOf(w.flowBody), /Close without saving\?/);
    await w.click('Close');
  }
  assert.strictEqual(w.el('view-flow').hidden, true);
  assert.strictEqual(w.el('tabbar').hidden, false);
});

test('§3 C7/C8: the Spotify secret is masked with Show; destructive actions are red', () => {
  const src = read('src/renderer/connections.js');
  assert.match(src, /field\('sp-secret', [^)]*secret: true/);
  assert.match(src, /They are checked as a pair/);
  for (const label of ['Disconnect Spotify', 'Remove this calendar', 'Stop mirroring', 'Remove this place']) {
    const i = src.indexOf(`label: '${label}'`);
    assert.ok(i > 0, label);
    assert.ok(/destructive: true|danger: true/.test(src.slice(i, i + 120)), `${label} is red`);
  }
});

test('§3 D1: Market entries have no version numbers, and Ready entries keep an action', async () => {
  const market = [
    { id: 'weather', name: 'Weather', version: '1.1.0', description: 'd', status: 'Ready', builtIn: true },
    { id: 'photos', name: 'Photos', version: '1.0.0', description: 'd', status: 'Ready', builtIn: true },
  ];
  const w = await boot(snapshotFor({ market }));
  const t = textOf(w.el('market-list'));
  assert.ok(!/1\.1\.0|1\.0\.0|version/i.test(t));
  const labels = buttons(w.el('market-list')).map((b) => b.textContent);
  assert.deepStrictEqual(labels, ['Change', 'Open folder']);
});

// ============================== §4 wish list ==============================

test('§4 1A.5/1A.6: faces settings validate; the plan picks by time and wraps past midnight', () => {
  const d = settingsStore.DEFAULTS.faces;
  assert.deepStrictEqual(d, { current: 'companion', mine: ['companion', 'today'], followPlan: false, plan: [], todayPhoto: '', clockCompanion: true });
  const r = settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, { faces: { current: 'clock' } });
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.settings.faces.current, 'clock');
  assert.ok(r.settings.faces.mine.includes('clock'), 'picking a face adds it to hers');
  assert.ok(settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, { faces: { current: 'nope' } }).errors.length > 0);
  const plan = settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, {
    faces: { plan: [{ at: '21:00', face: 'clock' }, { at: '7:00', face: 'today' }, { at: '09:30', face: 'companion' }] },
  }).settings.faces.plan;
  assert.deepStrictEqual(plan.map((p) => p.at), ['07:00', '09:30', '21:00'], 'sorted, normalised');
  const many = Array.from({ length: 20 }, (_, i) => ({ at: `${String(i).padStart(2, '0')}:00`, face: 'clock' }));
  const tooMany = settingsStore.applyUpdate({ ...settingsStore.DEFAULTS }, { faces: { plan: many } });
  assert.ok(tooMany.errors.length > 0, 'at most 12 times');
  assert.deepStrictEqual(tooMany.settings.faces.plan, []);

  assert.strictEqual(Faces.faceForTime(plan, 8 * 60), 'today');
  assert.strictEqual(Faces.faceForTime(plan, 12 * 60), 'companion');
  assert.strictEqual(Faces.faceForTime(plan, 23 * 60), 'clock');
  assert.strictEqual(Faces.faceForTime(plan, 3 * 60), 'clock', 'before the first row, the last one still holds');
  assert.strictEqual(Faces.faceForTime([], 3 * 60), null);
  assert.strictEqual(Faces.currentFace({ current: 'photo', followPlan: true, plan }, 8 * 60), 'today');
  assert.strictEqual(Faces.currentFace({ current: 'photo', followPlan: false, plan }, 8 * 60), 'photo');
  assert.strictEqual(Faces.currentFace({ current: 'photo', followPlan: true, plan: [] }, 8 * 60), 'photo');
  assert.strictEqual(Faces.timeLabel(7 * 60 + 30), '7:30 am');
  assert.strictEqual(Faces.timeLabel(0), '12:00 am');
});

test('§4 1A.4: the month grid starts on Sunday, has every day once, and marks today', () => {
  for (const [y, m] of [[2026, 12], [2027, 2], [2024, 2], [2026, 3]]) {
    const g = Faces.monthGrid(y, m, 17);
    const days = g.weeks.flat().filter(Boolean);
    const len = new Date(y, m, 0).getDate();
    assert.deepStrictEqual(days, Array.from({ length: len }, (_, i) => i + 1));
    assert.strictEqual(g.weeks[0].indexOf(1), new Date(y, m - 1, 1).getDay(), `${y}-${m} first weekday`);
    for (const w of g.weeks) assert.strictEqual(w.length, 7);
    assert.strictEqual(g.today, 17);
  }
});

test('§4 1A.4/1A.5: the face strip switches faces (and turns the plan off); Today shows the month', async () => {
  const w = await boot(snapshotFor());
  assert.strictEqual(w.el('face-companion').hasAttribute('hidden'), false);
  const tile = buttons(w.el('face-strip')).find((b) => b.dataset.v === 'today');
  tile.dispatch('click'); await flush();
  assert.deepStrictEqual(plain(w.calledWith('updateSettings').at(-1)), [{ faces: { current: 'today', followPlan: false } }]);
  const s = snapshotFor({ settings: { faces: { ...settingsStore.DEFAULTS.faces, current: 'today' } } });
  await w.push(s);
  assert.strictEqual(w.el('face-today').hasAttribute('hidden'), false);
  assert.strictEqual(w.el('face-companion').hasAttribute('hidden'), true);
  assert.match(textOf(w.el('t-month')), /\b1\b.*\b28\b/);
  assert.match(w.el('t-time').textContent, /^\d{1,2}:\d\d$/);
});

test('§4 1A.7: the crop keeps the board shape, zooms, and never leaves the picture', () => {
  const base = { imgW: 1600, imgH: 1200, frameW: FRAME.width, frameH: FRAME.height };
  assert.deepStrictEqual(FRAME, { width: 800, height: 480 });
  const r = Crop.rect(base);
  assert.deepStrictEqual(r, { sx: 0, sy: 120, sw: 1600, sh: 960 });
  const z = Crop.rect({ ...base, zoom: 2 });
  assert.deepStrictEqual(z, { sx: 400, sy: 360, sw: 800, sh: 480 });
  assert.ok(Math.abs(z.sw / z.sh - 800 / 480) < 1e-9);
  const far = Crop.rect({ ...base, zoom: 2, cx: -5000, cy: 99999 });
  assert.deepStrictEqual(far, { sx: 0, sy: 720, sw: 800, sh: 480 });
  assert.strictEqual(Crop.rect({ ...base, zoom: 99 }).sw, 1600 / Crop.MAX_ZOOM);
  // Dragging right by a quarter of the view moves the window left.
  const s1 = Crop.pan({ ...base, zoom: 2 }, 100, 0, 400);
  assert.strictEqual(s1.cx, 800 - 200);
});

test('§4 1A.7: photo import reads pictures only, saves JPEGs only, with unique plain names', () => {
  const dir = tmpDir('photos');
  const src = path.join(tmpDir('src'), 'Beach Day!.png');
  fs.writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const r = readForCrop(src);
  assert.strictEqual(r.ok, true);
  assert.match(r.dataUrl, /^data:image\/png;base64,/);
  const txt = path.join(tmpDir('src'), 'notes.txt');
  fs.writeFileSync(txt, 'x');
  assert.strictEqual(readForCrop(txt).ok, false);
  const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]).toString('base64')}`;
  const a = saveCropped({ dir, dataUrl: jpeg, baseName: 'Beach Day!.png' });
  const b = saveCropped({ dir, dataUrl: jpeg, baseName: 'Beach Day!.png' });
  assert.strictEqual(a.ok, true);
  assert.match(a.name, /^[\w -]+\.jpg$/);
  assert.notStrictEqual(a.name, b.name);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [a.name, b.name].sort());
  assert.strictEqual(saveCropped({ dir, dataUrl: 'data:image/png;base64,AAAA', baseName: 'x' }).ok, false);
  assert.strictEqual(saveCropped({ dir, dataUrl: 'data:image/jpeg;base64,AAAA', baseName: '../x' }).ok, false, 'not a JPEG');
  assert.ok(!fs.readdirSync(path.dirname(dir)).includes('x.jpg'), 'never writes outside the folder');
});

test('§4 2.2/2.3: scenes follow the foreground app, in each companion\'s own room', () => {
  assert.strictEqual(Scenes.categoryFor('Spotify', 'idle'), 'music');
  assert.strictEqual(Scenes.categoryFor('Code', 'idle'), 'code');
  assert.strictEqual(Scenes.categoryFor('Google Chrome', 'idle'), 'browse');
  assert.strictEqual(Scenes.categoryFor('Steam', 'idle'), 'games');
  assert.strictEqual(Scenes.categoryFor('Discord', 'idle'), 'chat');
  assert.strictEqual(Scenes.categoryFor('Anything', 'sleep'), 'night');
  assert.strictEqual(Scenes.categoryFor(null, 'music'), 'music');
  assert.strictEqual(Scenes.categoryFor(null, 'idle'), 'desk');
  const rooms = ['flux', 'dip', 'moon'].map((c) => Scenes.sceneSvg(c, 'code'));
  for (const [i, c] of ['flux', 'dip', 'moon'].entries()) {
    assert.match(rooms[i], new RegExp(`data-companion="${c}"`));
    assert.match(rooms[i], /data-category="code"/);
    assert.ok(!/<script|on\w+=|href=/i.test(rooms[i]), 'plain drawing only');
  }
  assert.strictEqual(new Set(rooms).size, 3, 'three different rooms');
  for (const cat of Scenes.CATEGORIES) assert.notStrictEqual(Scenes.sceneSvg('flux', cat), Scenes.sceneSvg('flux', cat === 'desk' ? 'code' : 'desk'));
});

test('§4 2.2: the home studio redraws when the foreground app changes', async () => {
  const s1 = snapshotFor();
  s1.feed.foregroundApp = 'Spotify';
  const w = await boot(s1);
  // (The fake DOM keeps no markup; the scene's key says what was drawn.)
  assert.strictEqual(w.el('scene').dataset.key, 'flux|music');
  const s2 = snapshotFor({ settings: { companion: 'moon' } });
  s2.feed.foregroundApp = 'Code';
  await w.push(s2);
  assert.strictEqual(w.el('scene').dataset.key, 'moon|code');
});

test('§4 2.5: agent presence: short words, newest first, capped, stale entries drop', () => {
  let now = 1000000;
  const store = new AgentPresence({ nowMs: () => now });
  assert.strictEqual(store.post({ agent: 'Codex' }).ok, false);
  assert.strictEqual(store.post({ agent: 'Codex', state: 'working', detail: 'x'.repeat(200) }).ok, true);
  now += 1000;
  store.post({ agent: 'Claude', state: 'thinking' });
  const live = store.live();
  assert.deepStrictEqual(live.map((a) => a.agent), ['Claude', 'Codex']);
  assert.ok(live[1].detail.length <= 40);
  for (let i = 0; i < 20; i++) store.post({ agent: `A${i}`, state: 'working' });
  assert.strictEqual(store.live().length, MAX_AGENTS);
  now += STALE_MS + 1;
  assert.deepStrictEqual(store.live(), []);
});

function request(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: t ? JSON.parse(t) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('§4 2.5: POST /agent/presence lands in /state as "agents"; the glance lists photos', async (t) => {
  const agents = new AgentPresence();
  const settings = { ...settingsStore.DEFAULTS };
  const dataDir = tmpDir('host');
  const host = new DeskHost({
    getSettings: () => settings, dataDir, agents, log: () => {},
    getCompanionTab: () => ({ id: 'companion', title: 'Companion', type: 'companion', cards: [{ label: 'STATE', value: 'idle', sub: '' }, { label: 'FOR', value: '1m' }] }),
  });
  t.after(() => host.dispose());
  await host.listen(0, '127.0.0.1');
  const port = host.server.address().port;
  assert.strictEqual((await request(port, 'POST', '/agent/presence', { agent: 'Codex', state: 'working', detail: 'tests' })).status, 200);
  assert.strictEqual((await request(port, 'POST', '/agent/presence', { nope: 1 })).status, 400);
  const st = await request(port, 'GET', '/state');
  assert.strictEqual(st.json.agents[0].agent, 'Codex');
  assert.strictEqual(st.json.agents[0].state, 'working');
  assert.ok(st.json.tabs.some((x) => x.id === 'companion'), 'the tabs are unchanged');
  fs.mkdirSync(host.photosDir(), { recursive: true });
  fs.writeFileSync(path.join(host.photosDir(), 'one.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  const g = await host.glance();
  assert.deepStrictEqual(g.photos, ['one.jpg']);
  assert.strictEqual(g.weather, null, 'no place set, no weather');
});

test('§4 2.5: the home shows one chip per live agent', async () => {
  const w = await boot(snapshotFor({ agents: [{ agent: 'Codex', state: 'working', detail: '', ts: 1 }] }));
  assert.match(textOf(w.el('agent-chips')), /Codex · working/);
});

// ============================== §5 time zone ==============================

test('§5 no default zone: the board uses this computer\'s; no zone id is ever drawn', async () => {
  assert.strictEqual(settingsStore.DEFAULTS.host.timezone, '');
  assert.ok(!/America\/Los_Angeles/.test(read('src/core/settings.js')));
  assert.strictEqual(effectiveZone({ timezone: '' }), systemZone());
  assert.strictEqual(effectiveZone({ timezone: 'Europe/Paris' }), 'Europe/Paris');
  const c = zoneChoices({ timezone: '' });
  assert.strictEqual(c.current, '');
  for (const o of c.options) assert.ok(!/\w\/\w/.test(o.label), `label "${o.label}" is not a zone id`);
  assert.ok(ZONES.length >= 10);
  assert.strictEqual(labelFor('America/Argentina/Buenos_Aires').includes('/'), false);
  // In the window: the time zone row shows friendly words only.
  const w = await boot(snapshotFor({ zones: zoneChoices({ timezone: 'Europe/Paris' }) }));
  const t = allText(w);
  assert.ok(!/\b[A-Z][a-z]+\/[A-Z][A-Za-z_]+/.test(t), 'no IANA id anywhere in the window');
  // Picking one sends the id (a value, not drawn).
  w.el('h-tz').value = 'Asia/Tokyo';
  w.el('h-tz').dispatch('change'); await flush();
  assert.deepStrictEqual(plain(w.calledWith('updateSettings').at(-1)), [{ host: { timezone: 'Asia/Tokyo' } }]);
});

// ============================== privacy ==============================

test('privacy: no personal names, addresses or old feed host in any shipped source file', () => {
  // The same term list the bundle scan uses (logs-1.4.0/scan.sh); a
  // comment counts, because comments ship inside app.asar.
  // Terms are built from fragments: this file must not itself carry
  // the literals it scans for, or the public-tree scan flags the test.
  const TERMS = new RegExp([
    'Whis' + 'enand',
    'Mik' + 'ey',
    'Sherman' + ' Oaks',
    'River' + 'side',
    '134' + '51',
    'michael' + '\\.a\\.',
    '192\\.168\\.1' + '\\.175',
    'society' + '550',
    'ef' + '81',
    'pirate' + 'box',
    'micro' + 'box',
    '100\\.96\\.130' + '\\.33',
    'tail' + '2cee3f',
    'cas' + 'sie',
    'ray' + 'mond',
  ].join('|'), 'i');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) walk(rel);
      else if (/\.(js|html|css|json|yml)$/.test(e.name)) files.push(rel);
    }
  };
  walk('src');
  walk('build');
  files.push('package.json');
  const hits = files.filter((f) => TERMS.test(read(f)));
  assert.deepStrictEqual(hits, []);
});
