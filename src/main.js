'use strict';
// ---------------------------------------------------------------------------
// Electron main process: owns the window, the tray, the settings file, and
// the engines from src/core (the desk host server, the feed's companion
// state, the mirror poller, the foreground watcher). The window is just a
// view: it asks for a snapshot over IPC and sends user actions back; all
// state lives here.
//
// Window lifecycle: closing the window HIDES it; the app keeps running in
// the tray (the feed must keep serving). Only "Quit" in the tray exits.
// ---------------------------------------------------------------------------

const path = require('path');
const os = require('os');
const {
  app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, dialog, clipboard,
} = require('electron');

const { Feed } = require('./core/feed');
const { DeskHost } = require('./core/deskhost');
const { Mirror } = require('./core/mirror');
const { ForegroundWatcher } = require('./core/foreground');
const { parseShortcutsText } = require('./core/shortcuts');
const { MdnsAdvertiser, browseHosts } = require('./core/mdns');
const {
  connectMirror, disconnectMirror, connectCalendar, calendarStatus, removeCalendar,
  PlacePicker, removeWeatherPlace, fromWindow,
} = require('./core/guided');
const { testCalendarAddress } = require('./core/calcheck');
const { searchPlaces } = require('./core/places');
const { effectiveZone, zoneChoices } = require('./core/timezones');
const { AgentPresence } = require('./core/agents');
const { readForCrop, saveCropped } = require('./core/photoimport');
const { verifyAppCredentials } = require('./core/spotify');
const { marketList } = require('./core/market');
const { Updater } = require('./updater');
const { FileLog } = require('./core/filelog');
const { checkForRunningCopy } = require('./core/instance');
const settingsStore = require('./core/settings');

// --- One copy at a time (v1.2.3; the full story is in core/instance.js) ----
// Layer 1: pin the user-data folder by name, before anything reads it.
// Electron's lock and settings.json both live there. Naming it
// explicitly means the installer, the portable zip and a dev run all
// share one folder, one settings file and one lock. Before 1.2.3 that
// held only because of the productName. (Same folder as every earlier
// build: this names it explicitly, it does not move it.)
app.setPath('userData', path.join(app.getPath('appData'), 'DeskHub Companion'));

// Layer 2: Electron's own lock. When another copy holds the same lock,
// that copy gets 'second-instance' and shows its window.
// Layer 3 runs at startup (startupInstanceCheck) and catches the copies
// this lock cannot see: other channels, other Electron versions and
// builds older than 1.2.3. It also does the upgrade handover.
// A failed lock does NOT end this copy straight away. On Windows the
// update ships as a portable zip, so the usual upgrade is to unzip the
// new version and start it while the old one runs. Both copies then
// share the folder and the lock. If this copy simply quit, the old
// version would win every time. Instead the startup check asks an
// older 1.2.3+ copy to hand over, then takes the lock once it is free.
// Nothing is written and no window opens until that is settled.
let gotLock = app.requestSingleInstanceLock();

let win = null;
let tray = null;
let quitting = false;
let settings = null;
let settingsDir = null;
let feedError = null;
let deskhost = null;
let advertiser = null;
let updater = null;
let discoveryLog = null;
// The Today face's data (weather, next event, photo names), refreshed
// once a minute from the host features (v1.4.0). null until first read.
let glance = null;
let glanceTimer = null;
// Agent presence posts (v1.4.0, wish list 2.5); chips on the home.
const agents = new AgentPresence({ onChange: () => pushUpdate() });

const foreground = new ForegroundWatcher(() => pushUpdate());
const feed = new Feed(() => ({
  override: settings.override,
  sleepRule: settings.sleepRule,
  foregroundApp: foreground.app,
  companion: settings.companion,
}));
const mirror = new Mirror(() => { pushUpdate(); refreshTrayMenu(); });

// The app's data directory (photos, music tokens, calendar files) —
// inside the OS user data dir, next to settings.json.
function dataDir() {
  return path.join(settingsDir, 'deskhub-data');
}

// --- Snapshot sent to the window -------------------------------------------
function snapshot() {
  const tab = feed.snapshot();
  return {
    settings,
    mirror: mirror.view,
    feed: {
      tab,
      listening: deskhost !== null && deskhost.port !== null,
      port: deskhost ? deskhost.port : null,
      error: feedError,
      foregroundApp: foreground.app,
      foregroundReason: foreground.reason,
    },
    host: deskhost ? {
      boardSetup: deskhost.boardSetup(),
      status: deskhost.featureStatus(),
      board: deskhost.boardStatus(),
      dataDir: dataDir(),
      photosDir: deskhost.photosDir(),
    } : null,
    updates: {
      ...(updater ? updater.state : { status: 'idle', newVersion: null, error: null }),
      currentVersion: app.getVersion(),
    },
    // Discovery self-check (v1.2.2): 'problem' here is what turns the
    // window's "Discovery problem" line on — a failed announcement
    // must be visible, never just a log line.
    discovery: advertiser ? advertiser.discoveryStatus() : { status: 'idle', detail: '' },
    // The Market is a window-only surface; it is never part of the
    // board feed (DeskHost.statePayload does not include it).
    // Spotify counts as set up only while it is signed in: since 1.3.0
    // the guided Disconnect removes the sign-in but keeps the saved
    // app, and the Market must not call that "Ready".
    market: marketList(settings).map((e) => (e.id === 'spotify' && e.status === 'Ready'
      && deskhost && !deskhost.spotify().connected() ? { ...e, status: 'Not set up yet' } : e)),
    collision: settingsStore.mirrorCollision(settings),
    platform: process.platform,
    // v1.4.0: the time zone dropdown (friendly labels; the zone ids are
    // only option values), the zone the clock faces use, the Today
    // face's data, and live agent presence chips.
    zones: zoneChoices(settings.host),
    zone: effectiveZone(settings.host),
    glance,
    agents: agents.live(),
  };
}

// Refresh the Today face's data. Cheap: the features cache their own
// fetches (weather 10 min, calendar 15 min), so this reads caches.
async function refreshGlance() {
  if (!deskhost) return;
  try {
    glance = await deskhost.glance();
    pushUpdate();
  } catch (e) {
    console.log(`glance: ${e.message}`);
  }
}

function pushUpdate() {
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.webContents.send('update', snapshot());
  }
}

// --- Settings ----------------------------------------------------------------
// Saves happen only after a user action (updateSettings). Since 1.2.3
// launch itself never saves except on first run: see loadForLaunch.
function persist() {
  try {
    settingsStore.save(settingsDir, settings);
  } catch (err) {
    console.error('could not save settings:', err.message);
  }
}

// Apply a partial settings change from the UI or tray. Restarts the
// host server if its port changed; reconnects the mirror if its target
// changed while connected. A host.shortcutsText field (the window's
// shortcuts textarea) is parsed here into shortcut items, with bad
// lines reported back as errors.
async function updateSettings(update) {
  const before = settings;
  const extraErrors = [];
  if (update && update.host && typeof update.host.shortcutsText === 'string') {
    const { items, bad } = parseShortcutsText(update.host.shortcutsText);
    update = {
      ...update,
      host: { ...update.host, shortcuts: { items } },
    };
    delete update.host.shortcutsText;
    if (bad) extraErrors.push(`${bad} shortcut line(s) did not parse and were skipped.`);
  }
  const { settings: next, errors } = settingsStore.applyUpdate(settings, update || {});
  settings = next;
  persist();

  if (next.feedPort !== before.feedPort) await startFeed();
  // Mirror host cleared: mirroring is off, so stop polling the old host.
  if (!next.mirrorHost && mirror.connected) mirror.disconnect();
  else if (mirror.connected
      && (next.mirrorHost !== before.mirrorHost || next.mirrorPort !== before.mirrorPort)) {
    mirror.connect(next.mirrorHost, next.mirrorPort);
  }
  // Re-point the updater only when its own settings actually changed,
  // so unrelated saves don't reset its check timers.
  if (updater && JSON.stringify(next.updates) !== JSON.stringify(before.updates)) {
    updater.configure();
  }
  refreshTrayMenu();
  pushUpdate();
  return { errors: [...errors, ...extraErrors] };
}

// The desk host server (which also serves the companion tab) runs on
// the feed port. The Feed object still computes the companion state;
// only its own little HTTP server is retired. While it listens, the
// mDNS advertiser offers it to the neighbourhood: that is how a board
// on a new network finds this app without anyone typing an address.
async function startFeed() {
  const r = await deskhost.listen(settings.feedPort);
  feedError = r.ok ? null : r.error;
  if (!r.ok) console.error('host server:', r.error);
  if (advertiser) {
    if (r.ok) advertiser.start(settings.feedPort, app.getVersion());
    else advertiser.stop();
  }
}

// --- Mirror -------------------------------------------------------------------
function toggleMirror(want) {
  const connect = typeof want === 'boolean' ? want : !mirror.connected;
  if (connect && !settings.mirrorHost) {
    // No mirror target set yet: mirroring is optional in host mode —
    // send the user to the window to fill one in.
    showWindow();
    return;
  }
  if (connect) mirror.connect(settings.mirrorHost, settings.mirrorPort);
  else mirror.disconnect();
  refreshTrayMenu();
}

// --- Window ----------------------------------------------------------------------
function iconPath(name) {
  return path.join(__dirname, '..', 'build', name);
}

function createWindow() {
  win = new BrowserWindow({
    // The main view is a small companion window now; the Settings view
    // scrolls inside the same window rather than needing it huge.
    width: 480,
    height: 700,
    // Design pass C1: below 480 px wide the flow cards (min 400 px of
    // content) would clip their buttons, so the window stops there.
    minWidth: 480,
    minHeight: 560,
    title: 'DeskHub Companion',
    icon: iconPath('icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());

  // Close = hide to tray, unless we're really quitting.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('show', pushUpdate);
}

function showWindow() {
  // Startup has not finished (the instance check is still running, or
  // this copy is bowing out), or this copy is quitting (a handover): no
  // window then.
  if (!settings || quitting) return;
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
}

// --- Tray ------------------------------------------------------------------------
function createTray() {
  // A 16/32 px template-free PNG works on all three OSes; macOS would prefer
  // a monochrome "Template" image, but a colour icon is still correct.
  const img = nativeImage.createFromPath(iconPath('tray.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.setToolTip('DeskHub Companion');
  tray.on('click', showWindow); // Windows: left-click opens the window
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray) return;
  const choice = (id, label) => ({
    label,
    type: 'radio',
    checked: settings.override === id,
    click: () => updateSettings({ override: id }),
  });
  const updateItems = updater && updater.state.status === 'downloaded'
    ? [
      {
        label: `Restart to update to ${updater.state.newVersion || 'the new version'}`,
        click: () => updater.quitAndInstall(),
      },
      { type: 'separator' },
    ]
    : [];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open window', click: showWindow },
    ...updateItems,
    { type: 'separator' },
    {
      label: mirror.connected
        ? `Disconnect from ${settings.mirrorHost}:${settings.mirrorPort}`
        : settings.mirrorHost
          ? `Connect to ${settings.mirrorHost}:${settings.mirrorPort}`
          : 'Mirror a host (not set)',
      click: () => toggleMirror(),
    },
    { type: 'separator' },
    { label: 'Override', enabled: false },
    choice('auto', 'Auto'),
    choice('idle', 'Idle'),
    choice('music', 'Music'),
    choice('busy', 'Busy (sends "building")'),
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

// --- IPC from the window ------------------------------------------------------
ipcMain.handle('get-snapshot', () => snapshot());
// The window's general save. fromWindow() drops the calendar address and
// the weather place from it: those are set only by their guided flows
// (tested / picked), never as typed fields (1.3.1).
ipcMain.handle('update-settings', (_e, update) => updateSettings(fromWindow(update || {})));
// (1.3.0: the window's old "type a host, press Connect" calls are gone.
// Mirroring from the window goes through the guided flow below; the
// tray's Connect/Disconnect item still toggles a host saved by it.)
ipcMain.handle('host-open-photos', async () => {
  const dir = deskhost.photosDir();
  require('fs').mkdirSync(dir, { recursive: true });
  await shell.openPath(dir);
  return { errors: [] };
});
// Board flow "Check again" (v1.4.0, design pass C2): announce afresh and
// re-run the self-check; the result arrives in the next snapshots.
ipcMain.handle('discovery-recheck', () => {
  if (advertiser && deskhost && deskhost.port !== null) advertiser.start(settings.feedPort, app.getVersion());
  pushUpdate();
  return { ok: true };
});

// --- Photos (v1.4.0, wish list 1A.7): add one, cropped -----------------
// "Add a photo": the computer's own file picker, then the picture goes to
// the window's crop screen.
ipcMain.handle('photo-pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Pick a photo',
    properties: ['openFile'],
    filters: [{ name: 'Photos', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  return readForCrop(r.filePaths[0]);
});
// The cropped JPEG from the window, saved into the photos folder.
ipcMain.handle('photo-save', async (_e, v) => {
  const r = saveCropped({ dir: deskhost.photosDir(), dataUrl: v && v.dataUrl, baseName: v && v.baseName });
  if (r.ok) await refreshGlance();
  return r;
});
// One photo from the folder as a data URL, for the Today and Photo
// faces (the window's CSP allows data: images, not file paths).
ipcMain.handle('photo-data', (_e, name) => {
  const names = deskhost ? deskhost._features().photos.names() : [];
  const pick = names.includes(name) ? name : names[0];
  if (!pick) return null;
  const pic = deskhost._features().photos.file(pick);
  return pic ? { name: pick, dataUrl: `data:${pic.contentType};base64,${pic.data.toString('base64')}` } : null;
});

// --- Shortcuts (v1.4.0, design pass A3): a row editor, not pipe syntax ----
// "Choose an app": the file picker, so nobody types a path. The window
// gets the app's name (for the row) and its location (saved with it).
ipcMain.handle('shortcut-pick-app', async () => {
  const filters = process.platform === 'win32'
    ? [{ name: 'Apps', extensions: ['exe', 'lnk', 'url', 'bat', 'cmd'] }]
    : [];
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose an app',
    properties: process.platform === 'darwin' ? ['openFile', 'treatPackageAsDirectory'] : ['openFile'],
    filters,
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  const target = r.filePaths[0];
  const name = path.basename(target).replace(/\.(exe|lnk|url|bat|cmd|app)$/i, '');
  return { ok: true, name: name.slice(0, 40), target };
});

ipcMain.handle('spotify-connect', async () => {
  await shell.openExternal(`http://127.0.0.1:${settings.feedPort}/plugin/spotify/auth`);
  return { errors: [] };
});
// --- Guided connections (v1.3.0) ----------------------------------------------
// The window's step-by-step flows call these. Each one does the work and
// reports what it actually observed, so the window can show the result
// before asking for the next step. Nothing here accepts a URL to open:
// the only external pages are fixed ones (Spotify's dashboard, and this
// app's own sign-in route, which redirects to Spotify).

const SPOTIFY_DASHBOARD = 'https://developer.spotify.com/dashboard';

ipcMain.handle('spotify-status', async () => deskhost.spotify().flowStatus());

// Walkthrough step "paste the two values from the page you just made":
// check them with Spotify first, save only a pair Spotify accepted.
ipcMain.handle('spotify-save-app', async (_e, v) => {
  const clientId = String((v && v.clientId) || '').trim();
  const clientSecret = String((v && v.clientSecret) || '').trim();
  const r = await verifyAppCredentials({ clientId, clientSecret });
  if (!r.ok) return r;
  await updateSettings({ host: { spotify: { clientId, clientSecret } } });
  return { ok: true, error: '' };
});

ipcMain.handle('spotify-disconnect', async () => {
  const gone = deskhost.spotify().disconnect();
  pushUpdate();
  return { ok: gone, error: gone ? '' : 'The sign-in file could not be removed' };
});

ipcMain.handle('open-spotify-dashboard', async () => {
  await shell.openExternal(SPOTIFY_DASHBOARD);
  return { ok: true };
});

// Copy buttons (the redirect address). Short plain text only.
ipcMain.handle('copy-text', (_e, text) => {
  clipboard.writeText(String(text || '').slice(0, 500));
  return { ok: true };
});

// Calendar flow (1.3.1): test the pasted address, save only on a pass.
// The address is never logged: a private calendar link is a password.
function calendarDeps() {
  return {
    updateSettings,
    getSettings: () => settings,
    test: (address) => testCalendarAddress(address, { zone: effectiveZone(settings.host) }),
  };
}
ipcMain.handle('calendar-status', async () => calendarStatus(calendarDeps()));
ipcMain.handle('calendar-connect', async (_e, v) => {
  const r = await connectCalendar({ address: String((v && v.address) || '').slice(0, 2000) }, calendarDeps());
  pushUpdate();
  return r;
});
ipcMain.handle('calendar-remove', async () => {
  const r = await removeCalendar(calendarDeps());
  pushUpdate();
  return r;
});

// Weather place flow (1.3.1): one lookup per search the person starts;
// the coordinates stay in the picker and are saved from the pick.
const placePicker = new PlacePicker({
  search: (name) => searchPlaces(name, { appVersion: app.getVersion() }),
});
ipcMain.handle('places-search', async (_e, name) => placePicker.find(String(name || '')));
ipcMain.handle('places-pick', async (_e, id) => {
  const r = await placePicker.pick(id, { updateSettings, getSettings: () => settings });
  pushUpdate();
  return r;
});
ipcMain.handle('places-remove', async () => {
  const r = await removeWeatherPlace({ updateSettings, getSettings: () => settings });
  pushUpdate();
  return r;
});

// The calendar step's Paste button: read the clipboard only when that
// button is pressed. Plain text, trimmed to a sane length.
ipcMain.handle('paste-text', () => String(clipboard.readText() || '').slice(0, 2000));

// Mirror flow, step 1: look for DeskHub hosts on this network.
ipcMain.handle('hosts-discover', async () => {
  const ownAddresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) ownAddresses.push(a.address);
  }
  return browseHosts({ ms: 4000, ownPort: settings.feedPort, ownAddresses });
});

// Mirror flow, step 2: connect and report the first poll's outcome.
// Disconnect: clear, stop, and verify on disk. The logic lives in
// core/guided.js (tested there).
ipcMain.handle('mirror-connect-guided', async (_e, target) => {
  const r = await connectMirror(target || {}, {
    updateSettings, getSettings: () => settings, mirror,
  });
  refreshTrayMenu();
  return r;
});
ipcMain.handle('mirror-disconnect-guided', async () => {
  const r = await disconnectMirror({ updateSettings, mirror, settingsDir });
  refreshTrayMenu();
  return r;
});

ipcMain.handle('update-check', async () => {
  if (updater) await updater.checkNow();
  return { errors: [] };
});
ipcMain.handle('update-install', () => {
  // The user clicked "Restart to update". The updater marks the quit as
  // a real one (beforeInstall) right before it installs, silently.
  if (updater) updater.quitAndInstall();
  return { errors: [] };
});

// --- Startup / shutdown ------------------------------------------------------------
app.on('second-instance', showWindow);

// A second copy (1.2.3+) asked this one to step aside, over the
// loopback-only /app/control route. 'focus': the user launched the app
// again, so show the window. 'handover': a newer version is taking
// over, so quit cleanly. before-quit releases the feed port and stops
// the mDNS announcement, and the new copy is waiting for exactly that.
function onAppControl(action) {
  if (action === 'focus') showWindow();
  else if (action === 'handover') {
    console.log('[instance] handing over to a newer copy; quitting');
    quitting = true;
    app.quit();
  }
}

// Layer 3 of the single-instance guard (see the top of this file).
// Runs before anything is written or shown. Resolves true when this
// copy should carry on starting.
async function startupInstanceCheck(feedPort) {
  const r = await checkForRunningCopy({
    ports: [feedPort, settingsStore.DEFAULTS.feedPort],
    myVersion: app.getVersion(),
    log: (msg) => console.log(msg),
  });
  if (r.action === 'takeover' && !gotLock) {
    // The old copy is gone from the port; its lock goes with its process
    // a moment later. Retry for a few seconds.
    for (let i = 0; i < 20 && !gotLock; i++) {
      await new Promise((res) => setTimeout(res, 250));
      gotLock = app.requestSingleInstanceLock();
    }
    if (!gotLock) console.log('[instance] old copy left the port but kept the lock; not starting');
    return gotLock;
  }
  // Nobody on the port. If the lock was held at launch, try it once
  // more: the holder may have been the old copy the user just quit
  // (the "Try again" path below). If it is still held, its owner is a
  // copy whose server never started. Asking again sends it
  // 'second-instance', so it shows itself, and this copy steps aside.
  if (r.action === 'start') {
    if (!gotLock) gotLock = app.requestSingleInstanceLock();
    return gotLock;
  }
  if (r.action === 'takeover') return true;
  if (r.action === 'blocked') {
    // An older copy that cannot be asked to leave. Never start a rival
    // next to it: two copies fight over the port and the settings
    // file. Say plainly what is in the way and how to clear it.
    const choice = await dialog.showMessageBox({
      type: 'warning',
      title: 'DeskHub Companion',
      message: 'An older copy of DeskHub Companion is already running.',
      detail: `It is ${r.version ? `version ${r.version}` : 'a version from before 1.2.3'} and it holds port ${r.port}, `
        + 'so the board is talking to it, not to this copy. '
        + 'Quit it from its tray icon (right-click → Quit), then choose Try again.',
      buttons: ['Try again', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response === 0) return startupInstanceCheck(feedPort);
  }
  return false; // 'focus' (the running copy now shows itself) or the user chose Quit
}

app.whenReady().then(async () => {
  settingsDir = app.getPath('userData');
  // Read-only until the instance check passes: a copy that is about to
  // bow out must not touch settings.json.
  const peek = settingsStore.load(settingsDir);
  if (!(await startupInstanceCheck(peek.feedPort))) {
    quitting = true;
    app.quit();
    return;
  }
  // Writes the file only on first run (see loadForLaunch). The window's
  // companion picker then shows exactly what is on disk.
  settings = settingsStore.loadForLaunch(settingsDir).settings;

  // Discovery lines go to the console AND a size-capped file in the
  // user-data folder: a packaged Windows app has no console, and
  // "which interface, did the self-check pass" must survive.
  discoveryLog = new FileLog({ dir: path.join(settingsDir, 'logs'), name: 'discovery.log' });
  const logDiscovery = (msg) => { console.log(msg); discoveryLog.write(msg); };
  logDiscovery(`[discovery] app ${app.getVersion()} starting on ${process.platform}`);

  deskhost = new DeskHost({
    getSettings: () => settings,
    dataDir: dataDir(),
    getCompanionTab: () => feed.snapshot(),
    log: (msg) => console.log(msg),
    appVersion: app.getVersion(),
    onAppControl,
    agents,
  });
  refreshGlance();
  glanceTimer = setInterval(refreshGlance, 60 * 1000);
  if (glanceTimer.unref) glanceTimer.unref();
  advertiser = new MdnsAdvertiser({
    log: logDiscovery,
    onDiscovery: () => pushUpdate(),
  });
  // Update events go to a capped log file next to the discovery log
  // (v1.4.0). The file stays on disk; the window never shows it.
  const updateLog = new FileLog({ dir: path.join(settingsDir, 'logs'), name: 'updates.log' });
  updater = new Updater({
    getConfig: () => settings.updates,
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    stateDir: settingsDir,
    log: (msg) => { console.log(msg); updateLog.write(msg); },
    onState: () => { pushUpdate(); refreshTrayMenu(); },
    beforeInstall: () => { quitting = true; },
  });
  updater.configure();

  foreground.start();
  await startFeed();

  // Auto-connect the mirror when a host is saved: a fresh launch should
  // be live, not sit at "Not connected" waiting for a click. (With no
  // mirror host saved there is nothing to connect to — the app is the
  // host, and its connection is the board finding it.)
  if (settings.mirrorHost) {
    mirror.connect(settings.mirrorHost, settings.mirrorPort);
  }
  // DESKHUB_NO_TRAY=1 is a developer switch, not a user feature: Linux's
  // GTK tray aborts the process on a box with no display, so the smoke
  // test on the (display-less) build machine skips the tray. Never set in
  // normal use — without the tray there is no Quit.
  if (process.env.DESKHUB_NO_TRAY !== '1') createTray();
  createWindow();

  // Keep the window's FOR counters and "last poll" ages ticking even
  // when nothing else changes.
  setInterval(pushUpdate, 1000);
});

app.on('activate', showWindow); // macOS dock click

// With the window merely hidden this rarely fires, but never let it quit
// the app: the tray is the only way out.
app.on('window-all-closed', () => {});

app.on('before-quit', () => {
  quitting = true;
  foreground.stop();
  mirror.disconnect(false);
  if (advertiser) advertiser.stop();
  if (updater) updater.dispose();
  if (deskhost) deskhost.dispose();
  feed.dispose();
});
