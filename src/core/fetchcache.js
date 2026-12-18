'use strict';
// ---------------------------------------------------------------------------
// Stale-while-revalidate JSON fetching — a port of the pluginhost's
// fetch_json, which the weather plugin uses for the Open-Meteo APIs:
//
//   fresh cache hit  -> return it
//   stale cache hit  -> return it AND refresh in the background
//   cold miss        -> one real fetch (2.5 s timeout); whatever came
//                       back, including a failure (null), is cached, so a
//                       dead API is not hammered on every board poll
//
// The fetch itself is injectable so tests can serve fixtures instead of
// the network.
// ---------------------------------------------------------------------------

async function defaultFetchJson(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

class FetchCache {
  constructor(fetchJsonImpl = defaultFetchJson, nowSec = () => Date.now() / 1000) {
    this.impl = fetchJsonImpl;
    this.nowSec = nowSec;
    this.cache = new Map(); // url -> { at, data }
  }

  async _refresh(url) {
    try {
      const data = await this.impl(url, 10000);
      if (data !== null && data !== undefined) {
        this.cache.set(url, { at: this.nowSec(), data });
      }
    } catch { /* a failed background refresh keeps the stale copy */ }
  }

  // Returns the parsed JSON, or null when unavailable.
  async fetchJson(url, ttlSec) {
    const hit = this.cache.get(url);
    const now = this.nowSec();
    if (hit && now - hit.at < ttlSec) return hit.data;
    if (hit) {
      this._refresh(url); // stale: serve now, refresh behind
      return hit.data;
    }
    const data = await this.impl(url, 2500);
    this.cache.set(url, { at: this.nowSec(), data: data ?? null });
    return data ?? null;
  }
}

module.exports = { FetchCache, defaultFetchJson };
