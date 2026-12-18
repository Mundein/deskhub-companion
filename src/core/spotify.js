'use strict';
// ---------------------------------------------------------------------------
// Spotify — a port of the pluginhost's spotify plugin
// (reference/pluginhost/plugins/spotify/plugin.py): the owner's OWN
// Spotify account.
//
// Board-facing shape is exactly the production host's music tab
// (configured / playing / track / artist / album / progress_ms /
// duration_ms / age_ms / device / art / art_key / liked), and under the
// hood it keeps the production relay's file contract, rooted in the
// app's data dir under music/:
//
//   music_now.json       {playing, track, artist, album, progress_ms,
//                         duration_ms, device, uri, art_url, liked,
//                         updated, error?}
//   music_cmd.json       {seq, action, ts} — written by action()
//   music_cmd_ack.json   {seq, ok, error?, ts}
//
// The plugin's built-in relay runs lazily from state()/action() calls
// (throttled to one pass every few seconds), executes any pending
// command, and refreshes music_now.json straight from the Spotify Web
// API with the OWNER's tokens.
//
// Sign-in is the owner's own: their Spotify developer app (client_id /
// client_secret in this app's settings), an OAuth authorization-code
// flow served by this module's own HTTP routes —
//
//   GET /plugin/spotify/auth      -> redirect to Spotify consent
//   GET /plugin/spotify/callback  <- Spotify sends the browser here
//   GET /plugin/spotify/art.jpg   -> current album art
//
// — and tokens stored ONLY at music/spotify_tokens.json (mode 600,
// never in settings, never in any payload).
//
// One deliberate divergence from production's payload logic (kept from
// the plugin): when the now-playing doc goes stale, production reports
// configured False; here "configured" means "the owner has signed in"
// (tokens on disk), so a brief Spotify outage doesn't tell the board
// the setup vanished.
//
// devices() and library() answer the board's /music/devices and
// /music/library in the production relay's shapes (items are
// {uri, title, artist}; devices are {id, name, type, is_active}).
// ---------------------------------------------------------------------------

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = 'user-read-currently-playing user-read-playback-state '
  + 'user-modify-playback-state user-library-read user-library-modify';
const TRANSPORT = new Set(['play', 'pause', 'toggle', 'next', 'prev', 'like']);
const STALE_SEC = 45;
const LIB_PAGE = 50;
const LIB_CACHE_S = 180;
const DEV_CACHE_S = 60;
const B62 = new Set('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');

// Sign-in progress, per music folder (v1.3.0 guided flow). Kept at module
// level, not on the instance: the host rebuilds its feature objects
// whenever the host settings change, and a sign-in that is under way
// must survive that (the OAuth `state` nonce included). Nothing secret
// is kept here, only where the sign-in stands, so the window can show
// it:
//   { state: 'idle' | 'waiting' | 'ok' | 'error', error, at, oauth }
const SIGN_IN = new Map();

// The one HTTP seam — tests stand in for it. Signature:
//   http(method, url, {headers, form}) -> {status, json, raw}
// (json is the parsed body or null; raw is a Buffer.)
async function defaultHttp(method, url, opts = {}) {
  const init = { method, headers: { ...(opts.headers || {}) } };
  if (opts.form) init.body = new URLSearchParams(opts.form);
  const res = await fetch(url, init);
  const raw = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch { json = null; }
  return { status: res.status, json, raw };
}

// deps: { config: {clientId, clientSecret, redirectUri}, musicDir,
//         nowSec, http, log }
function createSpotify(deps) {
  const config = deps.config;
  const dir = deps.musicDir;
  const nowSec = deps.nowSec || (() => Date.now() / 1000);
  const http = deps.http || defaultHttp;
  const log = deps.log || (() => {});

  // Relay scratch state (the plugin's module globals, per-instance here).
  const svc = { last: 0.0, trackUri: null, liked: null };
  const signIn = () => {
    if (!SIGN_IN.has(dir)) SIGN_IN.set(dir, { state: 'idle', error: '', at: 0, oauth: null });
    return SIGN_IN.get(dir);
  };
  const setSignIn = (state, error = '') => {
    const cur = signIn();
    SIGN_IN.set(dir, { ...cur, state, error, at: Date.now() });
  };
  let accountCache = { key: null, name: null };
  let artCache = { key: null, bytes: null };
  let devCache = { ts: 0, devices: null };
  const libCache = new Map();

  // --- Files -------------------------------------------------------------
  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(path.join(ensureDir(), file), 'utf8'));
    } catch {
      return null;
    }
  }

  function writeJson(file, doc, mode) {
    const target = path.join(ensureDir(), file);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc), 'utf8');
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmp, mode);
      } catch { /* best effort, like the reference */ }
    }
    fs.renameSync(tmp, target);
  }

  const readTokens = () => readJson('spotify_tokens.json');
  const saveTokens = (doc) => writeJson('spotify_tokens.json', doc, 0o600);
  const connected = () => Boolean(readTokens());
  const redirectUri = () => String(config.redirectUri || '');

  // --- Spotify HTTP --------------------------------------------------------
  function basic() {
    const creds = `${config.clientId || ''}:${config.clientSecret || ''}`;
    return `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
  }

  async function refresh(tokens) {
    const r = await http('POST', TOKEN_URL, {
      headers: { Authorization: basic() },
      form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
    });
    const js = r.json;
    if (r.status !== 200 || !js || !('access_token' in js)) return null;
    const next = { ...tokens };
    next.access_token = js.access_token;
    if (js.refresh_token) next.refresh_token = js.refresh_token;
    next.expires_at = nowSec() + Math.trunc(Number(js.expires_in ?? 3600));
    next.obtained_at = nowSec();
    saveTokens(next);
    return next;
  }

  async function access(tokens, force = false) {
    if (!force && tokens.access_token
        && (tokens.expires_at || 0) - nowSec() > 30) {
      return { accessToken: tokens.access_token, tokens };
    }
    const next = await refresh(tokens);
    if (next === null) return { accessToken: null, tokens: null };
    return { accessToken: next.access_token, tokens: next };
  }

  // One API call with one 401-refresh-retry. Returns [status, json].
  async function api(tokens, method, apiPath, form) {
    let got = await access(tokens);
    if (got.accessToken === null) return [401, null];
    let r = await http(method, API + apiPath, {
      headers: { Authorization: `Bearer ${got.accessToken}` },
      form,
    });
    if (r.status === 401) {
      got = await access(got.tokens, true);
      if (got.accessToken === null) return [401, null];
      r = await http(method, API + apiPath, {
        headers: { Authorization: `Bearer ${got.accessToken}` },
        form,
      });
    }
    return [r.status, r.json];
  }

  function apiErr(status, doc, what) {
    if (status === 429) return 'spotify rate limited';
    if (status === 403) return `spotify ${what} forbidden (403) - scope missing?`;
    let msg = null;
    if (doc && typeof doc === 'object' && doc.error
        && typeof doc.error === 'object') {
      msg = doc.error.message;
    }
    return msg || `spotify ${what} -> ${status}`;
  }

  // --- The built-in relay --------------------------------------------------
  async function execCmd(tokens) {
    const cmd = readJson('music_cmd.json');
    if (!cmd || !('seq' in cmd)) return;
    const stateDoc = readJson('music_state.json') || {};
    if (cmd.seq <= (stateDoc.last_seq || 0)) return;
    const act = cmd.action;
    let ok = false;
    let err = null;
    if (!TRANSPORT.has(act)) {
      err = `unknown action: ${act}`;
    } else if (act === 'like') {
      const now = readJson('music_now.json') || {};
      const uri = now.uri || '';
      if (!uri) {
        err = 'nothing playing to like';
      } else {
        const [status] = await api(tokens, 'PUT',
          `/me/library?ids=${encodeURIComponent(uri.split(':').pop())}`);
        ok = [200, 202, 204].includes(status);
        err = ok ? null : `spotify answered ${status}`;
        if (ok) svc.liked = true;
      }
    } else {
      let verb = null;
      let apiPath = null;
      ({ verb, path: apiPath } = {
        play: { verb: 'PUT', path: '/me/player/play' },
        pause: { verb: 'PUT', path: '/me/player/pause' },
        next: { verb: 'POST', path: '/me/player/next' },
        prev: { verb: 'POST', path: '/me/player/previous' },
        toggle: { verb: null, path: null },
      }[act]);
      if (act === 'toggle') {
        const [status, js] = await api(tokens, 'GET', '/me/player');
        if (status === 200 && js !== null) {
          if (js.is_playing) { verb = 'PUT'; apiPath = '/me/player/pause'; } else { verb = 'PUT'; apiPath = '/me/player/play'; }
        } else {
          err = status === 204 ? 'no active spotify device' : `spotify answered ${status}`;
        }
      }
      if (verb) {
        const [status] = await api(tokens, verb, apiPath);
        ok = [200, 202, 204].includes(status);
        err = ok ? null : (status === 404 ? 'no active spotify device' : `spotify answered ${status}`);
      }
    }
    writeJson('music_cmd_ack.json', { seq: cmd.seq, ok, error: err, ts: nowSec() });
    stateDoc.last_seq = cmd.seq;
    writeJson('music_state.json', stateDoc);
  }

  async function pollPlayer(tokens) {
    const now = nowSec();
    const prev = readJson('music_now.json') || {};
    let status; let js;
    try {
      [status, js] = await api(tokens, 'GET', '/me/player');
    } catch {
      return; // network down: doc goes stale, the board degrades on its own
    }
    let doc;
    if (status === 200 && js && js.item) {
      const item = js.item;
      const uri = item.uri || '';
      if (uri !== svc.trackUri) {
        svc.trackUri = uri;
        svc.liked = null;
        if (uri) {
          const [s2, contains] = await api(tokens, 'GET',
            `/me/library/contains?ids=${encodeURIComponent(uri.split(':').pop())}`);
          if (s2 === 200 && Array.isArray(contains) && contains.length) {
            svc.liked = Boolean(contains[0]);
          }
        }
      }
      const images = (item.album || {}).images || [];
      doc = {
        playing: Boolean(js.is_playing),
        track: item.name || '',
        artist: (item.artists || []).map((a) => (a && a.name) || '').join(', '),
        album: (item.album || {}).name || '',
        progress_ms: js.progress_ms || 0,
        duration_ms: item.duration_ms || 0,
        device: (js.device || {}).name || '',
        uri,
        art_url: images.length ? (images[0].url || '') : '',
        liked: svc.liked,
        updated: now,
      };
    } else if (status === 204) {
      doc = {
        playing: false, track: '', artist: '', album: '', progress_ms: 0,
        duration_ms: 0, device: '', uri: '', art_url: '', liked: null,
        updated: now,
      };
    } else if (status === 429) {
      doc = { ...prev, error: 'spotify rate limited', updated: now };
    } else {
      doc = { ...prev, error: `spotify answered ${status}`, updated: now };
    }
    writeJson('music_now.json', doc);
  }

  async function service(force = false) {
    const now = nowSec();
    if (!force && now - svc.last < 3) return;
    svc.last = now;
    const tokens = readTokens();
    if (!tokens) {
      if (config.clientId) {
        writeJson('music_now.json', {
          error: 'spotify not authorized (no token file)', updated: now,
        });
      }
      return;
    }
    try {
      await execCmd(tokens);
    } catch (e) {
      log(`music command failed: ${e.message}`);
    }
    try {
      await pollPlayer(tokens);
    } catch (e) {
      log(`music poll failed: ${e.message}`);
    }
  }

  // --- The board contract --------------------------------------------------
  async function state() {
    await service();
    const now = nowSec();
    const isConfigured = Boolean(config.clientId && readTokens());
    const d = readJson('music_now.json');
    const err = d ? (d.error || '') : '';
    if (d && now - (d.updated || 0) < STALE_SEC
        && !String(err).startsWith('spotify not authorized')) {
      const g = (k, def) => (k in d ? d[k] : def);
      const payload = {
        id: 'music', title: 'Music', type: 'music',
        configured: true,
        playing: Boolean(d.playing),
        track: g('track', ''),
        artist: g('artist', ''),
        album: g('album', ''),
        progress_ms: g('progress_ms', 0),
        duration_ms: g('duration_ms', 0),
        age_ms: Math.trunc(Math.max(0, now - (d.updated || now)) * 1000),
        device: g('device', ''),
        art: Boolean(d.art_url),
        art_key: g('uri', ''),
        liked: g('liked', null),
      };
      if (err) payload.error = err;
      return payload;
    }
    return {
      id: 'music', title: 'Music', type: 'music',
      configured: isConfigured, playing: false, track: '', artist: '', album: '',
    };
  }

  async function action(name) {
    if (!TRANSPORT.has(name)) return { ok: false, error: `unknown action: ${name}` };
    if (!readTokens()) {
      return { ok: false, error: 'spotify not authorized (no token file)' };
    }
    const seq = Math.trunc(nowSec() * 1000);
    writeJson('music_cmd.json', { seq, action: name, ts: nowSec() });
    await service(true);
    const ack = readJson('music_cmd_ack.json') || {};
    if (ack.seq === seq) return { ok: Boolean(ack.ok), error: ack.error ?? null };
    return { ok: false, error: 'the spotify link did not answer' };
  }

  // --- Devices + library (the production relay's shapes) -------------------
  async function devices() {
    if (!readTokens()) {
      return { devices: [], selected: '', error: 'spotify not authorized (no token file)' };
    }
    if (devCache.devices !== null && nowSec() - devCache.ts < DEV_CACHE_S) {
      return { devices: devCache.devices, selected: '', error: null };
    }
    let status; let doc;
    try {
      [status, doc] = await api(readTokens(), 'GET', '/me/player/devices');
    } catch (e) {
      return { devices: [], selected: '', error: `could not reach spotify: ${e.message}` };
    }
    if (status !== 200 || !doc || typeof doc !== 'object') {
      return { devices: [], selected: '', error: apiErr(status, doc, 'devices') };
    }
    const out = [];
    for (const d of doc.devices || []) {
      if (d && typeof d === 'object' && d.id) {
        out.push({
          id: d.id, name: d.name || '', type: d.type || '',
          is_active: Boolean(d.is_active),
        });
      }
    }
    devCache = { ts: nowSec(), devices: out };
    return { devices: out, selected: '', error: null };
  }

  // API track page -> [{uri, title, artist}] (tracks only). Both /me/tracks
  // and recently-played wrap the track in an object; unwrap it.
  function libItems(doc) {
    const out = [];
    for (const it of (doc && doc.items) || []) {
      const tr = it && typeof it === 'object' && it.track
        && typeof it.track === 'object' ? it.track : it;
      if (!tr || typeof tr !== 'object') continue;
      if (tr.is_local) continue; // local files aren't playable via the API
      const uri = tr.uri || '';
      if (!uri.startsWith('spotify:track:')) continue;
      out.push({
        uri,
        title: tr.name || '',
        artist: (tr.artists || []).filter((a) => a && a.name)
          .map((a) => a.name).join(', '),
      });
    }
    return out;
  }

  function playlistItems(doc) {
    const out = [];
    for (const it of (doc && doc.items) || []) {
      if (!it || typeof it !== 'object') continue;
      const uri = it.uri || '';
      if (!uri.startsWith('spotify:playlist:')) continue;
      const owner = it.owner || {};
      let sub = owner.display_name || '';
      if (!sub) {
        const total = (it.tracks || {}).total;
        sub = Number.isInteger(total) ? `${total} tracks` : '';
      }
      out.push({ uri, title: it.name || '', artist: sub });
    }
    return out;
  }

  function artistItems(doc) {
    const out = [];
    for (const it of (doc && doc.items) || []) {
      if (!it || typeof it !== 'object') continue;
      const uri = it.uri || '';
      if (!uri.startsWith('spotify:artist:')) continue;
      const genres = (it.genres || []).filter((g) => g);
      out.push({ uri, title: it.name || '', artist: genres.slice(0, 2).join(', ') });
    }
    return out;
  }

  function queueItems(doc) {
    const out = [];
    const tracks = [(doc || {}).currently_playing, ...((doc || {}).queue || [])];
    for (const tr of tracks) {
      if (!tr || typeof tr !== 'object') continue;
      const uri = tr.uri || '';
      if (!uri.startsWith('spotify:track:')) continue;
      out.push({
        uri,
        title: tr.name || '',
        artist: (tr.artists || []).filter((a) => a && a.name)
          .map((a) => a.name).join(', '),
      });
    }
    return out;
  }

  async function library(source, offset, playlist) {
    const fail = (error, total = null) => ({ source, offset, items: [], total, error });
    if (!readTokens()) return fail('spotify not authorized (no token file)');
    const cacheKey = `${source}|${offset}|${playlist ?? ''}`;
    const hit = libCache.get(cacheKey);
    if (hit && nowSec() - hit.at < LIB_CACHE_S) {
      return { source, offset, items: hit.items, total: hit.total, error: null };
    }
    if ((source === 'recent' || source === 'queue') && offset > 0) {
      return { source, offset, items: [], total: 0, error: null }; // single-page sources
    }
    let apiPath; let shape;
    if (source === 'liked') {
      apiPath = `/me/tracks?limit=${LIB_PAGE}&offset=${offset}`;
      shape = libItems;
    } else if (source === 'recent') {
      apiPath = `/me/player/recently-played?limit=${LIB_PAGE}`;
      shape = libItems;
    } else if (source === 'playlists') {
      apiPath = `/me/playlists?limit=${LIB_PAGE}&offset=${offset}`;
      shape = playlistItems;
    } else if (source === 'playlist_tracks') {
      const pid = typeof playlist === 'string' ? playlist : '';
      if (pid.length !== 22 || ![...pid].every((c) => B62.has(c))) {
        return fail('bad playlist id');
      }
      apiPath = `/playlists/${pid}/tracks?limit=${LIB_PAGE}&offset=${offset}`;
      shape = libItems;
    } else if (source === 'top_tracks') {
      apiPath = `/me/top/tracks?time_range=medium_term&limit=${LIB_PAGE}&offset=${offset}`;
      shape = libItems;
    } else if (source === 'top_artists') {
      apiPath = `/me/top/artists?time_range=medium_term&limit=${LIB_PAGE}&offset=${offset}`;
      shape = artistItems;
    } else if (source === 'queue') {
      apiPath = '/me/player/queue';
      shape = queueItems;
    } else {
      return fail(`unknown library source: '${source}'`);
    }
    let status; let doc;
    try {
      [status, doc] = await api(readTokens(), 'GET', apiPath);
    } catch (e) {
      return fail(`could not reach spotify: ${e.message}`);
    }
    if (status !== 200 || !doc || typeof doc !== 'object') {
      return fail(apiErr(status, doc, 'library'));
    }
    const items = shape(doc);
    let total = doc.total !== undefined ? doc.total : null;
    if (source === 'recent' || source === 'queue') total = items.length;
    libCache.set(cacheKey, { at: nowSec(), items, total });
    return { source, offset, items, total, error: null };
  }

  // --- HTTP routes: OAuth connect/callback + album art ---------------------
  function page(title, body) {
    return `<!DOCTYPE html><html><head><meta charset='utf-8'>`
      + `<title>${title}</title></head><body><h1>${title}</h1>`
      + `<p>${body}</p></body></html>`;
  }

  // Returns {status, contentType} / {status, headers} plus body, or null
  // when this module does not handle the route (-> 404 at the server).
  async function httpRoute(method, subpath, query) {
    if (method !== 'GET') return null;
    if (subpath === 'auth') {
      if (!config.clientId) {
        return {
          status: 200, contentType: 'text/html',
          body: page('Spotify',
            'Add your Spotify Client ID and Client Secret in '
            + 'the setup page first, then come back here.'),
        };
      }
      const oauthState = crypto.randomBytes(8).toString('hex');
      SIGN_IN.set(dir, { state: 'waiting', error: '', at: Date.now(), oauth: oauthState });
      const params = new URLSearchParams({
        client_id: config.clientId,
        response_type: 'code',
        redirect_uri: redirectUri(),
        scope: SCOPES,
        state: oauthState,
      });
      return { status: 302, headers: { Location: `${AUTHORIZE_URL}?${params}` }, body: '' };
    }
    if (subpath === 'callback') {
      const oauthState = signIn().oauth;
      if (query.error) {
        setSignIn('error', query.error === 'access_denied'
          ? 'You chose not to allow access on the Spotify page'
          : `Spotify answered: ${query.error}`);
        return {
          status: 200, contentType: 'text/html',
          body: page('Spotify said no',
            `Spotify reported: ${query.error}. Go back to setup and try Connect again.`),
        };
      }
      if (!query.code) {
        return {
          status: 200, contentType: 'text/html',
          body: page('Nothing to connect',
            'This page is where Spotify sends you after you '
            + 'approve access. Start from Connect Spotify in setup.'),
        };
      }
      if (oauthState && query.state !== oauthState) {
        setSignIn('error', 'The answer from Spotify did not match this sign-in. Try signing in again');
        return {
          status: 200, contentType: 'text/html',
          body: page('That did not line up',
            'The sign-in answer does not match the request. '
            + 'Go back to setup and try Connect again.'),
        };
      }
      const r = await http('POST', TOKEN_URL, {
        headers: { Authorization: basic() },
        form: {
          grant_type: 'authorization_code',
          code: query.code,
          redirect_uri: redirectUri(),
        },
      });
      const js = r.json;
      if (r.status !== 200 || !js || !('access_token' in js)) {
        setSignIn('error', `Spotify would not finish the sign-in (it answered ${r.status}). `
          + 'Check the redirect address in your Spotify app, then sign in again');
        return {
          status: 200, contentType: 'text/html',
          body: page('Spotify would not finish',
            `The token exchange answered ${r.status}. Check the `
            + 'Client ID and Secret in setup and try again.'),
        };
      }
      saveTokens({
        access_token: js.access_token,
        refresh_token: js.refresh_token ?? null,
        scope: js.scope || SCOPES,
        expires_at: nowSec() + Math.trunc(Number(js.expires_in ?? 3600)),
        obtained_at: nowSec(),
      });
      svc.last = 0.0;
      setSignIn('ok');
      return {
        status: 200, contentType: 'text/html',
        body: page('Spotify connected',
          'You can close this tab and go back to DeskHub Companion. '
          + 'Your music shows on the desk display within a few seconds.'),
      };
    }
    if (subpath === 'art.jpg') {
      const d = readJson('music_now.json') || {};
      const url = d.art_url || '';
      const key = `${d.uri || ''}|${url}`;
      if (!url) return null;
      if (artCache.key === key && artCache.bytes) {
        return { status: 200, contentType: 'image/jpeg', body: artCache.bytes };
      }
      let r;
      try {
        r = await http('GET', url);
      } catch {
        return null;
      }
      const raw = r.raw;
      if (r.status !== 200 || !raw || !raw.length) return null;
      const isJpeg = raw[0] === 0xff && raw[1] === 0xd8;
      const isPng = raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47;
      if (!isJpeg && !isPng) return null;
      artCache = { key, bytes: raw };
      return { status: 200, contentType: 'image/jpeg', body: raw };
    }
    return null;
  }

  // The signed-in account's display name, for the "Connected as X"
  // screen. GET /me answers with display_name and id under any scope.
  // Cached per token set, so the window can ask every few seconds
  // without calling Spotify every time.
  async function account() {
    const tokens = readTokens();
    if (!tokens) return null;
    const key = String(tokens.obtained_at || '');
    if (accountCache.key === key && accountCache.name) return accountCache.name;
    let status; let js;
    try {
      [status, js] = await api(tokens, 'GET', '/me');
    } catch {
      return null;
    }
    if (status !== 200 || !js) return null;
    const name = js.display_name || js.id || null;
    accountCache = { key, name };
    return name;
  }

  // Sign out on this machine: forget the tokens and the last reading.
  // Returns true when the token file is verifiably gone. (Spotify still
  // lists the app under the owner's account until they remove it there;
  // the window says so.)
  function disconnect() {
    for (const f of ['spotify_tokens.json', 'music_now.json', 'music_cmd.json', 'music_cmd_ack.json']) {
      try { fs.unlinkSync(path.join(ensureDir(), f)); } catch { /* not there */ }
    }
    svc.last = 0.0; svc.trackUri = null; svc.liked = null;
    accountCache = { key: null, name: null };
    SIGN_IN.set(dir, { state: 'idle', error: '', at: Date.now(), oauth: null });
    return !connected();
  }

  // Everything the guided flow shows, in one read. Calls Spotify only
  // through state() (throttled relay) and account() (cached).
  async function flowStatus() {
    const isConnected = connected();
    const now = isConnected ? await state() : null;
    const si = signIn();
    return {
      appSaved: Boolean(config.clientId && config.clientSecret),
      connected: isConnected,
      account: isConnected ? await account() : null,
      nowPlaying: now && now.track
        ? { playing: Boolean(now.playing), track: now.track, artist: now.artist || '' }
        : null,
      signIn: { state: si.state, error: si.error, at: si.at },
      redirectUri: redirectUri(),
    };
  }

  function setupLinks() {
    const isConnected = connected();
    let status = isConnected ? 'Spotify is connected.' : 'Spotify is not connected yet.';
    if (!config.clientId) {
      status += ' First add your Client ID and Client Secret '
        + 'below and press Save.';
    }
    return [{
      label: 'Connect Spotify',
      url: '/plugin/spotify/auth',
      note: `${status} In your app at developer.spotify.com, add this exact `
        + `Redirect URI: ${redirectUri()}`,
    }];
  }

  return {
    state, action, devices, library, httpRoute, setupLinks, connected,
    account, disconnect, flowStatus,
  };
}

// Check a Client ID + Secret pair WITHOUT anyone signing in: ask
// Spotify for an app-only token (the client-credentials grant). Spotify
// answers 200 for a real pair and 400 invalid_client for a wrong one,
// so the walkthrough can say which it was before sending the owner to
// sign in. Resolves { ok, error } with plain-words errors.
async function verifyAppCredentials({ clientId, clientSecret, http = defaultHttp }) {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id || !secret) return { ok: false, error: 'Both values are needed: the Client ID and the Client secret' };
  if (!/^[0-9a-zA-Z]{20,64}$/.test(id)) {
    return { ok: false, error: 'That Client ID does not look right. It is a long run of letters and numbers, copied from your app\'s page' };
  }
  let r;
  try {
    r = await http('POST', TOKEN_URL, {
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`, 'utf8').toString('base64')}` },
      form: { grant_type: 'client_credentials' },
    });
  } catch {
    return { ok: false, error: 'Could not reach Spotify. Check this computer\'s internet connection and try again' };
  }
  if (r.status === 200 && r.json && r.json.access_token) return { ok: true, error: '' };
  const code = r.json && r.json.error;
  if (code === 'invalid_client') {
    return { ok: false, error: 'Spotify did not accept that Client ID and Client secret. Copy both again from your app\'s settings page' };
  }
  return { ok: false, error: `Spotify answered ${r.status}${code ? ` (${code})` : ''}. Try again in a moment` };
}

module.exports = { createSpotify, verifyAppCredentials };
