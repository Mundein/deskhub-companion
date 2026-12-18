'use strict';
// ---------------------------------------------------------------------------
// mDNS / Bonjour advertisement: how a DeskHub board finds this app on a
// new home network with zero typing. The app publishes one service and
// the board browses for it, learns the host:port, and polls /state
// there. This file is the app side of that contract; the firmware side
// is built against the constants below, which are also written down in
// NOTES.md ("Discovery contract"). Do not rename them casually — a
// board already shipped looks for exactly this type and name shape.
//
//   Service type:  _deskhub._tcp
//   Instance name: "DeskHub Companion" (bonjour-service appends the
//                  machine's hostname handling and any conflict suffix)
//   Port:          the app's host port (the DeskHost port, default 8780)
//   TXT records:   app=deskhub-companion, role=host,
//                  version=<app version>, path=/state
//
// On Windows and Linux, publishing uses the bonjour-service package:
// pure JavaScript, its own multicast responder, no native code and no
// dependence on a system Avahi/Bonjour daemon. On macOS the system's
// own responder does the announcing (lesson 5). Both work the same in
// Electron and in the plain-Node headless entry.
//
// Five field lessons are baked in below (1 and 2 since v1.2.2):
//
// 1. PIN THE INTERFACE. bonjour-service hands its options to
//    multicast-dns, which joins the multicast group on every interface
//    but sends ALL outgoing multicast through ONE: the address passed
//    as `interface`, or an OS-chosen default when none is passed. On a
//    machine with extra adapters (a Tailscale interface, VM/host-only
//    virtual NICs) the default can be an adapter that is not the home
//    LAN at all — the announcement then leaves on a network with no
//    board on it, and discovery silently never happens (exactly what
//    the first 1.2.1 install on a multi-adapter Windows machine did).
//    So the app picks the LAN address itself (pickLanInterface) and
//    passes it in. That also pins where browse queries are answered
//    from, and needs nothing of the user: no firewall settings, no
//    admin rights — the app's ordinary traffic was already passing.
//
// 2. NEVER FAIL SILENTLY. After publishing, the app browses for its
//    own service; if the announcement is not visible on the network
//    within a few seconds, discoveryStatus() reports a problem and
//    the window shows it ("Discovery problem — …"). multicast-dns
//    'warning' events and bonjour-service's error callback are also
//    routed to the app log instead of being dropped.
//
// 3. PIN THE ADVERTISED ADDRESSES. The `interface` option pins only
//    the multicast socket. bonjour-service's Service.records() builds
//    the announcement's A/AAAA records by enumerating
//    os.networkInterfaces() itself, so on a machine with extra
//    adapters the announcement carries EVERY address - including a
//    Docker bridge gateway (172.18.0.1 on a Docker host) that nothing on
//    the LAN can route to. A board that latches onto that address
//    wedges retrying a dead endpoint while the app's log claims it
//    advertised the LAN address (the 2026-12-18 board OTA proof only
//    passed with a shim hiding the extra interfaces). So after
//    publishing, the advertiser rewrites the service's records()
//    result through pinAddressRecords: only the picked interface's
//    own addresses are announced. See _pinServiceAddresses.
//
// 4. PORT 5353 IS NOT OURS (v1.4.2). On macOS the OS responder
//    (mDNSResponder) owns it, so the socket is opened with address
//    reuse. The bind can still be lost, and multicast-dns reports
//    that as an 'error' event, which kills the process when nobody
//    listens (the 1.4.1 launch crash on a real Mac: "bind EADDRINUSE
//    <lan-ip>:5353"). So every instance made here has its mdns
//    'error' event handled, and a lost bind degrades discovery to
//    'problem' instead of killing the app.
//
// 5. ON macOS, ASK THE OWNER (v1.4.3). Surviving the lost bind
//    (lesson 4) did not make the app audible: a board in the same room
//    never heard a Mac running 1.4.2. mDNSResponder answers for the
//    whole Mac on port 5353, so there the app does not run a responder
//    of its own. It registers the service with mDNSResponder through
//    dns-sd, the command-line client every Mac ships with:
//      dns-sd -R <Name> <Type> <Domain> <Port> [<TXT>...]
//    The registration lasts exactly as long as that process does, so
//    the process IS the announcement: killing it withdraws the
//    service, and it must never outlive the app (see DNS_SD_KEEPER).
//    Looking for other hosts goes through dns-sd too (browseHosts). The pins of lessons 1 and 3 are not needed on this path:
//    mDNSResponder announces on each network with that network's own
//    addresses. If dns-sd cannot register at all, the bonjour-service
//    path is tried as a last resort.
//
// Failure here must never take the app down: a network with multicast
// filtered, or a missing package, just means the board keeps waiting.
// Every entry point reports { ok, error } instead of throwing.
// ---------------------------------------------------------------------------

const os = require('os');
const childProcess = require('child_process');

const SERVICE_TYPE = 'deskhub';
const SERVICE_NAME = 'DeskHub Companion';

// How long the post-start self-check waits to see the app's own
// announcement before calling it a problem. Probing + announcing
// normally settles in 1–3 s; 6 s leaves room for a busy network
// without making the user stare at a wrong "WAITING" for long.
const SELF_CHECK_MS = 6000;

// macOS's Bonjour client. The full path, because an app opened from the
// Finder does not get the PATH a terminal has.
const DNS_SD = '/usr/bin/dns-sd';

// Every dns-sd runs under this small shell script, which ties its life
// to the app's. A force-quit app gets no chance to clean up, but the
// system closes its pipes whatever way it dies. So the script holds the
// reading end of a pipe nobody ever writes to: when that read ends, the
// app is gone, and dns-sd is killed. The script otherwise behaves like
// the command it runs: a TERM is passed on, it ends only after dns-sd
// has ended, and it reports the same exit code.
const DNS_SD_KEEPER = `
trap 'stop=1; [ -n "$kid" ] && kill "$kid"' TERM INT HUP
exec 3<&0
"$@" </dev/null 3<&- &
kid=$!
exec 2>/dev/null
[ -n "$stop" ] && kill "$kid"
( read -r _ <&3; kill "$kid" ) >/dev/null &
watch=$!
exec 3<&- </dev/null
while kill -0 "$kid"; do wait "$kid"; code=$?; done
kill "$watch"
exit "$code"
`;

// The most names one search looks up: each takes two processes.
const MAX_LOOKUPS = 16;

// How long a replaced registration gets to exit before it is forced.
const RETIRE_MS = 1000;

// The exact service definition publish() is called with. Kept pure and
// separate so tests (and the firmware notes) can pin the contract
// without starting a responder.
function serviceDefinition({ port, version }) {
  return {
    name: SERVICE_NAME,
    type: SERVICE_TYPE,
    port,
    txt: {
      app: 'deskhub-companion',
      role: 'host',
      version: String(version || ''),
      path: '/state',
    },
  };
}

// Pure: the dns-sd arguments that register that same definition, so the
// two paths cannot drift apart.
function nativeRegisterArgs({ port, version }) {
  const def = serviceDefinition({ port, version });
  return ['-R', def.name, `_${def.type}._tcp`, 'local', String(def.port),
    ...Object.entries(def.txt).map(([k, v]) => `${k}=${v}`)];
}

// --- Choosing the LAN interface -------------------------------------------
//
// The candidate addresses come from os.networkInterfaces(): every
// non-internal IPv4 address, minus the ranges that can never be the
// home LAN a board sits on:
//
//   100.64.0.0/10  CGNAT — Tailscale and some ISPs live here. A board
//                  on the home WiFi is never reached through it, and
//                  announcing only there is the v1.2.1 failure.
//   169.254.0.0/16 link-local — the address an adapter gives itself
//                  when it has no network; nothing else is on it.
//   127.0.0.0/8    loopback (normally already flagged internal).
//
// Among the survivors, the winner is the adapter whose own subnet
// contains the machine's default gateway, when the OS reports one
// (some Node builds carry a `gateway` field on interface entries;
// where none is reported the preference simply doesn't apply). The
// gateway test is what separates the real LAN NIC from a leftover
// virtual adapter with a plausible-looking private address. With no
// gateway information, the first candidate wins — on a single-adapter
// machine, the common case, that is the only candidate anyway.

function ipv4ToInt(addr) {
  if (typeof addr !== 'string') return null;
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function isUsableLanAddress(addr) {
  const n = ipv4ToInt(addr);
  if (n === null || n === 0) return false;
  const a = Math.floor(n / 16777216); // first octet
  const b = Math.floor(n / 65536) % 256; // second octet
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT / Tailscale
  return true;
}

function inSubnet(addr, network, netmask) {
  const a = ipv4ToInt(addr);
  const net = ipv4ToInt(network);
  const mask = ipv4ToInt(netmask);
  if (a === null || net === null || mask === null || mask === 0) return false;
  return (a & mask) === (net & mask);
}

// Pure: takes an os.networkInterfaces()-shaped table, returns
// { name, address } of the interface to send multicast on, or null
// when the machine has no usable LAN address at all.
function pickLanInterface(interfaces) {
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    for (const a of addrs || []) {
      if (!a || a.internal) continue;
      if (!(a.family === 'IPv4' || a.family === 4)) continue;
      if (!isUsableLanAddress(a.address)) continue;
      candidates.push({
        name, address: a.address, netmask: a.netmask, gateway: a.gateway,
      });
    }
  }
  if (!candidates.length) return null;
  const viaGateway = candidates.find(
    (c) => c.gateway && inSubnet(c.gateway, c.address, c.netmask),
  );
  return viaGateway
    ? { name: viaGateway.name, address: viaGateway.address }
    : { name: candidates[0].name, address: candidates[0].address };
}

// --- Pinning the advertised addresses -------------------------------------
//
// Pure: filter a bonjour-service records() result down to the picked
// interface's own addresses. A records survive only when they carry
// the picked IPv4 address; AAAA records only when the address belongs
// to the picked interface (matched by interface name) in the
// interfaces table; every other record (PTR, SRV, TXT) passes through
// untouched. With no picked interface the list is returned unchanged:
// the OS default was already the fallback, and there is nothing
// better to pin to.
function pinAddressRecords(records, picked, interfaces) {
  if (!picked || !picked.address || !Array.isArray(records)) return records;
  const v6 = new Set();
  for (const a of (interfaces && interfaces[picked.name]) || []) {
    if (a && (a.family === 'IPv6' || a.family === 6) && a.address) {
      v6.add(String(a.address).toLowerCase());
    }
  }
  return records.filter((r) => {
    if (!r) return false;
    if (r.type === 'A') return r.data === picked.address;
    if (r.type === 'AAAA') return v6.has(String(r.data).toLowerCase());
    return true;
  });
}

// Does a browsed service sighting look like THIS app's announcement?
// Name + port + the TXT marker pin it; when the sighting carries the
// addresses it was announced on and we pinned an interface, our own
// address must be among them (another DeskHub Companion on the same
// network — a bench copy, say — must not pass our self-check for us).
function isOwnAnnouncement(svc, { port, address }) {
  if (!svc || svc.port !== port) return false;
  if (typeof svc.name !== 'string' || !svc.name.startsWith(SERVICE_NAME)) return false;
  if (!svc.txt || svc.txt.app !== 'deskhub-companion') return false;
  if (address && Array.isArray(svc.addresses) && svc.addresses.length) {
    if (!svc.addresses.includes(address)) return false;
  }
  return true;
}

// --- dns-sd: running it and reading it (macOS) ------------------------------

// Runs dns-sd processes and knows which are alive.
class DnsSd {
  constructor({ spawn, log } = {}) {
    this._spawn = spawn || childProcess.spawn;
    this._log = log || (() => {});
    this.kids = new Set();
    this.killAll = () => {
      for (const kid of this.kids) {
        try { kid.kill(); } catch { /* already gone */ }
      }
    };
  }

  // Run dns-sd, hand each output line to onLine, and call onEnd(reason)
  // once when the process is over or never started. The process 'exit'
  // hook covers exits that skip stop(); DNS_SD_KEEPER covers the rest.
  run(args, onLine, onEnd) {
    const child = this._spawn('/bin/sh', ['-c', DNS_SD_KEEPER, 'dns-sd-keeper', DNS_SD, ...args],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    if (!this.kids.size) process.on('exit', this.killAll);
    this.kids.add(child);
    let over = false;
    const end = (reason) => {
      if (over) return;
      over = true;
      this.kids.delete(child);
      if (!this.kids.size) process.removeListener('exit', this.killAll);
      onEnd(reason);
    };
    child.on('error', (err) => end(`could not run dns-sd: ${err.message}`));
    child.on('exit', (code, signal) => end(code === 126 || code === 127
      ? `could not run dns-sd (exit code ${code})` // the shell's "cannot run it" codes
      : `dns-sd stopped (${signal || `exit code ${code}`})`));
    if (child.stdin) child.stdin.on('error', () => { /* never written to */ });
    const lines = (stream, handle) => {
      if (!stream) return;
      if (stream.setEncoding) stream.setEncoding('utf8');
      let rest = '';
      stream.on('data', (chunk) => {
        const parts = (rest + chunk).split('\n');
        rest = parts.pop();
        parts.forEach(handle);
      });
    };
    lines(child.stdout, onLine);
    lines(child.stderr, (line) => { if (line.trim()) this._log(`[discovery] dns-sd: ${line.trim()}`); });
    return child;
  }
}

// `dns-sd -B` line -> the instance name that appeared, or null:
//   <time>  Add <flags> <interface> <domain> <type> <Name>
// Interface 1 is the Mac's loopback: nobody else is on it.
function browsedName(line) {
  const m = /\sAdd\s+\S+\s+(-?\d+)\s+\S+\s+\S+\s+(.+?)\s*$/.exec(line);
  return m && Number(m[1]) > 1 ? m[2] : null;
}

// `dns-sd -L` prints two lines per answer: "... can be reached at
// <host>:<port> (interface <n>)", then the TXT record: key=value pairs
// with a space before each and shell characters backslash-escaped.
// Returns a line handler that calls onFound({ host, port, txt }).
function resolveReader(onFound) {
  let at = null;
  return (line) => {
    const m = /can be reached at (\S+):(\d+) \(interface/.exec(line);
    if (m) { at = { host: m[1], port: Number(m[2]) }; return; }
    if (!at || !line.startsWith(' ')) return;
    const txt = {};
    for (const raw of line.match(/(?:\\.|[^ \\])+/g) || []) {
      const pair = raw.replace(/\\(.)/g, '$1');
      const eq = pair.indexOf('=');
      if (eq > 0) txt[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const found = { ...at, txt };
    at = null;
    onFound(found);
  };
}

// `dns-sd -G v4` line -> the IPv4 address, or null:
//   <time>  Add <flags> <interface> <hostname> <address> <ttl>
// (a failed lookup has words after the ttl).
function lookedUpAddress(line) {
  const m = /\sAdd\s.*\s(\d+\.\d+\.\d+\.\d+)\s+\d+\s*$/.exec(line);
  return m && !m[1].startsWith('127.') ? m[1] : null;
}

class MdnsAdvertiser {
  // opts: { log, bonjour, interfaces, selfCheckMs, onDiscovery,
  //         platform, spawn }
  //   bonjour     injectable factory returning a bonjour-service
  //               instance; tests pass a fake, the app passes nothing
  //               and gets the real package (required lazily, so
  //               merely loading this module never fails on a machine
  //               without it).
  //   interfaces  injectable networkInterfaces() table (tests).
  //   platform    process.platform, or a test's choice.
  //   spawn       child_process.spawn, or a test's fake (macOS path).
  //   onDiscovery called whenever the discovery status changes, so
  //               the window can repaint without polling.
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this._factory = opts.bonjour || null;
    this._interfaces = opts.interfaces || null;
    this._selfCheckMs = opts.selfCheckMs != null ? opts.selfCheckMs : SELF_CHECK_MS;
    this._onDiscovery = opts.onDiscovery || null;
    this._platform = opts.platform || process.platform;
    this._dnsSd = new DnsSd({ spawn: opts.spawn, log: this.log });
    this._instance = null;
    this._service = null;
    this._browser = null;
    this._checkInstance = null;
    this._checkTimer = null;
    // macOS path: the current registration ({ port, version, child,
    // name }), the replaced one still exiting, and the running check.
    this._native = null;
    this._retiring = null;
    this._nativeCheck = null;
    this.advertisedPort = null;
    this.interfaceAddress = null;
    this.interfaceName = null;
    // Discovery self-check state: 'idle' (not started), 'checking',
    // 'ok' (own announcement seen on the network), 'problem' (not
    // seen in the window — the board can't find this app either).
    this._discovery = { status: 'idle', detail: '' };
  }

  discoveryStatus() {
    return { ...this._discovery };
  }

  _setDiscovery(status, detail) {
    this._discovery = { status, detail: detail || '' };
    if (this._onDiscovery) {
      try { this._onDiscovery(this.discoveryStatus()); } catch { /* a view must never break discovery */ }
    }
  }

  // Choose the LAN interface and log the choice, by name AND address.
  // On a machine with Tailscale/VPN/VM adapters this choice is the
  // usual suspect when a board cannot find the app. Since v1.2.3 this
  // line is kept in the discovery log file, not just the console.
  _pickInterface() {
    const picked = pickLanInterface(this._interfaces || os.networkInterfaces());
    this.interfaceAddress = picked ? picked.address : null;
    this.interfaceName = picked ? picked.name : null;
    if (picked) {
      this.log(`[discovery] interface chosen: ${picked.name} (${picked.address})`);
    } else {
      this.log('[discovery] no LAN interface found; letting the OS choose the multicast interface');
    }
    return picked;
  }

  _newInstance() {
    // A test's fake still goes through the interface choice, so the
    // choice and its log line are covered too.
    if (this._factory) { this._pickInterface(); return this._factory(); }
    // eslint-disable-next-line global-require
    const { Bonjour } = require('bonjour-service');
    const picked = this._pickInterface();
    // bonjour-service's error callback: fires when answering a query
    // fails on the wire. Its default is to throw — route it to the
    // log instead, so a sick network is visible, never fatal.
    const onError = (err) => {
      this.log(`[discovery] publish error: ${err && err.message ? err.message : err}`);
    };
    const instance = picked
      ? new Bonjour({ interface: picked.address, reuseAddr: true }, onError)
      : new Bonjour({ reuseAddr: true }, onError);
    this._logWarnings(instance, { degrade: true });
    return instance;
  }

  // multicast-dns reports send/join failures as 'warning' events on
  // the responder instance (bonjour-service keeps it at
  // instance.server.mdns). Nothing upstream listens for them, so
  // without this they vanish — attach a logging listener.
  //
  // A failed bind arrives as an 'error' event instead, and an 'error'
  // nobody listens for is thrown (header lesson 4). It is logged here
  // and, with { degrade: true } (the advertiser's own instance), also
  // turns the discovery status to 'problem'. The self-check's instance
  // only logs: its settle logic owns the status. Never throws.
  _logWarnings(instance, { degrade = false } = {}) {
    const mdns = instance && instance.server && instance.server.mdns;
    if (mdns && typeof mdns.on === 'function') {
      mdns.on('warning', (err) => {
        this.log(`[discovery] mdns warning: ${err && err.message ? err.message : err}`);
      });
      mdns.on('error', (err) => {
        const msg = err && err.message ? err.message : String(err);
        try { this.log(`[discovery] mdns error: ${msg}`); } catch { /* a log must never break discovery */ }
        if (degrade) this._setDiscovery('problem', `could not use the discovery port: ${msg}`);
      });
    }
  }

  // Publish (or re-publish, when the port changed) the service, then
  // check that the announcement is actually visible on the network.
  start(port, version) {
    this.stop();
    if (this._platform === 'darwin') return this._startNative(port, version);
    return this._startBonjour(port, version);
  }

  // afterNativeFailure: this is the macOS last resort. The status then
  // stays 'problem' until the self-check has really seen something.
  _startBonjour(port, version, { afterNativeFailure = false } = {}) {
    try {
      this._instance = this._newInstance();
      const def = serviceDefinition({ port, version });
      this._service = this._instance.publish(def);
      this._pinServiceAddresses();
      this.advertisedPort = port;
      const via = this.interfaceAddress ? ` via ${this.interfaceAddress}` : '';
      this.log(`[discovery] advertising _${SERVICE_TYPE}._tcp "${SERVICE_NAME}" on port ${port}${via}`);
      this._runSelfCheck(port, { announceChecking: !afterNativeFailure });
      return { ok: true };
    } catch (err) {
      this._instance = null;
      this._service = null;
      this.advertisedPort = null;
      this._setDiscovery('problem', `could not advertise: ${err.message}`);
      this.log(`[discovery] could not advertise: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  // --- macOS: announce through mDNSResponder (header lesson 5) -------------

  _startNative(port, version) {
    const run = { port, version, child: null, name: null };
    this._native = run;
    this.advertisedPort = port;
    this._setDiscovery('checking', '');
    let result = { ok: true };
    const launch = () => {
      if (this._native !== run) return; // stopped or replaced meanwhile
      this.log(`[discovery] announcing _${SERVICE_TYPE}._tcp "${SERVICE_NAME}" on port ${port} through macOS (dns-sd)`);
      this._armNativeTimeout(run);
      try {
        run.child = this._dnsSd.run(nativeRegisterArgs({ port, version }),
          (line) => this._onRegisterLine(run, line),
          (reason) => this._nativeFailed(run, reason));
      } catch (err) {
        result = this._nativeFailed(run, `could not run dns-sd: ${err.message}`);
      }
    };
    // A replaced registration must be gone first: while mDNSResponder
    // still holds the old one, it would rename ours to "... (2)".
    const old = this._retiring;
    if (old && this._dnsSd.kids.has(old)) {
      const force = setTimeout(() => { try { old.kill('SIGKILL'); } catch { /* gone */ } }, RETIRE_MS);
      if (force.unref) force.unref();
      old.once('exit', () => { clearTimeout(force); launch(); });
    } else {
      launch();
    }
    return result;
  }

  // dns-sd reports each change to the registration as one line:
  //   <time>  Got a reply for service <Name>._deskhub._tcp.local.: <what>
  // <Name> can differ from ours: when another copy on the network holds
  // the name, mDNSResponder picks "DeskHub Companion (2)".
  _onRegisterLine(run, line) {
    if (this._native !== run) return;
    const m = /Got a reply for service (.+)\._deskhub\._tcp\S*: (.+?)\s*$/.exec(line);
    if (!m) return;
    if (/^Name now registered/.test(m[2])) {
      run.name = m[1];
      this.log(`[discovery] macOS registered "${run.name}"`);
      this._runNativeCheck(run);
    } else if (/^Name registration removed/.test(m[2])) {
      // dns-sd is still running and may be given a new name.
      this._endNativeCheck();
      this.log('[discovery] macOS withdrew the registration');
      this._setDiscovery('problem', 'macOS withdrew the announcement');
    } else {
      this._nativeFailed(run, `macOS refused the registration: ${m[2]}`);
    }
  }

  // The registration is over without stop() asking for it. Say so, and
  // if it never got registered at all, try the bonjour-service path.
  _nativeFailed(run, reason) {
    if (this._native !== run) return { ok: true }; // stop() did this
    this._stopNative();
    this.advertisedPort = null;
    this.log(`[discovery] macOS announcement failed: ${reason}`);
    this._setDiscovery('problem', `macOS announcement failed: ${reason}`);
    if (run.name) return { ok: false, error: reason };
    this.log('[discovery] falling back to the built-in responder');
    return this._startBonjour(run.port, run.version, { afterNativeFailure: true });
  }

  _stopNative() {
    this._endNativeCheck();
    if (this._native && this._native.child) this._retiring = this._native.child;
    this._native = null;
    this._dnsSd.killAll();
  }

  // The macOS self-check asks mDNSResponder from separate dns-sd
  // processes, the way any other app on the Mac would: browse for the
  // type, find the registered name, resolve it, and compare port and
  // TXT. (A browse of our own cannot listen here: port 5353 is taken.)
  // It proves that the system responder is announcing us on a real
  // network; whether a board hears it, only the board can tell.
  _runNativeCheck(run) {
    this._endNativeCheck();
    this._setDiscovery('checking', '');
    this._armNativeTimeout(run);
    const check = { kids: [] };
    this._nativeCheck = check;
    const live = () => this._nativeCheck === check;
    const look = (args, onLine) => {
      if (!live()) return;
      const broken = (reason) => {
        if (!live()) return;
        this._endNativeCheck();
        this.log(`[discovery] self-check could not run: ${reason}`);
        this._setDiscovery('problem', `self-check could not run: ${reason}`);
      };
      try {
        check.kids.push(this._dnsSd.run(args, (line) => { if (live()) onLine(line); }, broken));
      } catch (err) { broken(err.message); }
    };
    const type = `_${SERVICE_TYPE}._tcp`;
    let resolving = false;
    look(['-B', type, 'local'], (line) => {
      if (resolving || browsedName(line) !== run.name) return;
      resolving = true;
      look(['-L', run.name, type, 'local'], resolveReader(({ port, txt }) => {
        if (port !== run.port || txt.app !== 'deskhub-companion') return;
        this._endNativeCheck();
        this.log('[discovery] self-check ok: macOS is announcing this app on the network');
        this._setDiscovery('ok', 'announced by macOS on this network');
      }));
    });
  }

  _armNativeTimeout(run) {
    if (this._checkTimer) clearTimeout(this._checkTimer);
    this._checkTimer = setTimeout(() => {
      if (this._native !== run) return;
      this._endNativeCheck();
      const secs = Math.round(this._selfCheckMs / 1000);
      this.log(`[discovery] self-check FAILED: own _${SERVICE_TYPE}._tcp announcement not visible after ${secs}s — the board cannot find this app`);
      this._setDiscovery('problem', `own announcement not visible on this network after ${secs}s`);
    }, this._selfCheckMs);
    if (this._checkTimer.unref) this._checkTimer.unref();
  }

  _endNativeCheck() {
    if (this._checkTimer) { clearTimeout(this._checkTimer); this._checkTimer = null; }
    const check = this._nativeCheck;
    this._nativeCheck = null;
    for (const kid of (check && check.kids) || []) {
      try { kid.kill(); } catch { /* already gone */ }
    }
  }

  // Rewrite the published service's records() so the announcement
  // carries only the picked interface's addresses (header lesson 3).
  // bonjour-service computes the announcement packet from records()
  // after its probe - and the goodbye packet from records() again at
  // teardown - so wrapping the method here, synchronously after
  // publish(), covers both. A service without a records() method (a
  // test fake) is left alone.
  _pinServiceAddresses() {
    const svc = this._service;
    if (!svc || typeof svc.records !== 'function' || !this.interfaceAddress) return;
    const original = svc.records.bind(svc);
    const picked = { name: this.interfaceName, address: this.interfaceAddress };
    svc.records = () => pinAddressRecords(
      original(), picked, this._interfaces || os.networkInterfaces());
    this.log('[discovery] advertised addresses pinned to '
      + this.interfaceAddress + ' (' + (this.interfaceName || 'interface unknown') + ')');
  }

  // Browse for our own service and judge what comes back. The browse
  // runs on its OWN responder instance, not the advertiser's: a
  // socket bound to one interface address does not reliably receive
  // its own multicast back (bench-proved on a Docker host with this code:
  // the advertiser's own browser heard nothing in 6 s while an
  // independent browse resolved the service at once). A second
  // instance is a listener in the same position as any other device
  // on the network — it hears the advertiser's announcements (sent
  // on the pinned interface at ~1 s and ~4 s, then backing off) plus
  // any answers, which is exactly what a board would hear. Seeing
  // our announcement proves it reached the network; not seeing it in
  // the window means the board won't see it either, and that is
  // said out loud.
  _runSelfCheck(port, { announceChecking = true } = {}) {
    if (announceChecking) this._setDiscovery('checking', '');
    let settled = false;
    const settle = (status, detail, logLine) => {
      if (settled) return;
      settled = true;
      if (this._checkTimer) { clearTimeout(this._checkTimer); this._checkTimer = null; }
      if (this._browser && typeof this._browser.stop === 'function') {
        try { this._browser.stop(); } catch { /* already gone */ }
      }
      this._browser = null;
      if (this._checkInstance) {
        try { this._checkInstance.destroy(); } catch { /* already gone */ }
        this._checkInstance = null;
      }
      this._setDiscovery(status, detail);
      if (logLine) this.log(logLine);
    };
    try {
      this._browser = this._newCheckBrowser();
      if (this._browser && typeof this._browser.on === 'function') {
        this._browser.on('up', (svc) => {
          if (isOwnAnnouncement(svc, { port, address: this.interfaceAddress })) {
            const where = this.interfaceAddress ? ` on ${this.interfaceAddress}` : '';
            settle('ok', `announcement visible${where}`,
              `[discovery] self-check ok: announcement visible on the network${where}`);
          }
        });
      }
    } catch (err) {
      settle('problem', `self-check could not run: ${err.message}`,
        `[discovery] self-check could not run: ${err.message}`);
      return;
    }
    this._checkTimer = setTimeout(() => {
      const secs = Math.round(this._selfCheckMs / 1000);
      settle('problem',
        `own announcement not visible on this network after ${secs}s`,
        `[discovery] self-check FAILED: own _${SERVICE_TYPE}._tcp announcement not visible after ${secs}s — the board cannot find this app`);
    }, this._selfCheckMs);
    if (this._checkTimer.unref) this._checkTimer.unref();
  }

  // The browser the self-check listens with. With an injected factory
  // (tests) it browses on the one fake instance; with the real
  // package it gets a dedicated Bonjour instance of its own — see
  // _runSelfCheck for why it must not share the advertiser's socket.
  // The checker publishes nothing; it only listens, so it needs no
  // interface pin (its ears are on every interface, like a board's).
  _newCheckBrowser() {
    if (this._factory) return this._instance.find({ type: SERVICE_TYPE });
    // eslint-disable-next-line global-require
    const { Bonjour } = require('bonjour-service');
    this._checkInstance = new Bonjour({ reuseAddr: true }, (err) => {
      this.log(`[discovery] self-check error: ${err && err.message ? err.message : err}`);
    });
    this._logWarnings(this._checkInstance);
    return this._checkInstance.find({ type: SERVICE_TYPE });
  }

  stop() {
    this._stopNative();
    if (this._checkTimer) { clearTimeout(this._checkTimer); this._checkTimer = null; }
    if (this._browser && typeof this._browser.stop === 'function') {
      try { this._browser.stop(); } catch { /* already gone */ }
    }
    this._browser = null;
    if (this._checkInstance) {
      try { this._checkInstance.destroy(); } catch { /* already gone */ }
      this._checkInstance = null;
    }
    try {
      if (this._instance) this._instance.destroy();
    } catch { /* already gone — stopping must never throw */ }
    this._instance = null;
    this._service = null;
    this.advertisedPort = null;
    this.interfaceAddress = null;
    this.interfaceName = null;
    this._discovery = { status: 'idle', detail: '' };
  }
}

// --- Finding other DeskHub hosts (v1.3.0 guided mirror flow) ---------------
// The mirror flow starts from a pick list, not an address box. This
// browses _deskhub._tcp for a few seconds and turns what answered into
// list entries. Only services that announce themselves are found: today
// that means other copies of this app (the contract above). The
// Python DeskHub host does not announce, so it is reached through the
// advanced "enter an address" fallback instead.

// Pure: bonjour-service sightings -> [{ name, label, address, port,
// version }]. Drops this app's own announcement (our port on one of our
// own addresses) and duplicates (the same service seen twice).
function hostsFromServices(services, { ownPort, ownAddresses = [] } = {}) {
  const own = new Set(ownAddresses.map((a) => String(a).toLowerCase()));
  const out = [];
  const seen = new Set();
  for (const svc of services || []) {
    if (!svc || !Number.isInteger(svc.port)) continue;
    const addrs = [...(svc.addresses || []), svc.referer && svc.referer.address].filter(Boolean);
    const v4 = addrs.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    const address = v4 || addrs[0];
    if (!address) continue;
    const mine = svc.port === ownPort && addrs.some((a) => own.has(String(a).toLowerCase()));
    if (mine) continue;
    const key = `${address}:${svc.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const hostName = String(svc.host || '').replace(/\.local\.?$/i, '').replace(/\.$/, '');
    out.push({
      name: String(svc.name || SERVICE_NAME),
      label: hostName || address,
      address,
      port: svc.port,
      version: (svc.txt && svc.txt.version) || '',
    });
  }
  return out;
}

// Browse for `ms` milliseconds and resolve the list. Never rejects: a
// browse that cannot start resolves { hosts: [], error } so the window
// can say why in plain words. On macOS the search goes through the
// system responder (header lesson 5); platform and spawn are for tests.
function browseHosts({ ms = 4000, ownPort, ownAddresses, bonjour,
  platform = process.platform, spawn } = {}) {
  if (platform === 'darwin' && !bonjour) return browseHostsNative({ ms, ownPort, ownAddresses, spawn });
  return new Promise((resolve) => {
    let instance; let browser;
    let mdnsError = '';
    const found = [];
    try {
      if (bonjour) {
        instance = bonjour();
      } else {
        // eslint-disable-next-line global-require
        const { Bonjour } = require('bonjour-service');
        instance = new Bonjour({ reuseAddr: true });
        // A lost bind is an 'error' event (header lesson 4): keep the
        // first one, to say why when the browse finds nothing.
        instance.server.mdns.on('error', (err) => {
          if (!mdnsError) mdnsError = `could not search this network: ${err && err.message ? err.message : err}`;
        });
      }
      browser = instance.find({ type: SERVICE_TYPE });
      browser.on('up', (svc) => found.push(svc));
    } catch (err) {
      try { if (instance) instance.destroy(); } catch { /* gone */ }
      resolve({ hosts: [], error: `could not search this network: ${err.message}` });
      return;
    }
    setTimeout(() => {
      try { browser.stop(); } catch { /* gone */ }
      try { instance.destroy(); } catch { /* gone */ }
      const hosts = hostsFromServices(found, { ownPort, ownAddresses });
      resolve({ hosts, error: hosts.length ? '' : mdnsError });
    }, ms);
  });
}

// The same search through dns-sd: browse for names, resolve each to a
// host and port, look up the host's address. Whatever has been answered
// after `ms` is the list; a lookup that fails only loses its own host.
function browseHostsNative({ ms, ownPort, ownAddresses, spawn }) {
  return new Promise((resolve) => {
    const dnsSd = new DnsSd({ spawn });
    const type = `_${SERVICE_TYPE}._tcp`;
    const found = new Map(); // name -> a sighting hostsFromServices reads
    let done = false;
    let timer = null;
    const finish = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dnsSd.killAll();
      const hosts = hostsFromServices(found.values(), { ownPort, ownAddresses });
      resolve({ hosts, error: why && !hosts.length ? `could not search this network: ${why}` : '' });
    };
    const look = (args, onLine, onEnd) => {
      try {
        dnsSd.run(args, (line) => { if (!done) onLine(line); }, onEnd);
      } catch (err) { onEnd(`could not run dns-sd: ${err.message}`); }
    };
    const lost = () => { /* this one host stays out of the list */ };
    timer = setTimeout(() => finish(), ms);
    look(['-B', type, 'local'], (line) => {
      const name = browsedName(line);
      if (!name || found.has(name) || found.size >= MAX_LOOKUPS) return;
      const svc = { name, addresses: [] };
      found.set(name, svc);
      look(['-L', name, type, 'local'], resolveReader((at) => {
        if (svc.host) return; // the same answer, on another interface
        Object.assign(svc, at);
        look(['-G', 'v4', at.host], (reply) => {
          const address = lookedUpAddress(reply);
          if (address) svc.addresses.push(address);
        }, lost);
      }), lost);
    }, finish);
  });
}

module.exports = {
  hostsFromServices,
  browseHosts,
  SERVICE_TYPE,
  SERVICE_NAME,
  SELF_CHECK_MS,
  serviceDefinition,
  nativeRegisterArgs,
  pickLanInterface,
  pinAddressRecords,
  isOwnAnnouncement,
  MdnsAdvertiser,
};
