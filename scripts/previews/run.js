'use strict';
// ---------------------------------------------------------------------------
// Window previews for design review (v1.3.0; calendar and weather flows
// added in v1.3.1). Draws the REAL window
// (src/renderer/index.html and its scripts) in Electron's headless
// Chromium, with a fake main process (preload.js here), clicks through
// each view and guided flow, and saves one PNG per screen into
// previews-1.4.0/ (earlier sets stay in previews-1.3.x/).
//
//   electron --ozone-platform=headless scripts/previews/run.js
//
// All data shown is made up and neutral: documentation addresses
// (192.0.2.x), a placeholder account name. Fonts: on this Linux build
// box the system sans stands in for Segoe UI / SF Pro, so letterforms
// differ from Windows and macOS; layout, colour and spacing are the
// app's own.
// ---------------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, nativeImage } = require('electron');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'previews-1.4.0');
const W = 480; // the window's minimum width since 1.4.0 (design pass C1)

const DEFAULT_SETTINGS = {
  mirrorHost: '', mirrorLabel: '', mirrorPort: 8780, feedPort: 8780, sleepRule: true, override: 'auto', companion: 'flux',
  host: {
    enabled: true, timezone: '',
    weather: { latitude: null, longitude: null, location: '' },
    calendar: { icsUrl: '', icsFile: 'calendar.ics', calendarFile: 'calendar.json', days: 5, maxCards: 6, icsRefreshMinutes: 15, staleHours: 24 },
    photos: { dir: 'photos', rotateSeconds: 60 },
    shortcuts: { items: [{ name: 'Mail', kind: 'url', target: 'https://mail.example.com/' }, { name: 'Music', kind: 'app', target: 'C:\\Program Files\\Music\\Music.exe' }] },
    spotify: { clientId: '', clientSecret: '' },
  },
  updates: { autoCheck: true },
  faces: { current: 'companion', mine: ['companion', 'today'], followPlan: false, plan: [], todayPhoto: '', clockCompanion: true },
};

function snap(o = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(o.settings || {}) };
  const state = o.state || 'idle';
  return {
    settings,
    mirror: o.mirror || { status: 'disconnected', host: '', port: 0, companion: null, lastOkAt: null },
    feed: {
      tab: {
        id: 'companion', title: 'Companion', type: 'companion', companion: settings.companion,
        cards: [{ label: 'STATE', value: state, sub: o.detail || 'Code' }, { label: 'FOR', value: '12m', sub: 'in this state' }],
      },
      listening: true, port: 8780, error: null, foregroundApp: o.app === undefined ? 'Code' : o.app, foregroundReason: 'foreground window',
    },
    host: {
      boardSetup: 'Your DeskHub finds this app by itself on this Wi-Fi',
      status: {
        weather: 'not set up', calendar: 'not set up', photos: '3 photos',
        shortcuts: 'none yet', spotify: o.spotifyOn ? 'connected' : 'not connected',
      },
      board: o.board || { seen: true, connected: true, lastSeenAt: Date.now() - 3000, address: '192.0.2.30' },
      dataDir: '', photosDir: 'C:\\Users\\you\\AppData\\Roaming\\DeskHub Companion\\deskhub-data\\photos',
    },
    updates: o.updates || { status: 'up-to-date', currentVersion: '1.4.0' },
    zones: { options: [{ value: '', label: "Automatic: Springfield" }, { value: 'America/Chicago', label: 'Chicago (Central)' }, { value: 'Europe/London', label: 'London' }], current: '' },
    zone: '',
    glance: o.glance || { weather: { place: 'Springfield', temp: '64°', sky: 'Partly cloudy' }, next: { title: 'Planning', when: '9:30 am', day: 'TOMORROW' }, photos: ['sunset.jpg', 'lake.jpg', 'garden.jpg'] },
    agents: o.agents || [],
    discovery: o.discovery || { status: 'ok', detail: 'announcement visible on 192.0.2.10' },
    market: [
      { id: 'weather', name: 'Weather', version: '1.0.0', description: 'Current conditions and the next few days for your place.', builtIn: true, status: 'Not set up yet' },
      { id: 'calendar', name: 'Calendar', version: '1.0.0', description: 'The next few days of your calendar, from a calendar feed.', builtIn: true, status: 'Not set up yet' },
      { id: 'shortcuts', name: 'Shortcuts', version: '1.0.0', description: 'Buttons on your board that open apps and websites on this computer.', builtIn: true, status: 'Ready' },
      { id: 'photos', name: 'Photos', version: '1.0.0', description: 'A slow photo frame from a folder on this computer.', builtIn: true, status: 'Ready' },
      { id: 'spotify', name: 'Spotify', version: '1.0.0', description: 'Music from your own Spotify account: now playing on the desk display, with play, pause and skip from the board.', builtIn: true, status: o.spotifyOn ? 'Ready' : 'Not set up yet' },
    ],
    collision: null,
    platform: 'win32',
  };
}

const spotifyStatus = (o = {}) => ({
  appSaved: false, connected: false, account: null, nowPlaying: null,
  signIn: { state: 'idle', error: '', at: 0 }, redirectUri: 'http://127.0.0.1:8780/plugin/spotify/callback', ...o,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One window per sequence, opened on a given snapshot.
async function open(initialSnap, height = 700) {
  const win = new BrowserWindow({
    width: W, height, show: false, useContentSize: true,
    webPreferences: {
      offscreen: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: false, nodeIntegration: false,
    },
  });
  // The headless backend starts every window at 1x1 and ignores the
  // constructor size; set it explicitly.
  win.setContentSize(W, height);
  win.webContents.setFrameRate(30);
  // Offscreen windows hand over every frame they draw through 'paint';
  // keep the latest one. (capturePage() returned empty frames here.)
  win.lastFrame = null;
  win.webContents.on('paint', (_e, _dirty, image) => { win.lastFrame = image; });
  // The snapshot must be in place before the page's first getSnapshot().
  win.webContents.on('dom-ready', () => {});
  await win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'), { query: { preview: '1' } }).catch(() => {});
  await js(win, `window.__preview.push(${JSON.stringify(initialSnap)})`);
  await js(win, `
    window.__click = (label) => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent === label && x.offsetParent !== null);
      if (!b) throw new Error('no visible button: ' + label);
      b.click();
    };
    window.__type = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); };
  `);
  await sleep(150);
  return win;
}

// Every snippet ends in `; true`: executeJavaScript returns the last
// expression's value, and a function (say) cannot cross back.
const js = (win, code) => win.webContents.executeJavaScript(`${code}; true`);
const jsValue = (win, code) => win.webContents.executeJavaScript(code);
const set = (win, key, value) => js(win, `window.__preview.set(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
const click = async (win, label, wait = 200) => { await js(win, `window.__click(${JSON.stringify(label)})`); await sleep(wait); };

const shots = [];
async function shot(win, name, { fullHeight = false } = {}) {
  if (fullHeight) {
    const h = await jsValue(win, 'Math.ceil(document.documentElement.scrollHeight)');
    win.setContentSize(W, Math.max(700, h));
    await sleep(250);
  }
  // An offscreen window repaints only when told to; without this the
  // capture can be an empty frame.
  // (invalidate() alone was not enough on this box; a one-pixel resize
  // and back reliably produces a fresh frame.)
  const [cw, ch] = win.getContentSize();
  win.setContentSize(cw, ch + 1);
  await sleep(120);
  win.setContentSize(cw, ch);
  win.lastFrame = null;
  win.webContents.invalidate();
  for (let i = 0; i < 40 && !win.lastFrame; i++) await sleep(50);
  await sleep(250); // let any follow-up frame land
  const img = win.lastFrame;
  if (!img) throw new Error(`no frame painted for ${name}`);
  if (img.isEmpty() || img.getSize().width < 100) throw new Error(`empty capture for ${name}: ${JSON.stringify(img.getSize())} content ${JSON.stringify(win.getContentSize())}`);
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  shots.push(name);
}

// A made-up "photo" for the previews: an evening-sky gradient with a
// lake line and a sun, drawn pixel by pixel (no real picture is used).
function madePhoto(w = 1200, h = 900) {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = y / h;
      let r = 40 + 200 * t; let g = 50 + 90 * t; let b = 110 - 40 * t;
      const dx = x - w * 0.62; const dy = y - h * 0.55;
      if (dx * dx + dy * dy < (h * 0.09) ** 2) { r = 255; g = 200; b = 120; }
      if (y > h * 0.62) { r *= 0.35; g *= 0.45; b = 90 + 40 * Math.sin(x / 9); }
      const i = (y * w + x) * 4;
      buf[i] = Math.min(255, b); buf[i + 1] = Math.min(255, g); buf[i + 2] = Math.min(255, r); buf[i + 3] = 255; // BGRA
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: w, height: h });
  return `data:image/jpeg;base64,${img.toJPEG(85).toString('base64')}`;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const PHOTO = madePhoto();
  for (const f of fs.readdirSync(OUT)) if (f.endsWith('.png')) fs.unlinkSync(path.join(OUT, f));

  // --- The three views ---
  let win = await open(snap({ spotifyOn: true }));
  await shot(win, '01-companion');
  await click(win, 'Market');
  await shot(win, '03-market', { fullHeight: true });
  win.setContentSize(W, 700);
  await sleep(200);
  await click(win, 'Settings');
  await shot(win, '04-settings', { fullHeight: true });
  win.destroy();

  win = await open(snap({ settings: { companion: 'moon' }, state: 'music', detail: 'Spotify', board: { seen: false, connected: false, lastSeenAt: null, address: null } }));
  await shot(win, '02-companion-moon-board-waiting');
  win.destroy();

  // --- Spotify ---
  win = await open(snap());
  await set(win, 'spotify', spotifyStatus());
  await click(win, 'Settings');
  await click(win, 'Set up Spotify');
  await shot(win, '10-spotify-1-intro');
  await click(win, 'Connect Spotify');
  await click(win, 'Open the dashboard');
  await shot(win, '11-spotify-2-dashboard-opened');
  await click(win, 'Continue');
  await shot(win, '12-spotify-3-create-app');
  await click(win, 'Next');
  await click(win, 'Copy');
  await shot(win, '13-spotify-4-redirect-copied');
  await click(win, 'Added and saved');
  await js(win, "window.__type('sp-id', '3f2a9c0d1e4b5a6978c0d1e2f3a4b5c6'); window.__type('sp-secret', 'wrong-secret-pasted-here')");
  await set(win, 'saveApp', { ok: false, error: 'Spotify did not accept that Client ID and Client secret. Copy both again from your app\'s settings page' });
  await click(win, 'Check with Spotify');
  await shot(win, '14-spotify-5-values-refused');
  await set(win, 'saveApp', { ok: true, error: '' });
  await click(win, 'Check with Spotify');
  await shot(win, '15-spotify-6-values-accepted');
  await click(win, 'Continue');
  await shot(win, '16-spotify-7-sign-in');
  await set(win, 'spotify', spotifyStatus({ appSaved: true, signIn: { state: 'waiting', error: '', at: Date.now() } }));
  await click(win, 'Sign in with Spotify', 1700);
  await shot(win, '17-spotify-8-waiting');
  await set(win, 'spotify', spotifyStatus({
    appSaved: true, connected: true, account: 'Alex',
    nowPlaying: { playing: true, track: 'Clair de lune', artist: 'Claude Debussy' }, signIn: { state: 'ok', error: '', at: Date.now() },
  }));
  await sleep(1700);
  await shot(win, '18-spotify-9-connected');
  await click(win, 'Disconnect');
  await shot(win, '19-spotify-10-disconnect');
  await click(win, 'Disconnect Spotify');
  await shot(win, '20-spotify-11-disconnected');
  win.destroy();

  // --- Board pairing ---
  const waiting = { seen: false, connected: false, lastSeenAt: null, address: null };
  win = await open(snap({ board: waiting }));
  await click(win, 'Connect your board');
  await shot(win, '30-board-1-intro');
  await click(win, 'Start');
  await shot(win, '31-board-2-announcing');
  await click(win, 'Continue');
  await shot(win, '32-board-3-waiting-for-board');
  await js(win, `window.__preview.push(${JSON.stringify(snap({ board: { seen: true, connected: true, lastSeenAt: Date.now() - 2000, address: '192.0.2.30' } }))})`);
  await sleep(250);
  await shot(win, '33-board-4-you-are-the-host');
  win.destroy();

  win = await open(snap({ board: waiting, discovery: { status: 'problem', detail: 'own announcement not visible on this network after 6s' } }));
  await click(win, 'Connect your board');
  await click(win, 'Start');
  await shot(win, '34-board-announcing-problem');
  win.destroy();

  // --- Mirror ---
  win = await open(snap());
  await set(win, 'hosts', { hosts: [
    { name: 'DeskHub Companion', label: 'ROG', address: '192.0.2.20', port: 8780, version: '1.3.0' },
    { name: 'DeskHub Companion', label: 'studio-mac', address: '192.0.2.21', port: 8780, version: '1.2.3' },
  ], error: '' });
  await click(win, 'Settings');
  await click(win, 'Mirror a host');
  await shot(win, '40-mirror-1-intro');
  await click(win, 'Look for hosts', 400);
  await js(win, "document.querySelector('.pick').click()");
  await sleep(150);
  await shot(win, '41-mirror-2-found-picked');
  await set(win, 'connect', { ok: false, kind: 'unreachable', text: 'ROG did not answer within 8 seconds. It may be off, asleep, or on another network' });
  await click(win, 'Connect', 400);
  await shot(win, '42-mirror-3-connect-failed');
  await click(win, 'Back');
  await sleep(400);
  await js(win, "document.querySelector('.pick').click()");
  await set(win, 'connect', { ok: true, firstPollAt: Date.now() });
  const mirrored = snap({ settings: { mirrorHost: '192.0.2.20', mirrorLabel: 'ROG' }, mirror: { status: 'connected', host: '192.0.2.20', port: 8780, lastOkAt: Date.now() - 1000, companion: { state: 'building', detail: 'Blender', forValue: '40m' } } });
  await click(win, 'Connect', 100);
  await js(win, `window.__preview.push(${JSON.stringify(mirrored)})`);
  await sleep(400);
  await shot(win, '43-mirror-4-mirroring');
  await click(win, 'Stop mirroring');
  await shot(win, '44-mirror-5-stop');
  await click(win, 'Stop mirroring', 300);
  await shot(win, '45-mirror-6-host-again');
  win.destroy();

  win = await open(snap());
  await set(win, 'hosts', { hosts: [], error: '' });
  await click(win, 'Settings');
  await click(win, 'Mirror a host');
  await click(win, 'Look for hosts', 400);
  await shot(win, '46-mirror-none-found');
  await click(win, 'Enter an address');
  await shot(win, '47-mirror-advanced-address');
  win.destroy();

  // --- Calendar (1.3.1) ---
  // Made-up calendar at calendar.example; nothing real.
  const CAL_URL = 'https://calendar.example/feeds/7d1e0c/basic.ics';
  win = await open(snap());
  await set(win, 'clipboard', CAL_URL);
  await click(win, 'Settings');
  await click(win, 'Add a calendar');
  await shot(win, '50-calendar-1-intro');
  await click(win, 'Add a calendar');
  await shot(win, '51-calendar-2-where');
  await click(win, 'I have copied it');
  await shot(win, '52-calendar-3-paste');
  await click(win, 'Paste');
  await set(win, 'calConnect', { ok: false, kind: 'not-a-calendar', text: 'That address opens a web page on calendar.example, not a calendar file. Look for the address marked iCal or ICS in the calendar\'s settings' });
  await click(win, 'Test this calendar', 400);
  await shot(win, '53-calendar-4-test-failed');
  const next = new Date(); next.setDate(next.getDate() + 1); next.setHours(9, 30, 0, 0);
  await set(win, 'calConnect', { ok: true, saved: true, url: CAL_URL, site: 'calendar.example', name: 'Team calendar', total: 42, upcoming: 6, days: 14, next: { title: 'Planning', startMs: next.getTime() } });
  await click(win, 'Test again', 400);
  await shot(win, '54-calendar-5-connected');
  await click(win, 'Remove this calendar');
  await shot(win, '55-calendar-6-remove');
  await click(win, 'Remove this calendar', 300);
  await shot(win, '56-calendar-7-removed');
  win.destroy();

  // --- Weather place (1.3.1) ---
  win = await open(snap());
  await click(win, 'Settings');
  await click(win, 'Pick your place');
  await shot(win, '60-weather-1-search');
  await js(win, "window.__type('wx-name', 'Springfeld')");
  await set(win, 'places', { ok: true, text: '', places: [] });
  await click(win, 'Look it up', 400);
  await shot(win, '61-weather-2-no-match');
  await js(win, "window.__type('wx-name', 'Springfield')");
  await set(win, 'places', { ok: true, text: '', places: [
    { id: '1', name: 'Springfield', region: 'Missouri, United States', area: 'Greene' },
    { id: '2', name: 'Springfield', region: 'Illinois, United States', area: 'Sangamon' },
    { id: '3', name: 'Springfield', region: 'Massachusetts, United States', area: 'Hampden' },
    { id: '4', name: 'Springfield', region: 'Oregon, United States', area: 'Lane' },
  ] });
  await click(win, 'Look it up', 400);
  await js(win, "document.querySelectorAll('.pick')[1].click()");
  await sleep(150);
  await shot(win, '62-weather-3-pick');
  await set(win, 'pick', { ok: true, place: { name: 'Springfield', region: 'Illinois, United States' } });
  await click(win, 'Use this place', 300);
  await shot(win, '63-weather-4-set');
  win.destroy();

  // Settings with both set: names, not numbers or the address.
  win = await open(snap({
    settings: {
      host: {
        ...DEFAULT_SETTINGS.host,
        weather: { latitude: 39.80172, longitude: -89.64371, location: 'Springfield', region: 'Illinois, United States' },
        calendar: { ...DEFAULT_SETTINGS.host.calendar, icsUrl: CAL_URL, name: 'Team calendar' },
      },
    },
    spotifyOn: true,
  }));
  await click(win, 'Settings');
  await shot(win, '05-settings-weather-calendar-set', { fullHeight: true });
  win.destroy();

  // --- 1.4.0: faces (1A.4/1A.5), studio scenes (2.2/2.3), agents (2.5) ---
  const faces = (o) => ({ ...DEFAULT_SETTINGS.faces, ...o });
  win = await open(snap({ settings: { faces: faces({ current: 'today' }) }, agents: [{ agent: 'Codex', state: 'working', detail: '', ts: 1 }] }));
  await set(win, 'photo', PHOTO);
  await js(win, `window.__preview.push(${JSON.stringify(snap({ settings: { faces: faces({ current: 'today' }) }, agents: [{ agent: 'Codex', state: 'working', detail: '', ts: 1 }] }))})`);
  await sleep(400);
  await shot(win, '06-companion-face-today');
  await js(win, `window.__preview.push(${JSON.stringify(snap({ settings: { faces: faces({ current: 'photo', mine: ['companion', 'today', 'photo'] }) } }))})`);
  await sleep(400);
  await shot(win, '07-companion-face-photo');
  await js(win, `window.__preview.push(${JSON.stringify(snap({ settings: { faces: faces({ current: 'clock', mine: ['companion', 'today', 'clock'] }) } }))})`);
  await sleep(300);
  await shot(win, '08-companion-face-clock');
  win.destroy();

  // Studio scenes: the room follows the app in front, per companion.
  for (const [comp, state, app2, name] of [
    ['flux', 'idle', 'Google Chrome', '090-studio-flux-browse'],
    ['dip', 'music', 'Spotify', '091-studio-dip-music'],
    ['moon', 'idle', 'Steam', '092-studio-moon-games'],
    ['flux', 'sleep', '', '093-studio-flux-night'],
    ['dip', 'building', 'Blender', '094-studio-dip-design'],
  ]) {
    win = await open(snap({ settings: { companion: comp }, state, detail: app2 || 'Night hours (clock rule)', app: app2 || null,
      agents: name.endsWith('design') ? [{ agent: 'Claude', state: 'thinking', detail: '', ts: 1 }, { agent: 'Codex', state: 'working', detail: 'tests', ts: 2 }] : [] }));
    await shot(win, name);
    win.destroy();
  }

  // Faces gallery and the plan (1A.5/1A.6).
  win = await open(snap());
  await click(win, 'All faces');
  await shot(win, '70-faces-gallery', { fullHeight: true });
  await js(win, `window.__preview.push(${JSON.stringify(snap({ settings: { faces: faces({ followPlan: true, mine: ['companion', 'today', 'clock'], plan: [{ at: '07:00', face: 'today' }, { at: '09:00', face: 'companion' }, { at: '21:30', face: 'clock' }] }) } }))})`);
  await sleep(300);
  await shot(win, '71-faces-plan-on', { fullHeight: true });
  win.setContentSize(W, 700);
  await sleep(200);
  await js(win, "document.querySelector('[data-face=\"today\"] .btn-text').click()");
  await sleep(300);
  await shot(win, '72-face-settings-today');
  win.destroy();

  // Add a photo with crop (1A.7).
  win = await open(snap());
  await set(win, 'photo', PHOTO);
  await click(win, 'Settings');
  await click(win, 'Add a photo');
  await shot(win, '80-photo-1-pick');
  await click(win, 'Choose a photo', 400);
  await js(win, "const z = document.querySelector('.crop-zoom'); z.value = '150'; z.dispatchEvent(new Event('input'))");
  await sleep(300);
  await shot(win, '81-photo-2-crop');
  await click(win, 'Save photo', 300);
  await shot(win, '82-photo-3-added');
  win.destroy();

  // Updates (A1): ready on the home, failed in Settings.
  win = await open(snap({ updates: { status: 'downloaded', currentVersion: '1.4.0', newVersion: '1.4.1' } }));
  await shot(win, '09-companion-update-ready');
  win.destroy();
  win = await open(snap({ updates: { status: 'failed', currentVersion: '1.4.0', error: 'This computer could not reach the update service. It may be offline' } }));
  await click(win, 'Settings');
  await shot(win, '04b-settings-update-failed', { fullHeight: true });
  win.destroy();

  console.log(`PREVIEWS ${shots.length}: ${shots.join(', ')}`);
}

// Windows are opened and destroyed one sequence at a time; do not let
// the last one closing end the run.
app.on('window-all-closed', () => {});
app.whenReady().then(main).then(() => app.quit(), (e) => { console.error('PREVIEW FAILED', e); app.exit(1); });
