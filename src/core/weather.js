'use strict';
// ---------------------------------------------------------------------------
// Weather + Air Quality — a port of the pluginhost's weather plugin
// (reference/pluginhost/plugins/weather/plugin.py), which itself mirrors
// the production host's home tab: same card text, same "|" separators,
// same degradation (a failed fetch yields the single "unavailable" card;
// missing hourly/AQI data just omits those cards).
//
// Data: Open-Meteo forecast + air-quality APIs, no key. The AQI card's
// "dominant pollutant" is computed here from the current concentrations
// via the EPA breakpoint tables (each pollutant's sub-index, highest
// wins) — the API returns no dominant-pollutant field. Caveat (kept from
// production): the current values are hourly means while the EPA bands
// are defined on 24 h (PM) / 8 h (ozone) averages, so the named pollutant
// is "the largest contributor right now", not an official attribution.
// ---------------------------------------------------------------------------

const { fit, pyRound } = require('./util');
const { wallParts, pad2 } = require('./tz');

const WMO = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle',
  61: 'Rain', 63: 'Rain', 65: 'Heavy rain', 71: 'Snow', 73: 'Snow',
  75: 'Snow', 80: 'Showers', 81: 'Showers', 82: 'Showers',
  95: 'Thunderstorm',
};

// EPA sub-index breakpoints: (conc_hi, aqi_hi) bands per pollutant,
// concentrations in ug/m3 (PM) or ppb (gases; converted in aqiCard()).
const AQI_BANDS = {
  'PM2.5': [[12.0, 50], [35.4, 100], [55.4, 150], [150.4, 200], [250.4, 300], [500.4, 500]],
  PM10: [[54, 50], [154, 100], [254, 150], [354, 200], [424, 300], [604, 500]],
  Ozone: [[54, 50], [70, 100], [85, 150], [105, 200], [200, 300], [404, 500]],
  NO2: [[53, 50], [100, 100], [360, 150], [649, 200], [1249, 300], [2049, 500]],
};

function urls(config, tz) {
  const lat = config.latitude;
  const lon = config.longitude;
  const tzq = encodeURIComponent(String(tz));
  const wx = `https://api.open-meteo.com/v1/forecast?latitude=${lat}`
    + `&longitude=${lon}&current=temperature_2m,weather_code`
    + `&hourly=temperature_2m&forecast_days=2`
    + `&timezone=${tzq}&temperature_unit=fahrenheit`;
  const aq = `https://air-quality-api.open-meteo.com/v1/air-quality`
    + `?latitude=${lat}&longitude=${lon}`
    + `&current=us_aqi,pm2_5,pm10,nitrogen_dioxide,ozone`
    + `&timezone=${tzq}`;
  return [wx, aq];
}

// Next ~6 hours as compact tokens ("7p 61°"), 3 on the value line and 3
// on the sub.
function hourlyCard(w, nowMs, tz) {
  let times; let temps;
  try {
    times = w.hourly.time;
    temps = w.hourly.temperature_2m;
  } catch {
    return null;
  }
  if (!Array.isArray(times) || !Array.isArray(temps)) return null;
  const p = wallParts(nowMs, tz);
  const cur = `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:00`;
  const idx = times.findIndex((t) => t >= cur);
  if (idx < 0) return null;
  const toks = [];
  const n = Math.min(6, times.length - idx, temps.length - idx);
  for (let i = 0; i < n; i++) {
    const h = Number(String(times[idx + i]).slice(11, 13));
    toks.push(`${((h + 11) % 12) + 1}${h < 12 ? 'a' : 'p'} ${pyRound(temps[idx + i])}°`);
  }
  if (toks.length < 3) return null;
  return { label: 'HOURLY', value: toks.slice(0, 3).join(' | '), sub: toks.slice(3).join(' | ') };
}

// EPA linear-interpolated sub-index for one pollutant.
function subIndex(name, conc) {
  if (conc === null || conc === undefined || conc < 0) return -1;
  let loC = 0.0; let loA = 0;
  for (const [hiC, hiA] of AQI_BANDS[name]) {
    if (conc <= hiC) return loA + (hiA - loA) * (conc - loC) / (hiC - loC);
    loC = hiC; loA = hiA;
  }
  return 500.0;
}

async function aqiCard(fetchJson, aqUrl) {
  const a = await fetchJson(aqUrl, 600);
  if (!a || typeof a.current !== 'object' || a.current === null) return null;
  const cur = a.current;
  const aqi = cur.us_aqi;
  if (typeof aqi !== 'number') return null;
  // ug/m3 -> ppb for the gases (24.45 L/mol at 25 C).
  const subs = {
    'PM2.5': subIndex('PM2.5', cur.pm2_5),
    PM10: subIndex('PM10', cur.pm10),
    Ozone: subIndex('Ozone', cur.ozone != null ? (cur.ozone || 0) * 24.45 / 48.0 : null),
    NO2: subIndex('NO2', cur.nitrogen_dioxide != null
      ? (cur.nitrogen_dioxide || 0) * 24.45 / 46.0 : null),
  };
  let dom = 'PM2.5';
  for (const k of Object.keys(subs)) if (subs[k] > subs[dom]) dom = k;
  const band = aqi <= 50 ? 'Good' : aqi <= 100 ? 'Moderate'
    : aqi <= 150 ? 'Unhealthy (sens.)' : aqi <= 200 ? 'Unhealthy'
      : aqi <= 300 ? 'Very unhealthy' : 'Hazardous';
  const sub = subs[dom] >= 0 ? `${band} | mainly ${dom}` : band;
  return { label: 'AIR QUALITY', value: `${pyRound(aqi)} US AQI`, sub: fit(sub, 40) };
}

// deps: { config: {latitude, longitude, location}, tz, nowMs, fetchJson }
function createWeather(deps) {
  const { config, tz, nowMs, fetchJson } = deps;

  async function state() {
    if (config.latitude === null || config.latitude === undefined
        || config.longitude === null || config.longitude === undefined) {
      // No baked-in hometown: a fresh install has no location until its
      // owner sets one in setup.
      return {
        id: 'weather', title: 'Weather', type: 'cards',
        cards: [{ label: 'WEATHER', value: '—', sub: 'set your location in setup' }],
      };
    }
    const [wxUrl, aqUrl] = urls(config, tz);
    const location = config.location === undefined ? 'Weather' : String(config.location);
    const cards = [];
    const w = await fetchJson(wxUrl, 600);
    if (w && typeof w === 'object' && 'current' in w && w.current) {
      const c = w.current;
      cards.push({
        label: location.toUpperCase(),
        value: `${pyRound(c.temperature_2m)}°F`,
        sub: WMO[c.weather_code] || '',
      });
      const hourly = hourlyCard(w, nowMs(), tz);
      if (hourly) cards.push(hourly);
    } else {
      cards.push({ label: 'WEATHER', value: '—', sub: 'unavailable' });
    }
    // The production home tab appends the AQI card even when the weather
    // fetch failed — same here.
    const aqi = await aqiCard(fetchJson, aqUrl);
    if (aqi) cards.push(aqi);
    return { id: 'weather', title: 'Weather', type: 'cards', cards };
  }

  return { state };
}

module.exports = { createWeather };
