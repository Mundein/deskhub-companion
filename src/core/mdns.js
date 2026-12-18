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
// Publishing uses the bonjour-service package: pure JavaScript, its own
// multicast responder, no native code and no dependence on a system
// Avahi/Bonjour daemon — which is why the same code works in Electron
// and in the plain-Node headless entry, on all three OSes.
//
// Four field lessons are baked in below (1 and 2 since v1.2.2):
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
// Failure here must never take the app down: a network with multicast
// filtered, or a missing package, just means the board keeps waiting.
// Every entry point reports { ok, error } instead of throwing.
// ---------------------------------------------------------------------------

const os = require('os');

const SERVICE_TYPE = 'deskhub';
const SERVICE_NAME = 'DeskHub Companion';

// How long the post-start self-check waits to see the app's own
// announcement before calling it a problem. Probing + announcing
// normally settles in 1–3 s; 6 s leaves room for a busy network
// without making the user stare at a wrong "WAITING" for long.
const SELF_CHECK_MS = 6000;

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

class MdnsAdvertiser {
  // opts: { log, bonjour, interfaces, selfCheckMs, onDiscovery }
  //   bonjour     injectable factory returning a bonjour-service
  //               instance; tests pass a fake, the app passes nothing
  //               and gets the real package (required lazily, so
  //               merely loading this module never fails on a machine
  //               without it).
  //   interfaces  injectable networkInterfaces() table (tests).
  //   onDiscovery called whenever the discovery status changes, so
  //               the window can repaint without polling.
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this._factory = opts.bonjour || null;
    this._interfaces = opts.interfaces || null;
    this._selfCheckMs = opts.selfCheckMs != null ? opts.selfCheckMs : SELF_CHECK_MS;
    this._onDiscovery = opts.onDiscovery || null;
    this._instance = null;
    this._service = null;
    this._browser = null;
    this._checkInstance = null;
    this._checkTimer = null;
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
    try {
      this.stop();
      this._instance = this._newInstance();
      const def = serviceDefinition({ port, version });
      this._service = this._instance.publish(def);
      this._pinServiceAddresses();
      this.advertisedPort = port;
      const via = this.interfaceAddress ? ` via ${this.interfaceAddress}` : '';
      this.log(`[discovery] advertising _${SERVICE_TYPE}._tcp "${SERVICE_NAME}" on port ${port}${via}`);
      this._runSelfCheck(port);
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
  _runSelfCheck(port) {
    this._setDiscovery('checking', '');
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
// can say why in plain words.
function browseHosts({ ms = 4000, ownPort, ownAddresses, bonjour } = {}) {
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

module.exports = {
  hostsFromServices,
  browseHosts,
  SERVICE_TYPE,
  SERVICE_NAME,
  SELF_CHECK_MS,
  serviceDefinition,
  pickLanInterface,
  pinAddressRecords,
  isOwnAnnouncement,
  MdnsAdvertiser,
};
