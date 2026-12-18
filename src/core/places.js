'use strict';
// ---------------------------------------------------------------------------
// Place lookup for the guided weather location (v1.3.1).
//
// The weather card needs coordinates; people know their town's name.
// The guided flow asks for a name, this module looks it up, and the
// window shows a pick list. The coordinates are kept HERE, from the
// lookup's own answer, and the window only ever sends back which entry
// was picked (its id). Nobody types or edits numbers.
//
// Source: Open-Meteo's geocoding API, the same keyless service family
// the weather card already uses (api.open-meteo.com), so there is no
// key, no account and no new provider. Usage policy: free for
// non-commercial use, fair use. This app makes one request per search
// the person starts (a button press, never as-you-type) and identifies
// itself with a User-Agent.
//
//   GET https://geocoding-api.open-meteo.com/v1/search
//       ?name=<text>&count=10&language=en&format=json
//   -> { results: [{ id, name, admin1, admin2, country, country_code,
//                    latitude, longitude, timezone, population }] }
//   (no "results" key at all when nothing matched)
// ---------------------------------------------------------------------------

const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const MAX_RESULTS = 10;

// fetchJson(url, headers) -> { status, json } ; throws on network failure.
async function defaultFetchJson(url, headers) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

// Pure: one geocoder result -> a pick-list entry, or null when it lacks
// what the weather card needs. `region` tells near-identical names apart
// ("Illinois, United States" vs "Missouri, United States").
function toPlace(r) {
  if (!r || typeof r !== 'object') return null;
  const lat = Number(r.latitude);
  const lon = Number(r.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const name = String(r.name || '').trim();
  if (!name) return null;
  const parts = [];
  for (const p of [r.admin1, r.country]) {
    const s = String(p || '').trim();
    if (s && s !== name && !parts.includes(s)) parts.push(s);
  }
  return {
    id: String(r.id != null ? r.id : `${lat},${lon}`),
    name,
    region: parts.join(', '),
    // A second-level area, only to tell two same-named places in one
    // region apart (shown when present).
    area: String(r.admin2 || '').trim(),
    latitude: Math.round(lat * 1e5) / 1e5,
    longitude: Math.round(lon * 1e5) / 1e5,
  };
}

// Search by name. Resolves { ok, places, text }:
//   ok with places (maybe empty: "nothing matched" is an answer, not an
//   error), or ok:false with plain words when the lookup itself failed.
async function searchPlaces(name, { fetchJson = defaultFetchJson, appVersion = '' } = {}) {
  const q = String(name || '').trim();
  if (q.length < 2) return { ok: false, places: [], text: 'Type at least two letters of the place name' };
  if (q.length > 100) return { ok: false, places: [], text: 'That name is too long. Try just the town or city' };
  const url = `${GEOCODE_URL}?name=${encodeURIComponent(q)}&count=${MAX_RESULTS}&language=en&format=json`;
  let r;
  try {
    r = await fetchJson(url, { 'User-Agent': `DeskHub-Companion/${appVersion || 'dev'}` });
  } catch {
    return { ok: false, places: [], text: 'Could not reach the place lookup. Check this computer\'s internet connection and try again' };
  }
  if (!r || r.status !== 200 || !r.json || typeof r.json !== 'object') {
    return { ok: false, places: [], text: `The place lookup answered ${r ? r.status : 'nothing'}. Try again in a moment` };
  }
  const places = (Array.isArray(r.json.results) ? r.json.results : []).map(toPlace).filter(Boolean);
  return { ok: true, places, text: '' };
}

module.exports = { searchPlaces, toPlace, GEOCODE_URL };
