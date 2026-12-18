'use strict';
// ---------------------------------------------------------------------------
// Pins for the v1.3.1 stage (spec: CLAUDE-app-1.3.1.md):
//   - calendar: the address is tested before it saves. A pass saves (and
//     the saved state shows what was found); a fail saves nothing and
//     says why in plain words, for each failure kind;
//   - weather: a place is looked up by name and picked from a list; the
//     coordinates come from the lookup, never from the window, and the
//     saved state shows the place's name;
//   - the old typed fields (calendar address, latitude/longitude) are
//     gone from Settings, and the window's general save cannot set them.
// Several of these fail against 1.3.0 on purpose: there, the address
// and the coordinates were typed fields saved untested.
// Fixtures are generic (Springfield, calendar.example); no real place
// or person is baked into anything.
// Run: npm test
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const settingsStore = require('../src/core/settings');
const { testCalendarAddress, normaliseAddress } = require('../src/core/calcheck');
const { searchPlaces, toPlace } = require('../src/core/places');
const {
  connectCalendar, calendarStatus, removeCalendar, PlacePicker, removeWeatherPlace, fromWindow,
} = require('../src/core/guided');
const {
  textOf, inputs, buttons, button, stepOf, titleOf, resultOf, primaryOf, snapshotFor, boot, flush, read,
} = require('./support/window');

const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dh-131-${tag}-`));
const plain = (x) => JSON.parse(JSON.stringify(x));

// A real settings file in a temp dir, updated the way main.js does it.
function settingsHarness(dir) {
  let settings = settingsStore.loadForLaunch(dir).settings;
  return {
    dir,
    getSettings: () => settings,
    updateSettings: async (u) => {
      const r = settingsStore.applyUpdate(settings, u);
      settings = r.settings;
      settingsStore.save(dir, settings);
      return { errors: r.errors };
    },
    onDisk: () => JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')),
  };
}

// ------------------------------ fixtures -------------------------------

const NOW = Date.UTC(2030, 0, 10, 12, 0, 0); // a fixed "now" for event counts
function ics({ name = 'Team calendar', events = 3 } = {}) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//EN'];
  if (name) lines.push(`X-WR-CALNAME:${name}`);
  // The first event is the day before NOW (past); the rest are one a
  // day from the day after NOW (Jan 11, 12, ...), all at 15:00 UTC.
  for (let i = 0; i < events; i++) {
    const ymd = i === 0 ? '20300109' : `203001${String(10 + i).padStart(2, '0')}`;
    lines.push('BEGIN:VEVENT', `UID:e${i}@example`, `SUMMARY:Event ${i + 1}`,
      `DTSTART:${ymd}T150000Z`, `DTEND:${ymd}T160000Z`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}
const fetchRawWith = (answer) => async () => {
  if (answer instanceof Error) throw answer;
  return answer;
};
const netErr = (code) => Object.assign(new Error('fetch failed'), { code });
const OK_URL = 'https://calendar.example/feeds/abc123/basic.ics';

// =========================== calendar: core ============================

test('calendar address: pasted forms are cleaned; non-addresses refused without fetching', async () => {
  assert.strictEqual(normaliseAddress('  webcal://calendar.example/a.ics '), 'https://calendar.example/a.ics');
  assert.strictEqual(normaliseAddress('<https://calendar.example/a.ics>'), 'https://calendar.example/a.ics');
  for (const bad of ['', 'calendar', 'ftp://calendar.example/a.ics', 'https://calendar.example/a b.ics', 'javascript:alert(1)']) {
    assert.strictEqual(normaliseAddress(bad), null, `refuses ${bad}`);
  }
  let fetched = 0;
  const r = await testCalendarAddress('my calendar', { fetchRaw: async () => { fetched++; return {}; } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.kind, 'not-an-address');
  assert.match(r.text, /^That is not a web address/);
  assert.strictEqual(fetched, 0);
});

test('calendar test: a pass names the calendar, counts events and gives the next one', async () => {
  const r = await testCalendarAddress(OK_URL, {
    fetchRaw: fetchRawWith({ status: 200, text: ics({ events: 4 }), contentType: 'text/calendar' }),
    nowMs: NOW, zone: 'UTC', days: 14,
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.name, 'Team calendar');
  assert.strictEqual(r.total, 4);
  assert.strictEqual(r.upcoming, 3, 'the past event is not upcoming');
  assert.strictEqual(r.next.title, 'Event 2');
  assert.strictEqual(r.url, OK_URL);
  // A calendar without its own name is called by its site.
  const unnamed = await testCalendarAddress(OK_URL, {
    fetchRaw: fetchRawWith({ status: 200, text: ics({ name: '' }) }), nowMs: NOW,
  });
  assert.strictEqual(unnamed.name, 'calendar.example');
});

test('calendar test: every failure kind, in plain words, naming the site and never the address', async () => {
  const cases = [
    [netErr('ENOTFOUND'), 'unreachable', /^No website called calendar\.example was found/],
    [netErr('ETIMEDOUT'), 'unreachable', /did not answer within 10 seconds/],
    [netErr('ECONNREFUSED'), 'unreachable', /^Could not reach calendar\.example/],
    [{ status: 403, text: '' }, 'private', /says this calendar is private/],
    [{ status: 404, text: '' }, 'not-found', /has no calendar at that address/],
    [{ status: 500, text: '' }, 'server', /answered with an error \(500\)/],
    [{ status: 200, text: '<!doctype html><html>sign in</html>', contentType: 'text/html' }, 'not-a-calendar', /opens a web page on calendar\.example, not a calendar file/],
    [{ status: 200, text: 'hello', contentType: 'text/plain' }, 'not-a-calendar', /is not a calendar file/],
    [{ status: 200, text: ics({ events: 0 }) }, 'empty', /has no events at all/],
  ];
  for (const [answer, kind, words] of cases) {
    const r = await testCalendarAddress(OK_URL, { fetchRaw: fetchRawWith(answer), nowMs: NOW });
    assert.strictEqual(r.ok, false, kind);
    assert.strictEqual(r.kind, kind);
    assert.match(r.text, words);
    assert.ok(!r.text.includes('abc123'), 'the private part of the address is never echoed');
  }
});

test('calendar test: the real fetch path, against a local server (pass, 404, closed port)', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/cal.ics') { res.writeHead(200, { 'content-type': 'text/calendar' }); res.end(ics()); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const ok = await testCalendarAddress(`http://127.0.0.1:${port}/cal.ics`, { nowMs: NOW });
    assert.strictEqual(ok.ok, true, ok.text);
    assert.strictEqual(ok.name, 'Team calendar');
    const missing = await testCalendarAddress(`http://127.0.0.1:${port}/nope.ics`, { nowMs: NOW });
    assert.strictEqual(missing.kind, 'not-found');
  } finally {
    await new Promise((r) => server.close(r));
  }
  // The port is closed now: nothing answers.
  const closed = await testCalendarAddress(`http://127.0.0.1:${port}/cal.ics`, { nowMs: NOW });
  assert.strictEqual(closed.kind, 'unreachable');
});

test('calendar connect: a pass saves (on disk); a fail saves nothing and keeps what was there', async () => {
  const s = settingsHarness(tmpDir('cal'));
  let answer = { status: 200, text: ics() };
  const deps = { ...s, test: (a) => testCalendarAddress(a, { fetchRaw: async () => answer, nowMs: NOW }) };

  // Fail first: nothing saved.
  answer = { status: 404, text: '' };
  const bad = await connectCalendar({ address: OK_URL }, deps);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.saved, false);
  assert.strictEqual(s.getSettings().host.calendar.icsUrl, '');

  // Pass: saved, with the name it found, and it is on disk.
  answer = { status: 200, text: ics() };
  const good = await connectCalendar({ address: `  webcal://calendar.example/feeds/abc123/basic.ics ` }, deps);
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.saved, true);
  assert.strictEqual(s.onDisk().host.calendar.icsUrl, OK_URL);
  assert.strictEqual(s.onDisk().host.calendar.name, 'Team calendar');

  // Replacing with an address that fails keeps the working one.
  answer = { status: 200, text: '<html></html>', contentType: 'text/html' };
  const replace = await connectCalendar({ address: 'https://other.example/x.ics' }, deps);
  assert.strictEqual(replace.ok, false);
  assert.strictEqual(s.onDisk().host.calendar.icsUrl, OK_URL, 'a failed replacement does not touch the saved calendar');

  // Status re-tests the saved one; remove clears it on disk.
  answer = { status: 200, text: ics() };
  const st = await calendarStatus(deps);
  assert.strictEqual(st.connected, true);
  assert.strictEqual(st.name, 'Team calendar');
  assert.strictEqual(st.live.ok, true);
  const gone = await removeCalendar(deps);
  assert.strictEqual(gone.ok, true);
  assert.strictEqual(s.onDisk().host.calendar.icsUrl, '');
  assert.strictEqual(s.onDisk().host.calendar.name, '');
  assert.deepStrictEqual(await calendarStatus(deps), { connected: false });
});

// =========================== weather: core =============================

// A fake geocoder answer shaped like Open-Meteo's, generic places only.
const SPRINGFIELDS = {
  results: [
    { id: 101, name: 'Springfield', admin1: 'Illinois', admin2: 'Sangamon', country: 'United States', latitude: 39.80172, longitude: -89.64371 },
    { id: 102, name: 'Springfield', admin1: 'Missouri', admin2: 'Greene', country: 'United States', latitude: 37.21533, longitude: -93.29824 },
    { id: 103, name: 'Springfield', admin1: 'Missouri', admin2: 'Other', country: 'United States', latitude: 37.1, longitude: -93.1 },
    { id: 104, name: 'Broken', latitude: 'x', longitude: 1 },
  ],
};

test('place lookup: one request per search, identifies the app, maps name + region; misses and failures in words', async () => {
  const calls = [];
  const fetchJson = async (url, headers) => { calls.push({ url, headers }); return { status: 200, json: SPRINGFIELDS }; };
  const r = await searchPlaces('  Springfield ', { fetchJson, appVersion: '1.3.1' });
  assert.strictEqual(calls.length, 1, 'exactly one lookup');
  assert.match(calls[0].url, /^https:\/\/geocoding-api\.open-meteo\.com\/v1\/search\?name=Springfield&count=10&/);
  assert.strictEqual(calls[0].headers['User-Agent'], 'DeskHub-Companion/1.3.1');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.places.map((p) => [p.name, p.region]), [
    ['Springfield', 'Illinois, United States'],
    ['Springfield', 'Missouri, United States'],
    ['Springfield', 'Missouri, United States'],
  ], 'unusable entries dropped');

  const none = await searchPlaces('Nowhereville', { fetchJson: async () => ({ status: 200, json: { generationtime_ms: 0.1 } }) });
  assert.deepStrictEqual(plain(none), { ok: true, places: [], text: '' }, 'no "results" key = nothing matched, not an error');
  const down = await searchPlaces('Springfield', { fetchJson: async () => { throw new Error('ENOTFOUND'); } });
  assert.strictEqual(down.ok, false);
  assert.match(down.text, /^Could not reach the place lookup/);
  const http500 = await searchPlaces('Springfield', { fetchJson: async () => ({ status: 500, json: null }) });
  assert.match(http500.text, /answered 500/);
  let fetched = 0;
  const short = await searchPlaces('S', { fetchJson: async () => { fetched++; return {}; } });
  assert.strictEqual(short.ok, false);
  assert.strictEqual(fetched, 0, 'too-short names never reach the service');
  assert.strictEqual(toPlace({ name: 'X', latitude: 200, longitude: 0 }), null, 'out-of-range coordinates refused');
});

test('place pick: the window gets names only; the coordinates saved are the lookup\'s, and the name is what shows', async () => {
  const s = settingsHarness(tmpDir('wx'));
  const picker = new PlacePicker({ search: (n) => searchPlaces(n, { fetchJson: async () => ({ status: 200, json: SPRINGFIELDS }) }) });
  const found = await picker.find('Springfield');
  assert.strictEqual(found.ok, true);
  for (const p of found.places) {
    assert.deepStrictEqual(Object.keys(p).sort(), ['area', 'id', 'name', 'region'], 'no coordinates go to the window');
  }
  const r = await picker.pick('102', s);
  assert.deepStrictEqual(plain(r), { ok: true, place: { name: 'Springfield', region: 'Missouri, United States' } });
  const w = s.onDisk().host.weather;
  assert.deepStrictEqual([w.latitude, w.longitude, w.location, w.region],
    [37.21533, -93.29824, 'Springfield', 'Missouri, United States']);

  // An id that is not in the last search's list is refused, saving nothing.
  const stale = await picker.pick('999', s);
  assert.strictEqual(stale.ok, false);
  assert.match(stale.text, /no longer in the list/);
  assert.strictEqual(s.onDisk().host.weather.latitude, 37.21533);

  const removed = await removeWeatherPlace(s);
  assert.strictEqual(removed.ok, true);
  const after = s.onDisk().host.weather;
  assert.deepStrictEqual([after.latitude, after.longitude, after.location, after.region], [null, null, '', '']);
});

test('the window\'s general save cannot set the calendar address or the weather place', () => {
  const update = {
    host: {
      timezone: 'UTC',
      calendar: { icsUrl: 'https://calendar.example/untested.ics', name: 'x', days: 5 },
      weather: { latitude: 1, longitude: 2, location: 'Typed', region: 'r' },
      shortcuts: { items: [] },
    },
  };
  const out = fromWindow(update);
  assert.deepStrictEqual(out.host.calendar, { days: 5 });
  assert.deepStrictEqual(out.host.weather, {});
  assert.strictEqual(out.host.timezone, 'UTC', 'everything else passes through');
  assert.deepStrictEqual(fromWindow({ override: 'busy' }), { override: 'busy' });
  // main.js routes the window's save through it.
  assert.match(read('src/main.js'), /ipcMain\.handle\('update-settings', \(_e, update\) => updateSettings\(fromWindow\(update \|\| \{\}\)\)\)/);
});

// ====================== Settings: the old fields are gone ======================

test('Settings has no typed calendar address or coordinates; rows show names, never numbers or the address', async () => {
  const html = read('src/renderer/index.html');
  for (const gone of ['h-cal-url', 'h-wx-lat', 'h-wx-lon', 'h-wx-loc']) {
    assert.ok(!html.includes(`id="${gone}"`), `${gone} removed from Settings`);
  }
  const snap = snapshotFor();
  snap.settings = {
    ...snap.settings,
    host: {
      ...snap.settings.host,
      weather: { latitude: 39.80172, longitude: -89.64371, location: 'Springfield', region: 'Illinois, United States' },
      calendar: { ...snap.settings.host.calendar, icsUrl: OK_URL, name: 'Team calendar' },
    },
  };
  snap.host.status = { ...snap.host.status, weather: 'set', calendar: 'reading the calendar web address' };
  const w = await boot(snap);
  assert.strictEqual(w.el('h-wx-status').textContent, 'Springfield');
  assert.strictEqual(w.el('h-wx-btn').textContent, 'Change');
  assert.strictEqual(w.el('h-cal-status').textContent, 'Team calendar');
  assert.strictEqual(w.el('h-cal-btn').textContent, 'Manage');
  // Every element the page has (the fake DOM keeps index.html's elements
  // flat, so read them all rather than walk one container).
  const settingsText = [...w.dom.byId.values()].map((n) => textOf(n)).join(' ');
  assert.ok(!/Weather: |Calendar: /.test(textOf(w.el('h-lines'))), 'no second status line under the rows');
  assert.match(settingsText, /Springfield/, 'the check reads the real page text');
  assert.ok(!/39\.8|89\.6/.test(settingsText), 'no coordinates on screen');
  assert.ok(!settingsText.includes('abc123'), 'no calendar address on screen');

  // Nothing set yet: the rows say so and offer the flows.
  const w2 = await boot(snapshotFor());
  assert.strictEqual(w2.el('h-wx-status').textContent, 'No place yet');
  assert.strictEqual(w2.el('h-wx-btn').textContent, 'Pick your place');
  assert.strictEqual(w2.el('h-cal-status').textContent, 'Not connected');
  assert.strictEqual(w2.el('h-cal-btn').textContent, 'Add a calendar');
});

// ============================ calendar flow ============================

test('calendar flow: intro → where → paste and test; a fail saves nothing and retries; a pass shows what was found', async () => {
  let answer = { ok: false, kind: 'not-a-calendar', saved: false, text: 'That address opens a web page on calendar.example, not a calendar file. Look for the address marked iCal or ICS in the calendar\'s settings' };
  const w = await boot(snapshotFor(), {
    calendarStatus: { connected: false },
    calendarConnect: () => answer,
    pasteText: `  ${OK_URL}  `,
  });
  const inputSteps = new Set();
  const note = () => { if (inputs(w.flowBody).length) inputSteps.add(stepOf(w.flowBody)); };

  w.el('h-cal-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'intro'); note();
  assert.strictEqual(titleOf(w.flowBody), 'Show your calendar on the desk');
  await w.click('Add a calendar');
  assert.strictEqual(stepOf(w.flowBody), 'where'); note();
  assert.match(textOf(w.flowBody), /Step 1 of 2 · Find the address/);
  assert.match(textOf(w.flowBody), /Secret address in iCal format/);
  await w.click('I have copied it');
  assert.strictEqual(stepOf(w.flowBody), 'paste'); note();
  assert.match(textOf(w.flowBody), /Step 2 of 2 · Test the address/);

  // Empty: asks, without calling the main process.
  await w.click('Test this calendar');
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'bad', text: 'Paste the address first' });
  assert.strictEqual(w.calledWith('calendarConnect').length, 0);

  // The Paste button fills the box from the clipboard.
  await w.click('Paste');
  assert.strictEqual(w.dom.document.getElementById('cal-url').value, OK_URL);

  // Fail: plain words, "Nothing was saved", one retry, the address kept.
  await w.click('Test this calendar');
  assert.strictEqual(stepOf(w.flowBody), 'paste');
  assert.strictEqual(titleOf(w.flowBody), 'That address did not work');
  assert.strictEqual(resultOf(w.flowBody).tone, 'bad');
  assert.match(resultOf(w.flowBody).text, /not a calendar file.*\. Nothing was saved$/);
  assert.strictEqual(primaryOf(w.flowBody).textContent, 'Test again');
  assert.strictEqual(w.dom.document.getElementById('cal-url').value, OK_URL, 'the pasted address survives a failed test');
  assert.ok(!/save anyway|skip/i.test(textOf(w.flowBody)), 'no untested way out');

  // Pass.
  answer = { ok: true, saved: true, url: OK_URL, site: 'calendar.example', name: 'Team calendar', total: 12, upcoming: 3, days: 14, next: { title: 'Planning', startMs: Date.UTC(2030, 0, 11, 15, 0) } };
  await w.click('Test again');
  assert.deepStrictEqual(plain(w.calledWith('calendarConnect')), [[OK_URL], [OK_URL]]);
  assert.strictEqual(stepOf(w.flowBody), 'connected');
  assert.strictEqual(titleOf(w.flowBody), 'Connected to Team calendar');
  assert.match(textOf(w.flowBody), /12 events in this calendar, 3 in the next 14 days/);
  assert.match(textOf(w.flowBody), /Next: Planning · \w{3} 11 Jan, \d\d:\d\d/);
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'ok', text: 'The calendar passed the test and is saved on this computer' });
  assert.deepStrictEqual([...inputSteps], ['paste'], 'the paste step is the only one with a box');
});

test('calendar flow: opened while connected shows the saved calendar (live re-test); replace and remove', async () => {
  const w = await boot(snapshotFor(), {
    calendarStatus: { connected: true, name: 'Team calendar', live: { ok: false, kind: 'unreachable', text: 'Could not reach calendar.example. Check this computer\'s internet connection and try again' } },
    calendarRemove: { ok: true, text: '' },
  });
  w.el('h-cal-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'connected');
  assert.strictEqual(titleOf(w.flowBody), 'Connected to Team calendar');
  assert.match(textOf(w.flowBody), /Saved, but reading it just now failed: Could not reach calendar\.example.*The board keeps the last good copy/);

  await w.click('Use another calendar');
  assert.strictEqual(stepOf(w.flowBody), 'paste');
  assert.strictEqual(w.dom.document.getElementById('cal-url').value, '', 'a fresh box for the new address');
  await w.click('Back');
  assert.strictEqual(stepOf(w.flowBody), 'connected');
  await w.click('Remove this calendar'); // 1.4.0 (C8): says what it removes
  assert.strictEqual(stepOf(w.flowBody), 'remove');
  await w.click('Remove this calendar');
  assert.strictEqual(w.calledWith('calendarRemove').length, 1);
  assert.strictEqual(stepOf(w.flowBody), 'removed');
  assert.strictEqual(titleOf(w.flowBody), 'The calendar is removed');
});

// ============================ weather flow =============================

const PICKS = [
  { id: '101', name: 'Springfield', region: 'Illinois, United States', area: 'Sangamon' },
  { id: '102', name: 'Springfield', region: 'Missouri, United States', area: 'Greene' },
  { id: '103', name: 'Springfield', region: 'Missouri, United States', area: 'Other' },
];

test('weather flow: name → pick list (told apart) → picked by id → "Weather for X"; no numbers anywhere', async () => {
  let lookup = { ok: true, text: '', places: [] };
  const w = await boot(snapshotFor(), {
    searchPlaces: () => lookup,
    pickPlace: { ok: true, place: { name: 'Springfield', region: 'Missouri, United States' } },
  });
  w.el('h-wx-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'search');
  assert.match(textOf(w.flowBody), /Step 1 of 2 · Your place/);
  assert.deepStrictEqual(inputs(w.flowBody).map((n) => n.id), ['wx-name'], 'one box: a place name');

  await w.click('Look it up');
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'bad', text: 'Type a town or city first' });
  assert.strictEqual(w.calledWith('searchPlaces').length, 0);

  const box = w.dom.document.getElementById('wx-name');
  box.value = 'Springfeld'; box.dispatch('input');
  await w.click('Look it up');
  assert.strictEqual(stepOf(w.flowBody), 'search');
  assert.match(resultOf(w.flowBody).text, /^No place called Springfeld was found/);

  lookup = { ok: true, text: '', places: PICKS };
  const box2 = w.dom.document.getElementById('wx-name');
  box2.value = 'Springfield'; box2.dispatch('input');
  await w.click('Look it up');
  assert.deepStrictEqual(plain(w.calledWith('searchPlaces')), [['Springfeld'], ['Springfield']], 'one lookup per press');
  assert.strictEqual(stepOf(w.flowBody), 'pick');
  assert.match(textOf(w.flowBody), /Step 2 of 2 · Pick it/);
  assert.deepStrictEqual(resultOf(w.flowBody), { tone: 'ok', text: 'Found 3 places called Springfield. Pick yours' });
  const text = textOf(w.flowBody);
  assert.match(text, /Illinois, United States/);
  assert.match(text, /Greene, Missouri, United States/, 'same name and region: the smaller area tells them apart');
  assert.ok(!/Sangamon/.test(text), 'the area shows only where it is needed');
  assert.strictEqual(primaryOf(w.flowBody).disabled, true, 'nothing picked yet');

  const second = buttons(w.flowBody).filter((b) => b.className.startsWith('pick'))[1];
  second.dispatch('click'); await flush();
  assert.strictEqual(primaryOf(w.flowBody).disabled, false);
  await w.click('Use this place');
  assert.deepStrictEqual(plain(w.calledWith('pickPlace')), [['102']], 'only the id goes back');
  assert.strictEqual(stepOf(w.flowBody), 'set');
  assert.strictEqual(titleOf(w.flowBody), 'Weather for Springfield');
  assert.match(textOf(w.flowBody), /Missouri, United States\. The board's weather card uses this place\./);
  assert.ok(!/-?\d+\.\d{2,}/.test(textOf(w.flowBody)), 'no coordinates shown');
});

test('weather flow: opened with a place set shows its name; change and remove', async () => {
  const snap = snapshotFor();
  snap.settings = {
    ...snap.settings,
    host: { ...snap.settings.host, weather: { latitude: 39.8, longitude: -89.6, location: 'Springfield', region: 'Illinois, United States' } },
  };
  const w = await boot(snap, { removePlace: { ok: true, text: '' } });
  w.el('h-wx-btn').dispatch('click'); await flush();
  assert.strictEqual(stepOf(w.flowBody), 'set');
  assert.strictEqual(titleOf(w.flowBody), 'Weather for Springfield');
  assert.match(textOf(w.flowBody), /Illinois, United States/);
  await w.click('Pick a different place');
  assert.strictEqual(stepOf(w.flowBody), 'search');
  await w.click('Back');
  await w.click('Remove this place');
  await w.click('Remove this place');
  assert.strictEqual(w.calledWith('removePlace').length, 1);
  assert.strictEqual(titleOf(w.flowBody), 'No place is set');
});

test('Market: weather and calendar open their guided flows', async () => {
  const snap = snapshotFor();
  snap.market = ['weather', 'calendar'].map((id) => ({ id, name: id, description: '', status: 'Not set up yet', builtIn: true }));
  const w = await boot(snap, { calendarStatus: { connected: false } });
  const btns = buttons(w.el('market-list'));
  assert.ok(btns.some((b) => b.textContent === 'Pick your place'));
  button(w.el('market-list'), 'Add a calendar').dispatch('click'); await flush();
  assert.strictEqual(w.el('view-flow').hidden, false);
  assert.strictEqual(stepOf(w.flowBody), 'intro');
  assert.strictEqual(titleOf(w.flowBody), 'Show your calendar on the desk');
});

// (The version pin moved to the current stage's test file, test/release-1.4.0.test.js.)

