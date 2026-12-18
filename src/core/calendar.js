'use strict';
// ---------------------------------------------------------------------------
// Calendar — a port of the pluginhost's calendar plugin
// (reference/pluginhost/plugins/calendar/plugin.py), which renders the
// production host's calendar_tab() layout: today + the next few days as
// day-grouped cards (a header card per day that has events, today always
// gets one, card budget with later days dropped first).
//
// Three event sources, in this order:
//   1. icsUrl — a published calendar feed (.ics). Fetched, cached,
//      refetched at most every icsRefreshMinutes; the last good copy is
//      served if a fetch fails.
//   2. icsFile (default "calendar.ics" in the data dir) — the same feed
//      as a local file. Re-read whenever the file changes.
//   3. calendarFile (default "calendar.json") — the producer-file
//      contract {updated, events: [{start, end, title, location}]}. A
//      file whose "updated" stamp is older than staleHours counts as
//      unavailable.
//
// The ICS parser is deliberately modest, like the reference: timed,
// all-day, UTC, TZID and floating start/end; DURATION when DTEND is
// absent; RRULE for DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT,
// UNTIL and weekly BYDAY; EXDATE exclusions; line unfolding and text
// unescaping. No recurrence overrides (RECURRENCE-ID) or monthly ordinal
// BYDAY — events using them render at their base time. Whatever the
// source, events land in the one render path, so the card shape never
// changes.
//
// Internally an event is {startMs, endMs, title, location} (epoch ms).
// The reference round-trips occurrences through ISO strings; instants
// survive that exactly, so carrying ms is equivalent.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { fit, pyInt } = require('./util');
const tz = require('./tz');

const WEEKDAYS = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };
const DUR_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

// An ISO timestamp from a calendar.json event or "updated" stamp.
// Naive stamps are read as local time (in the configured zone).
function parseIso(s, zone) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/
    .exec(s.trim());
  if (!m) return null;
  const wall = {
    year: +m[1], month: +m[2], day: +m[3],
    hour: m[4] === undefined ? 0 : +m[4],
    minute: m[5] === undefined ? 0 : +m[5],
    second: m[6] === undefined ? 0 : +m[6],
  };
  const fracMs = m[7] ? Math.round(Number(`0.${m[7]}`) * 1000) : 0;
  if (m[4] === undefined || !m[8]) {
    // Date-only, or a naive datetime: read in the configured zone.
    if (m[8] === 'Z') {
      return Date.UTC(wall.year, wall.month - 1, wall.day,
        wall.hour, wall.minute, wall.second) + fracMs;
    }
    return tz.zonedTimeToUtc(wall, zone) + fracMs;
  }
  if (m[8] === 'Z') {
    return Date.UTC(wall.year, wall.month - 1, wall.day,
      wall.hour, wall.minute, wall.second) + fracMs;
  }
  const sign = m[8][0] === '-' ? -1 : 1;
  const digits = m[8].slice(1).replace(':', '');
  const offMs = sign * (Number(digits.slice(0, 2)) * 3600
    + Number(digits.slice(2, 4)) * 60) * 1000;
  return Date.UTC(wall.year, wall.month - 1, wall.day,
    wall.hour, wall.minute, wall.second) + fracMs - offMs;
}

// ---------------------------------------------------------------------------
// ICS parsing + recurrence expansion
// ---------------------------------------------------------------------------

function unfold(text) {
  const lines = [];
  for (const raw of text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    if ((raw[0] === ' ' || raw[0] === '\t') && lines.length) {
      lines[lines.length - 1] += raw.slice(1);
    } else if (raw.trim()) {
      lines.push(raw);
    }
  }
  return lines;
}

function unescapeText(s) {
  return s.replace(/\\n/g, ' ').replace(/\\N/g, ' ')
    .replace(/\\,/g, ',').replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\').trim();
}

// One ICS date/datetime value -> {ms, isDate} (ms null when unparseable).
function icsDt(value, params, zone) {
  const v = String(value || '').trim();
  if (/^\d{8}$/.test(v)) {
    return {
      ms: tz.zonedTimeToUtc(
        { year: +v.slice(0, 4), month: +v.slice(4, 6), day: +v.slice(6, 8) }, zone),
      isDate: true,
    };
  }
  const m = /^(\d{8})T(\d{6})(Z)?$/.exec(v);
  if (!m) return { ms: null, isDate: false };
  const wall = {
    year: +m[1].slice(0, 4), month: +m[1].slice(4, 6), day: +m[1].slice(6, 8),
    hour: +m[2].slice(0, 2), minute: +m[2].slice(2, 4), second: +m[2].slice(4, 6),
  };
  if (m[3]) {
    return {
      ms: Date.UTC(wall.year, wall.month - 1, wall.day,
        wall.hour, wall.minute, wall.second),
      isDate: false,
    };
  }
  const tzid = params && params.TZID;
  if (tzid) {
    try {
      return { ms: tz.zonedTimeToUtc(wall, tzid), isDate: false };
    } catch { /* unknown zone name: fall through to the configured zone */ }
  }
  return { ms: tz.zonedTimeToUtc(wall, zone), isDate: false };
}

function durationMs(value) {
  const m = DUR_RE.exec(String(value || '').trim());
  if (!m) return null;
  const [w, d, h, mi, s] = m.slice(1).map((g) => (g ? Number(g) : 0));
  return (((w * 7 + d) * 24 + h) * 3600 + mi * 60 + s) * 1000;
}

function parseRrule(value) {
  const rule = {};
  for (const part of String(value || '').split(';')) {
    const i = part.indexOf('=');
    if (i >= 0) rule[part.slice(0, i).trim().toUpperCase()] = part.slice(i + 1).trim();
  }
  return rule;
}

// Yield occurrence start instants inside [winLo, winHi). Mirrors the
// reference loop exactly, including its counting: candidates count
// toward COUNT from the series start even when they fall before the
// window, and the candidate that trips the stop flag is still yielded
// if it is in the window.
function* occurrences(startMs, rule, exdates, winLo, winHi, zone) {
  const keep = (ms) => ms >= winLo && ms < winHi && !exdates.has(ms);
  const freq = (rule && rule.FREQ) || '';
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) {
    if (keep(startMs)) yield startMs;
    return;
  }
  let interval = pyInt(rule.INTERVAL, 1);
  if (interval === null || interval < 1) interval = 1;
  let countLimit = null;
  if (rule.COUNT) {
    const n = pyInt(rule.COUNT, null);
    if (n !== null) countLimit = n;
  }
  let until = null; // exclusive bound on occurrences
  if (rule.UNTIL) {
    const u = icsDt(rule.UNTIL, {}, zone);
    if (u.ms !== null) {
      // A date UNTIL covers that whole day; a datetime UNTIL is
      // inclusive — both become an exclusive bound here.
      until = u.isDate ? tz.wallAddMs(u.ms, 86400000, zone) : u.ms + 1000;
    }
  }
  let byday = null;
  if (rule.BYDAY) {
    const set = new Set();
    for (const c of rule.BYDAY.split(',')) {
      if (c.trim().slice(-2) in WEEKDAYS) set.add(WEEKDAYS[c.slice(-2)]);
    }
    byday = [...set].sort((a, b) => a - b);
  }

  // Recurrence steps advance the WALL time (the reference adds timedeltas
  // to zone-aware datetimes), so candidates are built from wall fields.
  const sw = tz.wallParts(startMs, zone);
  const startDate = { year: sw.year, month: sw.month, day: sw.day };
  const tod = { hour: sw.hour, minute: sw.minute, second: sw.second };
  const candMs = (date) => tz.zonedTimeToUtc({ ...date, ...tod }, zone);

  let made = 0;
  let step = 0;
  while (step < 5000) {
    let cands = [];
    if (freq === 'DAILY') {
      cands = [candMs(tz.addDays(startDate, step * interval))];
    } else if (freq === 'WEEKLY' && byday) {
      const week0 = tz.addDays(startDate,
        -tz.pyWeekday(startDate.year, startDate.month, startDate.day)
        + step * interval * 7);
      cands = byday.map((d) => candMs(tz.addDays(week0, d)));
    } else if (freq === 'WEEKLY') {
      cands = [candMs(tz.addDays(startDate, step * interval * 7))];
    } else if (freq === 'MONTHLY') {
      const total = (startDate.year * 12 + startDate.month - 1) + step * interval;
      const y = Math.floor(total / 12);
      const mo = (total % 12) + 1;
      // e.g. the 31st in a 30-day month: no candidate this step.
      if (startDate.day <= tz.daysInMonth(y, mo)) {
        cands = [candMs({ year: y, month: mo, day: startDate.day })];
      }
    } else if (freq === 'YEARLY') {
      const y = startDate.year + step * interval;
      // Feb 29 in a non-leap year: no candidate this step.
      if (startDate.day <= tz.daysInMonth(y, startDate.month)) {
        cands = [candMs({ year: y, month: startDate.month, day: startDate.day })];
      }
    }
    step += 1;
    let stop = false;
    for (const cand of cands) {
      if (cand < startMs) continue;
      if (until !== null && cand >= until) { stop = true; break; }
      if (countLimit !== null && made >= countLimit) { stop = true; break; }
      made += 1;
      if (cand >= winHi && freq !== 'WEEKLY') stop = true;
      if (keep(cand)) yield cand;
    }
    if (stop) break;
    if (cands.length && Math.min(...cands) >= winHi) break;
    if ((freq === 'DAILY' || freq === 'WEEKLY') && step * interval > 3700) break;
  }
}

function vevent(props, winLo, winHi, zone) {
  let start = null; let end = null; let allDay = false;
  let rule = null; let dur = null;
  const exdates = new Set();
  let title = ''; let location = '';
  for (const [name, params, value] of props) {
    if (name === 'DTSTART') {
      const r = icsDt(value, params, zone);
      start = r.ms; allDay = r.isDate;
    } else if (name === 'DTEND') {
      end = icsDt(value, params, zone).ms;
    } else if (name === 'DURATION') {
      dur = durationMs(value);
    } else if (name === 'RRULE') {
      rule = parseRrule(value);
    } else if (name === 'EXDATE') {
      for (const v of value.split(',')) {
        const r = icsDt(v, params, zone);
        if (r.ms !== null) exdates.add(r.ms);
      }
    } else if (name === 'SUMMARY') {
      title = unescapeText(value);
    } else if (name === 'LOCATION') {
      location = unescapeText(value);
    }
  }
  if (start === null) return [];
  if (end === null) {
    if (dur !== null) end = tz.wallAddMs(start, dur, zone);
    else if (allDay) end = tz.wallAddMs(start, 86400000, zone);
    else end = start;
  }
  const lengthMs = end - start;
  const out = [];
  for (const occ of occurrences(start, rule, exdates, winLo, winHi, zone)) {
    out.push({
      startMs: occ,
      endMs: tz.wallAddMs(occ, lengthMs, zone),
      title: title || 'Untitled',
      location,
    });
  }
  return out;
}

function parseIcs(text, winLo, winHi, zone) {
  const events = [];
  let block = null;
  for (const line of unfold(text)) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      block = [];
    } else if (upper === 'END:VEVENT') {
      if (block !== null) events.push(...vevent(block, winLo, winHi, zone));
      block = null;
    } else if (block !== null && line.includes(':')) {
      const i = line.indexOf(':');
      const left = line.slice(0, i);
      const value = line.slice(i + 1);
      const bits = left.split(';');
      const params = {};
      for (const p of bits.slice(1)) {
        const j = p.indexOf('=');
        if (j >= 0) params[p.slice(0, j).trim().toUpperCase()] = p.slice(j + 1).trim();
      }
      block.push([bits[0].trim().toUpperCase(), params, value]);
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Rendering — one path for every source (the production card shape).
// ---------------------------------------------------------------------------

function unavail() {
  return {
    id: 'calendar', title: 'Calendar', type: 'cards',
    cards: [{ label: 'CALENDAR', value: '—', sub: 'unavailable' }],
  };
}

function render(events, nowMs, zone, cfg) {
  const maxCards = cfg.maxCards;
  const daysN = cfg.days;
  const nowParts = tz.wallParts(nowMs, zone);
  const today = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
  const lastDay = tz.addDays(today, daysN - 1);
  const key = (d) => `${d.year}-${tz.pad2(d.month)}-${tz.pad2(d.day)}`;
  const lastKey = key(lastDay);
  const todayKey = key(today);

  const byDay = new Map();
  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.startMs === null || ev.startMs === undefined) continue;
    const endMs = (ev.endMs === null || ev.endMs === undefined) ? ev.startMs : ev.endMs;
    if (endMs <= nowMs) continue; // already over
    const sp = tz.wallParts(ev.startMs, zone);
    const d = { year: sp.year, month: sp.month, day: sp.day };
    const k = key(d);
    if (k < todayKey || k > lastKey) continue;
    if (!byDay.has(k)) byDay.set(k, { date: d, evs: [] });
    byDay.get(k).evs.push({ startMs: ev.startMs, endMs, ev });
  }
  for (const { evs } of byDay.values()) evs.sort((a, b) => a.startMs - b.startMs);

  const cards = [];
  for (let i = 0; i < daysN; i++) {
    const d = tz.addDays(today, i);
    const entry = byDay.get(key(d));
    const evs = entry ? entry.evs : [];
    if (i > 0 && !evs.length) continue; // later empty days get no header
    if (i > 0 && cards.length + 2 > maxCards) break; // no room for header + one event
    const label = i === 0 ? 'TODAY' : i === 1 ? 'TOMORROW' : tz.dayLabelUpper(d);
    cards.push({
      label,
      value: tz.dayValue(d),
      sub: `${evs.length} event${evs.length === 1 ? '' : 's'}`,
    });
    if (i === 0 && !evs.length) {
      cards.push({ label: 'TODAY', value: 'Nothing scheduled', sub: 'no events today' });
    }
    for (const { startMs, endMs, ev } of evs) {
      if (cards.length >= maxCards) break;
      const sp = tz.wallParts(startMs, zone);
      let when;
      if (sp.hour === 0 && sp.minute === 0 && sp.second === 0
          && endMs - startMs === 86400000) {
        when = 'ALL DAY';
      } else {
        const ep = tz.wallParts(endMs, zone);
        when = `${tz.time12(sp.hour, sp.minute)} - ${tz.time12(ep.hour, ep.minute)}`;
      }
      cards.push({
        label: when,
        value: fit(ev.title || 'Untitled', 26),
        sub: fit(ev.location || '', 40),
      });
    }
  }
  return { id: 'calendar', title: 'Calendar', type: 'cards', cards: cards.slice(0, maxCards) };
}

// ---------------------------------------------------------------------------
// The feature. deps: { config, tz, dataDir, nowMs, fetchText, log }
//   config: {icsUrl, icsFile, calendarFile, days, maxCards,
//            icsRefreshMinutes, staleHours}
//   fetchText(url) -> Promise<string|null> (null on any failure)
// ---------------------------------------------------------------------------

async function defaultFetchText(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'deskhub-pluginhost/0.2' },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function createCalendar(deps) {
  const { config: cfgIn, tz: zone, dataDir, nowMs } = deps;
  const fetchText = deps.fetchText || defaultFetchText;
  const log = deps.log || (() => {});
  const cfg = {
    icsUrl: String(cfgIn.icsUrl || '').trim(),
    icsFile: cfgIn.icsFile || 'calendar.ics',
    calendarFile: cfgIn.calendarFile || 'calendar.json',
    days: cfgIn.days ?? 5,
    maxCards: cfgIn.maxCards ?? 6,
    icsRefreshMinutes: cfgIn.icsRefreshMinutes ?? 15,
    staleHours: cfgIn.staleHours ?? 24,
  };
  const urlCache = new Map(); // url -> {atSec, text}
  const fileCache = new Map(); // path -> {mtimeMs, size, events}

  async function icsEventsUrl(url, winLo, winHi) {
    const refresh = Number(cfg.icsRefreshMinutes) * 60;
    const hit = urlCache.get(url);
    if (hit && nowMs() / 1000 - hit.atSec < refresh) {
      return parseIcs(hit.text, winLo, winHi, zone);
    }
    let text;
    try {
      text = await fetchText(url);
    } catch {
      text = null;
    }
    if (text === null || text === undefined) {
      log('ics fetch failed');
      if (!hit) return null;
      text = hit.text; // last good copy keeps serving
    } else {
      urlCache.set(url, { atSec: nowMs() / 1000, text });
    }
    return parseIcs(text, winLo, winHi, zone);
  }

  function icsEventsFile(filePath, winLo, winHi) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      return null;
    }
    const hit = fileCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.events;
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    const events = parseIcs(text, winLo, winHi, zone);
    fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, events });
    return events;
  }

  async function state() {
    const now = nowMs();
    const daysN = cfg.days;
    const nowParts = tz.wallParts(now, zone);
    const today = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
    const winLo = tz.zonedTimeToUtc(tz.addDays(today, -1), zone);
    const winHi = tz.zonedTimeToUtc(tz.addDays(today, daysN + 1), zone);

    if (cfg.icsUrl) {
      const events = await icsEventsUrl(cfg.icsUrl, winLo, winHi);
      return events !== null ? render(events, now, zone, cfg) : unavail();
    }

    const icsPath = path.resolve(dataDir, cfg.icsFile);
    if (fs.existsSync(icsPath) && fs.statSync(icsPath).isFile()) {
      const events = icsEventsFile(icsPath, winLo, winHi);
      return events !== null ? render(events, now, zone, cfg) : unavail();
    }

    // Legacy producer-file contract, unchanged.
    const calPath = path.resolve(dataDir, cfg.calendarFile);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(calPath, 'utf8'));
    } catch {
      return unavail();
    }
    const updated = parseIso(data && data.updated, zone);
    if (updated === null || (now - updated) / 1000 > Number(cfg.staleHours) * 3600) {
      return unavail();
    }
    const events = (Array.isArray(data.events) ? data.events : []).map((ev) => {
      if (!ev || typeof ev !== 'object') return ev;
      return {
        startMs: parseIso(ev.start, zone),
        endMs: parseIso(ev.end, zone),
        title: ev.title,
        location: ev.location,
      };
    });
    return render(events, now, zone, cfg);
  }

  return { state };
}

module.exports = { createCalendar, parseIso, parseIcs, render, unavail };
