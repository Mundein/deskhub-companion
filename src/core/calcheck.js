'use strict';
// ---------------------------------------------------------------------------
// Test a calendar address before it is saved (v1.3.1 guided calendar).
//
// The person pastes the address their calendar app gives for sharing
// (Google: "Secret address in iCal format"; Apple iCloud: a public
// calendar link; Outlook: "ICS" link). This fetches it, reads it with
// the same parser the board's calendar tab uses, and answers in plain
// words:
//   pass  { ok: true, url, name, total, upcoming, next }
//         name: the calendar's own name (X-WR-CALNAME) or the site's name
//         total: events in the file; upcoming: in the next `days` days
//         next: { title, startMs } of the next event, or null
//   fail  { ok: false, kind, text } where kind is one of
//         'not-an-address' | 'unreachable' | 'private' | 'not-found' |
//         'server' | 'not-a-calendar' | 'empty'
// Nothing here saves anything: core/guided.js saves only after a pass.
//
// Privacy: a private calendar address is effectively a password. It is
// never logged, and results name only the site (host), never the full
// address.
// ---------------------------------------------------------------------------

const { parseIcs } = require('./calendar');

const MAX_BYTES = 10 * 1024 * 1024;

// fetchRaw(url) -> { status, text, contentType } ; throws Error with a
// .code ('ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', ...) on network failure.
async function defaultFetchRaw(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    let res;
    try {
      res = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'DeskHub-Companion' } });
    } catch (err) {
      const e = new Error('fetch failed');
      e.code = ctl.signal.aborted ? 'ETIMEDOUT' : ((err.cause && err.cause.code) || 'EFETCH');
      throw e;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) {
      const e = new Error('too large'); e.code = 'ETOOBIG'; throw e;
    }
    return { status: res.status, text: buf.toString('utf8'), contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

// Pure: clean what was pasted into a fetchable URL, or null. webcal://
// (what Apple and Outlook hand out) is the same address over https.
function normaliseAddress(input) {
  let s = String(input || '').trim().replace(/^<|>$/g, '');
  if (!s || /\s/.test(s)) return null;
  s = s.replace(/^webcals?:\/\//i, 'https://');
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!u.hostname) return null;
  return u.toString();
}

function unfoldText(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
}

async function testCalendarAddress(input, { fetchRaw = defaultFetchRaw, nowMs = Date.now(), zone = 'UTC', days = 14 } = {}) {
  const url = normaliseAddress(input);
  if (!url) {
    return {
      ok: false, kind: 'not-an-address',
      text: 'That is not a web address. Copy the calendar\'s sharing address (it starts with https:// or webcal://) and paste it here',
    };
  }
  const site = new URL(url).hostname;
  let r;
  try {
    r = await fetchRaw(url);
  } catch (err) {
    const code = err && err.code;
    const text = code === 'ENOTFOUND' || code === 'EAI_AGAIN'
      ? `No website called ${site} was found. Check the address, and this computer's internet connection`
      : code === 'ETIMEDOUT' ? `${site} did not answer within 10 seconds. Try again in a moment`
        : code === 'ETOOBIG' ? `The file at ${site} is too large to be a calendar`
          : `Could not reach ${site}. Check this computer's internet connection and try again`;
    return { ok: false, kind: 'unreachable', text };
  }
  if (r.status === 401 || r.status === 403) {
    return {
      ok: false, kind: 'private',
      text: `${site} says this calendar is private. Use the secret or public address from the calendar's sharing settings (the iCal format one)`,
    };
  }
  if (r.status === 404 || r.status === 410) {
    return {
      ok: false, kind: 'not-found',
      text: `${site} has no calendar at that address. It may be incomplete, or the calendar's sharing was turned off`,
    };
  }
  if (r.status !== 200) {
    return { ok: false, kind: 'server', text: `${site} answered with an error (${r.status}). Try again in a moment` };
  }
  const text = unfoldText(r.text || '');
  if (!/^BEGIN:VCALENDAR/im.test(text)) {
    const looksHtml = /^\s*<(!doctype|html)/i.test(text) || /text\/html/i.test(r.contentType || '');
    return {
      ok: false, kind: 'not-a-calendar',
      text: looksHtml
        ? `That address opens a web page on ${site}, not a calendar file. Look for the address marked iCal or ICS in the calendar's settings`
        : `The file at ${site} is not a calendar file`,
    };
  }
  const total = (text.match(/^BEGIN:VEVENT\s*$/gim) || []).length;
  if (total === 0) {
    return {
      ok: false, kind: 'empty',
      text: 'This calendar has no events at all, so there is nothing to show yet. Check it is the right calendar, or add an event and try again',
    };
  }
  const nameMatch = text.match(/^X-WR-CALNAME[^:]*:(.*)$/im);
  const name = (nameMatch && nameMatch[1].replace(/\\([,;\\])/g, '$1').trim().slice(0, 80)) || site;
  const upcomingEvents = parseIcs(text, nowMs, nowMs + days * 86400000, zone)
    .filter((e) => e.endMs > nowMs)
    .sort((a, b) => a.startMs - b.startMs);
  const next = upcomingEvents[0] ? { title: upcomingEvents[0].title || 'An event', startMs: upcomingEvents[0].startMs } : null;
  return { ok: true, url, site, name, total, upcoming: upcomingEvents.length, next, days };
}

module.exports = { testCalendarAddress, normaliseAddress };
