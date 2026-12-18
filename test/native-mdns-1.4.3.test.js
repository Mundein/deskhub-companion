'use strict';
// v1.4.3: on macOS the app announces itself through the system's own
// Bonjour responder (a dns-sd child process). The output lines the fakes
// print are in the format of Apple's dns-sd source.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { MdnsAdvertiser, browseHosts } = require('../src/core/mdns');

const NAME = 'DeskHub Companion';
const REGISTERED = `11:40:00.100  Got a reply for service ${NAME}._deskhub._tcp.local.: Name now registered and active\n`;
const browsed = (iface, name = NAME) => `11:40:00.200  Add        2 ${String(iface).padStart(3)} local.               _deskhub._tcp.       ${name}\n`;
const resolved = (port, txt = ' app=deskhub-companion role=host version=1.4.3 path=/state') => `11:40:00.300  DeskHub\\032Companion._deskhub._tcp.local. can be reached at my-mac.local.:${port} (interface 4)\n${txt}\n`;
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake spawn. dns-sd runs under a shell script that ties it to the
// app's life; kid.cmd and kid.args are the command that script is given.
function fakeSpawn(kids) {
  return (cmd, args, options) => {
    assert.strictEqual(cmd, '/bin/sh');
    assert.strictEqual(args[0], '-c');
    assert.strictEqual(options.stdio[0], 'pipe', 'the pipe whose closing means the app is gone');
    const kid = new EventEmitter();
    Object.assign(kid, {
      cmd: args[3], args: args.slice(4), stdout: new EventEmitter(), stderr: new EventEmitter(), signals: [],
    });
    kid.kill = (sig) => {
      kid.signals.push(sig || 'SIGTERM');
      setImmediate(() => kid.emit('exit', null, sig || 'SIGTERM'));
    };
    kids.push(kid);
    return kid;
  };
}

// An advertiser with that fake spawn (kids, in spawn order) and a fake
// bonjour-service that counts publications.
function rig(opts = {}) {
  const r = { kids: [], published: [], logs: [], statuses: [] };
  const browser = new EventEmitter(); browser.stop = () => {};
  r.browser = browser;
  r.adv = new MdnsAdvertiser({
    platform: 'darwin',
    log: (m) => r.logs.push(m),
    onDiscovery: (d) => r.statuses.push(d.status),
    selfCheckMs: 5000,
    spawn: fakeSpawn(r.kids),
    bonjour: () => ({
      publish: (def) => { r.published.push(def); return {}; }, destroy: () => {}, find: () => browser,
    }),
    ...opts,
  });
  r.status = () => r.adv.discoveryStatus().status;
  return r;
}

test('macOS: registers the exact contract through dns-sd, publishes nothing itself; stop() kills it', async () => {
  const r = rig();
  assert.deepStrictEqual(r.adv.start(8780, '1.4.3'), { ok: true });
  assert.strictEqual(r.kids.length, 1);
  assert.strictEqual(r.kids[0].cmd, '/usr/bin/dns-sd');
  assert.deepStrictEqual(r.kids[0].args, ['-R', 'DeskHub Companion', '_deskhub._tcp', 'local', '8780',
    'app=deskhub-companion', 'role=host', 'version=1.4.3', 'path=/state']);
  assert.deepStrictEqual(r.published, []);
  r.adv.stop();
  assert.deepStrictEqual(r.kids[0].signals, ['SIGTERM']);
  await tick(); await tick();
  assert.strictEqual(r.status(), 'idle', 'a stop we asked for is not a failure');
  assert.deepStrictEqual(r.published, []);
});

test('other platforms: bonjour-service as before, no dns-sd', () => {
  for (const platform of ['win32', 'linux']) {
    const r = rig({ platform });
    assert.strictEqual(r.adv.start(8780, '1.4.3').ok, true);
    assert.strictEqual(r.kids.length, 0);
    assert.deepStrictEqual(r.published, [{
      name: NAME, type: 'deskhub', port: 8780,
      txt: { app: 'deskhub-companion', role: 'host', version: '1.4.3', path: '/state' },
    }]);
    r.adv.stop();
  }
});

test('macOS self-check: ok only after a separate browse AND resolve find this app', async () => {
  const r = rig();
  r.adv.start(8780, '1.4.3');
  // Split mid-line: output arrives in arbitrary chunks.
  r.kids[0].stdout.emit('data', REGISTERED.slice(0, 40));
  assert.strictEqual(r.kids.length, 1);
  r.kids[0].stdout.emit('data', REGISTERED.slice(40));
  const browse = r.kids[1];
  assert.deepStrictEqual(browse.args, ['-B', '_deskhub._tcp', 'local']);
  browse.stdout.emit('data', browsed(1)); // loopback only
  browse.stdout.emit('data', browsed(4, 'DeskHub Companion (2)')); // another copy
  assert.strictEqual(r.kids.length, 2);
  browse.stdout.emit('data', browsed(4));
  const resolve = r.kids[2];
  assert.deepStrictEqual(resolve.args, ['-L', NAME, '_deskhub._tcp', 'local']);
  resolve.stdout.emit('data', resolved(9999)); // wrong port
  assert.strictEqual(r.status(), 'checking');
  resolve.stdout.emit('data', resolved(8780, ' app=other')); // wrong app
  assert.strictEqual(r.status(), 'checking');
  resolve.stdout.emit('data', resolved(8780));
  assert.strictEqual(r.status(), 'ok');
  // The check's processes are done; the registration stays.
  assert.strictEqual(browse.signals.length, 1);
  assert.strictEqual(resolve.signals.length, 1);
  assert.strictEqual(r.kids[0].signals.length, 0);
  await tick(); await tick();
  assert.strictEqual(r.status(), 'ok');
  r.adv.stop();
});

test('macOS self-check: registered but never seen is a problem, so is silence', async () => {
  for (const registered of [true, false]) {
    const r = rig({ selfCheckMs: 30 });
    r.adv.start(8780, '1.4.3');
    if (registered) r.kids[0].stdout.emit('data', REGISTERED);
    await sleep(80);
    assert.strictEqual(r.status(), 'problem');
    assert.ok(r.logs.some((l) => l.includes('self-check FAILED')));
    r.adv.stop();
  }
});

test('macOS: dns-sd dying later degrades to a problem, logged, no throw', () => {
  const r = rig();
  r.adv.start(8780, '1.4.3');
  r.kids[0].stdout.emit('data', REGISTERED);
  assert.doesNotThrow(() => r.kids[0].emit('exit', 1, null));
  assert.strictEqual(r.status(), 'problem');
  assert.ok(r.logs.some((l) => l.startsWith('[discovery]') && l.includes('exit code 1')));
  assert.ok(r.kids[1].signals.length >= 1, 'the running self-check is ended too');
  r.adv.stop();
});

test('macOS: failing at start falls back to bonjour-service, and stays a problem until that is seen', () => {
  const failures = {
    'missing binary': (kid) => kid.emit('error', new Error('spawn /usr/bin/dns-sd ENOENT')),
    'missing binary, as the shell reports it': (kid) => kid.emit('exit', 127, null),
    'early exit': (kid) => kid.emit('exit', 255, null),
    refused: (kid) => kid.stdout.emit('data', REGISTERED.replace('Name now registered and active', 'Error -65570')),
  };
  for (const [what, fail] of Object.entries(failures)) {
    const r = rig();
    r.adv.start(8780, '1.4.3');
    assert.doesNotThrow(() => fail(r.kids[0]), what);
    assert.strictEqual(r.published.length, 1, what);
    assert.strictEqual(r.status(), 'problem', what);
    assert.ok(r.logs.some((l) => l.includes('macOS announcement failed')), what);
    r.browser.emit('up', { name: NAME, port: 8780, txt: { app: 'deskhub-companion' }, addresses: [] });
    assert.strictEqual(r.status(), 'ok', what);
    r.adv.stop();
  }
  // spawn itself throwing is the same story.
  const r = rig({ spawn: () => { throw new Error('EAGAIN'); } });
  assert.doesNotThrow(() => r.adv.start(8780, '1.4.3'));
  assert.strictEqual(r.published.length, 1);
  assert.strictEqual(r.status(), 'problem');
  r.adv.stop();
});

test('macOS: a restart waits for the old registration to be gone', async () => {
  const r = rig();
  r.adv.start(8780, '1.4.3');
  r.adv.start(8781, '1.4.3');
  r.adv.start(8782, '1.4.3'); // replaced again before the old one left
  assert.strictEqual(r.kids.length, 1, 'never two registrations at once');
  await tick(); await tick();
  assert.strictEqual(r.kids.length, 2);
  assert.strictEqual(r.kids[1].args[4], '8782');
  assert.strictEqual(r.status(), 'checking');
  r.adv.stop();
});

// --- Looking for other hosts ---

const ADDRESS = '11:40:00.400  Add  40000002  N    4  my-mac.local.                          10.0.0.7                                     120\n';

test('macOS browse: dns-sd answers become the same host list bonjour-service gives', async () => {
  const kids = [];
  const p = browseHosts({ ms: 40, ownPort: 8780, ownAddresses: ['10.0.0.5'], platform: 'darwin', spawn: fakeSpawn(kids) });
  assert.deepStrictEqual(kids[0].args, ['-B', '_deskhub._tcp', 'local']);
  const header = 'Browsing for _deskhub._tcp.local\nDATE: ---Fri 18 Dec 2026---\n11:40:00.000  ...STARTING...\n'
    + 'Timestamp     A/R    Flags  if Domain               Service Type         Instance Name\n';
  kids[0].stdout.emit('data', header + browsed(1, 'Loopback Only') + browsed(4) + browsed(5)
    + browsed(4, 'DeskHub Companion (2)') + browsed(4, 'Silent'));
  // One lookup per name, however many interfaces it was seen on.
  assert.deepStrictEqual(kids.slice(1).map((k) => k.args), [
    ['-L', NAME, '_deskhub._tcp', 'local'],
    ['-L', 'DeskHub Companion (2)', '_deskhub._tcp', 'local'],
    ['-L', 'Silent', '_deskhub._tcp', 'local'],
  ]);
  kids[1].stdout.emit('data', resolved(8780, ' app=deskhub-companion role=host version=1.4.3\\ beta path=/state'));
  kids[1].stdout.emit('data', resolved(8780)); // again, on the other interface
  kids[2].stdout.emit('data', resolved(8780).replace('my-mac', 'this-mac'));
  assert.deepStrictEqual(kids.slice(4).map((k) => k.args), [['-G', 'v4', 'my-mac.local.'], ['-G', 'v4', 'this-mac.local.']]);
  kids[4].stdout.emit('data', 'Timestamp     A/R  Flags         IF  Hostname\n' + ADDRESS);
  kids[5].stdout.emit('data', ADDRESS.replace('10.0.0.7', '127.0.0.1')); // loopback is no address for a peer
  kids[5].stdout.emit('data', ADDRESS.replace('my-mac', 'this-mac').replace('10.0.0.7', '10.0.0.5')); // this app
  kids[3].emit('exit', 1, null); // a failed lookup only loses its own host
  const native = await p;
  assert.ok(kids.every((k, n) => n === 3 || k.signals.length >= 1), 'nothing is left running');

  const browser = new EventEmitter(); browser.stop = () => {};
  const q = browseHosts({ ms: 5, ownPort: 8780, ownAddresses: ['10.0.0.5'], platform: 'linux', bonjour: () => ({ find: () => browser, destroy: () => {} }) });
  browser.emit('up', { name: NAME, host: 'my-mac.local', port: 8780, addresses: ['10.0.0.7'], txt: { version: '1.4.3 beta' } });
  assert.deepStrictEqual(native, await q);
  assert.deepStrictEqual(native, { hosts: [{ name: NAME, label: 'my-mac', address: '10.0.0.7', port: 8780, version: '1.4.3 beta' }], error: '' });
});

test('macOS browse: failure says why, garbage is ignored, nothing throws', async () => {
  const run = async (act, spawnFn) => {
    const kids = [];
    const p = browseHosts({ ms: 30, platform: 'darwin', spawn: spawnFn || fakeSpawn(kids) });
    if (act) act(kids);
    return p;
  };
  const why = 'could not search this network: ';
  assert.deepStrictEqual(await run((k) => k[0].emit('exit', 127, null)), { hosts: [], error: `${why}could not run dns-sd (exit code 127)` });
  assert.deepStrictEqual(await run((k) => k[0].emit('error', new Error('ENOENT'))), { hosts: [], error: `${why}could not run dns-sd: ENOENT` });
  assert.deepStrictEqual(await run(null, () => { throw new Error('EAGAIN'); }), { hosts: [], error: `${why}could not run dns-sd: EAGAIN` });
  assert.deepStrictEqual(await run(), { hosts: [], error: '' }, 'an empty network is not an error');
  assert.deepStrictEqual(await run((k) => {
    k[0].stdout.emit('data', `\n\x00\u00ff garbage Add\n11:40:00.200  Error code -65570\n${browsed(4).replace('Add', 'Rmv')}`);
    assert.strictEqual(k.length, 1);
    k[0].stdout.emit('data', browsed(4, '$(reboot); "x"')); // a name is only ever an argument
    assert.strictEqual(k[1].args[1], '$(reboot); "x"');
    k[1].stdout.emit('data', '11:40:00.300  x can be reached at :notaport (interface 4)\n garbage=\\\n');
    for (let n = 0; n < 100; n++) k[0].stdout.emit('data', browsed(4, `n${n}`));
    assert.strictEqual(k.length, 17, 'a noisy network cannot start endless processes');
  }), { hosts: [], error: '' });
});

// --- Real processes from here on ---
// The app's death, for real: a parent process runs the advertiser and
// dies; a stand-in for dns-sd records its pid and would run for minutes.

const MDNS = JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'mdns.js'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(20); // eslint-disable-line no-await-in-loop
  }
  return Boolean(check());
}

const deaths = {
  'force quit (SIGKILL)': { signal: 'SIGKILL' },
  'normal stop, then exit': { signal: 'SIGTERM', onTerm: 'adv.stop(); process.exit(0);' },
  'exit that skips stop()': { signal: 'SIGTERM', onTerm: 'process.exit(0);' },
  'crash (uncaught exception)': { signal: 'SIGTERM', onTerm: 'throw new Error("boom");' },
};
for (const [how, { signal, onTerm }] of Object.entries(deaths)) {
  test(`no orphans: ${how} ends the announcement`, { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskhub-native-'));
    const standIn = path.join(dir, 'dns-sd');
    const pidFile = path.join(dir, 'pid');
    fs.writeFileSync(standIn, `#!/bin/sh\necho $$ > '${pidFile}.tmp'\nmv '${pidFile}.tmp' '${pidFile}'\nexec sleep 300\n`, { mode: 0o755 });
    // The sibling outlives the app: it must not hold the pipe open.
    const parent = spawn(process.execPath, ['-e', `
      const { spawn } = require('child_process');
      const { MdnsAdvertiser } = require(${MDNS});
      const adv = new MdnsAdvertiser({ platform: 'darwin',
        spawn: (c, a, o) => spawn(c, a.map((x) => (x === '/usr/bin/dns-sd' ? ${JSON.stringify(standIn)} : x)), o) });
      adv.start(8780, '1.4.3');
      const sibling = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
      console.log(sibling.pid);
      process.on('SIGTERM', () => { ${onTerm || ''} });
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    parent.stdout.on('data', (d) => { out += d; });
    let pid = 0;
    try {
      assert.ok(await until(() => fs.existsSync(pidFile) && out.includes('\n')), 'started');
      pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(alive(pid));
      parent.kill(signal);
      assert.ok(await until(() => !alive(pid), 3000), 'gone within 3 seconds');
      assert.ok(alive(Number(out)), 'the sibling was still there');
    } finally {
      parent.kill('SIGKILL');
      for (const p of [Number(out), pid]) if (p && alive(p)) process.kill(p, 'SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

const onMac = { skip: process.platform !== 'darwin' };

test('on a real Mac: mDNSResponder takes the registration and the self-check sees it', onMac, async () => {
  const logs = [];
  const adv = new MdnsAdvertiser({ log: (m) => logs.push(m) });
  try {
    adv.start(8782, '1.4.3');
    await until(() => adv.discoveryStatus().status !== 'checking', 8000);
    assert.strictEqual(adv.discoveryStatus().status, 'ok', logs.join('\n'));
  } finally { adv.stop(); }
});

test('on a real Mac: a browse finds a running app, and not after a force quit', onMac, async () => {
  const parent = spawn(process.execPath, ['-e',
    `const { MdnsAdvertiser } = require(${MDNS});
     new MdnsAdvertiser({ log: console.log }).start(8783, '1.4.3');`], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  parent.stdout.on('data', (d) => { out += d; });
  const search = async () => {
    const { hosts, error } = await browseHosts({ ms: 3000 });
    assert.strictEqual(error, '');
    return hosts.filter((h) => h.port === 8783);
  };
  try {
    assert.ok(await until(() => out.includes('self-check ok'), 8000), out);
    const [host] = await search();
    assert.ok(host, 'found while running');
    assert.strictEqual(host.version, '1.4.3');
  } finally { parent.kill('SIGKILL'); }
  await until(() => parent.exitCode !== null || parent.signalCode !== null);
  assert.deepStrictEqual(await search(), [], 'gone after the force quit');
  assert.notStrictEqual(spawnSync('pgrep', ['-f', 'dns-sd.* 8783 ']).status, 0, 'no dns-sd left behind');
});
