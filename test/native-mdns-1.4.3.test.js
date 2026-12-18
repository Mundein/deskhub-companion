'use strict';
// v1.4.3: on macOS the app announces itself through the system's own
// Bonjour responder (a dns-sd child process). The output lines the fakes
// print are in the format of Apple's dns-sd source.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { MdnsAdvertiser } = require('../src/core/mdns');

const NAME = 'DeskHub Companion';
const REGISTERED = `11:40:00.100  Got a reply for service ${NAME}._deskhub._tcp.local.: Name now registered and active\n`;
const browsed = (iface, name = NAME) => `11:40:00.200  Add        2 ${String(iface).padStart(3)} local.               _deskhub._tcp.       ${name}\n`;
const resolved = (port, txt = ' app=deskhub-companion role=host version=1.4.3 path=/state') => `11:40:00.300  DeskHub\\032Companion._deskhub._tcp.local. can be reached at my-mac.local.:${port} (interface 4)\n${txt}\n`;
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An advertiser with a fake spawn (kids, in spawn order) and a fake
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
    spawn: (cmd, args) => {
      const kid = new EventEmitter();
      Object.assign(kid, { cmd, args, stdout: new EventEmitter(), stderr: new EventEmitter(), signals: [] });
      kid.kill = (sig) => {
        kid.signals.push(sig || 'SIGTERM');
        setImmediate(() => kid.emit('exit', null, sig || 'SIGTERM'));
      };
      r.kids.push(kid);
      return kid;
    },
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

// Real processes from here on.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(20); // eslint-disable-line no-await-in-loop
  return !alive(pid);
}

test('no orphans: the child is gone after stop(), and after an exit that skips stop()', async () => {
  const sleeper = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let kid;
  const r = rig({ spawn: () => { kid = sleeper(); return kid; } });
  r.adv.start(8780, '1.4.3');
  assert.ok(alive(kid.pid));
  r.adv.stop();
  assert.ok(await gone(kid.pid), 'after stop()');

  const script = `
    const { spawn } = require('child_process');
    const { MdnsAdvertiser } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'mdns.js'))});
    new MdnsAdvertiser({ platform: 'darwin', spawn: () => {
      const k = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log(k.pid); return k;
    } }).start(8780, '1.4.3');
    process.exit(0);`;
  const pid = Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim());
  assert.ok(pid > 0);
  assert.ok(await gone(pid), 'after process.exit()');
});

test('on a real Mac: mDNSResponder takes the registration and the self-check sees it', { skip: process.platform !== 'darwin' }, async () => {
  const logs = [];
  const real = [];
  const adv = new MdnsAdvertiser({
    log: (m) => logs.push(m),
    spawn: (...a) => { const k = spawn(...a); real.push(k.pid); return k; },
  });
  try {
    adv.start(8782, '1.4.3');
    for (let i = 0; i < 80 && adv.discoveryStatus().status === 'checking'; i++) await sleep(100); // eslint-disable-line no-await-in-loop
    assert.strictEqual(adv.discoveryStatus().status, 'ok', logs.join('\n'));
  } finally { adv.stop(); }
  for (const pid of real) assert.ok(await gone(pid), 'no dns-sd left behind'); // eslint-disable-line no-await-in-loop
});
