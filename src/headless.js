'use strict';
// ---------------------------------------------------------------------------
// Headless dev entry: runs the same desk host + companion feed and mirror
// logic as the desktop app, with plain Node and no window/tray. For smoke
// tests on a machine with no display, and for poking at the protocol.
//
//   node src/headless.js [--feed-port N] [--override auto|idle|music|busy]
//                        [--no-sleep-rule] [--mirror HOST:PORT]
//                        [--mirror-once] [--data-dir DIR]
//                        [--config-dir DIR]
//
//   --feed-port    port for the desk host server (default 8780)
//   --data-dir     the host data dir (photos/, music/, calendar files);
//                  default ./deskhub-data under the working directory
//   --config-dir   read settings.json from this directory (the host
//                  section included) instead of running on defaults
//   --mirror       also poll that DeskHub host every 2 s and log its
//                  companion tab
//   --mirror-once  poll the --mirror target once, print the parsed
//                  companion tab as JSON, and exit (no server)
//
// Without --config-dir, settings are NOT read from or written to the
// user config dir; the flags are the whole configuration.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { Feed } = require('./core/feed');
const { DeskHost } = require('./core/deskhost');
const { Mirror, fetchCompanion } = require('./core/mirror');
const { ForegroundWatcher } = require('./core/foreground');
const { MdnsAdvertiser } = require('./core/mdns');
const settingsStore = require('./core/settings');
const { OVERRIDE_CHOICES } = settingsStore;
const APP_VERSION = require('../package.json').version;

function parseArgs(argv) {
  const opts = {
    feedPort: null, override: null, sleepRule: null,
    mirror: null, mirrorOnce: false, dataDir: null, configDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--feed-port') opts.feedPort = Number(argv[++i]);
    else if (a === '--override') opts.override = argv[++i];
    else if (a === '--no-sleep-rule') opts.sleepRule = false;
    else if (a === '--mirror') opts.mirror = argv[++i];
    else if (a === '--mirror-once') opts.mirrorOnce = true;
    else if (a === '--data-dir') opts.dataDir = argv[++i];
    else if (a === '--config-dir') opts.configDir = argv[++i];
    else { console.error(`unknown argument: ${a}`); process.exit(2); }
  }
  if (opts.override !== null && !OVERRIDE_CHOICES.includes(opts.override)) {
    console.error(`--override must be one of ${OVERRIDE_CHOICES.join(', ')}`);
    process.exit(2);
  }
  return opts;
}

function splitHostPort(s) {
  const i = s.lastIndexOf(':');
  if (i < 0) return [s, 8780];
  return [s.slice(0, i), Number(s.slice(i + 1))];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.mirrorOnce) {
    if (!opts.mirror) { console.error('--mirror-once needs --mirror HOST:PORT'); process.exit(2); }
    const [host, port] = splitHostPort(opts.mirror);
    const r = await fetchCompanion(host, port);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }

  // Settings: the config dir's file when given, else defaults; the
  // flags override the companion inputs and the port either way.
  const settings = opts.configDir
    ? settingsStore.load(opts.configDir)
    : { ...settingsStore.DEFAULTS };
  if (opts.feedPort !== null) settings.feedPort = opts.feedPort;
  if (opts.override !== null) settings.override = opts.override;
  if (opts.sleepRule !== null) settings.sleepRule = opts.sleepRule;

  const dataDir = opts.dataDir || path.join(process.cwd(), 'deskhub-data');
  fs.mkdirSync(dataDir, { recursive: true });

  const fg = new ForegroundWatcher((app, reason) =>
    console.log(`[foreground] ${app || `(none: ${reason})`}`));
  fg.start();

  const feed = new Feed(() => ({
    override: settings.override, sleepRule: settings.sleepRule, foregroundApp: fg.app,
    companion: settings.companion,
  }));
  const deskhost = new DeskHost({
    getSettings: () => settings,
    dataDir,
    getCompanionTab: () => feed.snapshot(),
    log: (msg) => console.log(`[host] ${msg}`),
  });
  const r = await deskhost.listen(settings.feedPort);
  if (!r.ok) { console.error(`[host] could not start: ${r.error}`); process.exit(1); }
  console.log(`[host] serving http://0.0.0.0:${settings.feedPort}/state and /health`);
  console.log(`[host] data dir: ${dataDir}`);
  console.log(`[host] ${deskhost.boardSetup()}`);

  // Advertise on mDNS exactly like the desktop app, so a board (or a
  // test browser) on this network can find the host with no typing.
  const advertiser = new MdnsAdvertiser({ log: (msg) => console.log(msg) });
  advertiser.start(settings.feedPort, APP_VERSION);

  if (opts.mirror) {
    const [host, port] = splitHostPort(opts.mirror);
    const m = new Mirror((v) => {
      const c = v.companion;
      console.log(`[mirror] ${v.status}${v.error ? ` (${v.error})` : ''}`
        + (c ? ` state=${c.state} detail="${c.detail}" for=${c.forValue}` : ''));
    });
    m.connect(host, port);
  }

  const shutdown = async () => {
    fg.stop();
    advertiser.stop();
    await deskhost.dispose();
    await feed.dispose();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
