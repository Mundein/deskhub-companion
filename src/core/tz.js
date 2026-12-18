'use strict';
// ---------------------------------------------------------------------------
// Timezone helpers on Intl — the JavaScript counterpart of the Python
// plugins' zoneinfo usage.
//
// The calendar plugin does its recurrence math on WALL-CLOCK times in the
// configured zone (Python: an aware datetime + timedelta keeps the local
// time of day and lets the zone re-derive the UTC offset). These helpers
// provide the two conversions that takes:
//
//   wallParts(epochMs, zone)   instant -> {year, month, day, hour, ...}
//   zonedTimeToUtc(wall, zone) wall-clock fields in a zone -> instant
//
// plus the small date/format pieces the plugins' strftime calls produce
// ("%a %b %-d" -> "THU DEC 17", "%-I:%M %p" -> "12:04 PM", ...). Names are
// hard-coded English, matching the C-locale strftime the Python uses.
// ---------------------------------------------------------------------------

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Indexed by Python weekday (Monday = 0 ... Sunday = 6).
const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const formatters = new Map();
function formatter(zone) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, f);
  }
  return f;
}

// The wall-clock fields of an instant, in `zone`.
function wallParts(epochMs, zone) {
  const out = {};
  for (const p of formatter(zone).formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year, month: out.month, day: out.day,
    hour: out.hour % 24, minute: out.minute, second: out.second,
  };
}

// The zone's UTC offset (ms) at an instant: format the instant in the
// zone, pretend those wall fields are UTC, and take the difference.
function offsetMs(epochMs, zone) {
  const p = wallParts(epochMs, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

// Wall-clock fields in `zone` -> the instant they name. Two passes: the
// first offset guess can be wrong by an hour when the wall time sits near
// a DST transition, so recompute from the first answer and keep it if the
// offset moved.
function zonedTimeToUtc(wall, zone) {
  const { year, month, day, hour = 0, minute = 0, second = 0 } = wall;
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = guess - offsetMs(guess, zone);
  const retry = guess - offsetMs(utc, zone);
  if (retry !== utc) utc = retry;
  return utc;
}

// Python's date.weekday(): Monday = 0 ... Sunday = 6. Computed on the
// bare calendar date (zone-free), which is what weekday means for a date.
function pyWeekday(year, month, day) {
  return (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
}

// Pure calendar-date arithmetic (no zone involved): add n days to a
// {year, month, day}. Date.UTC normalises the overflow for us.
function addDays(date, n) {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Add a duration to an instant the way Python adds a timedelta to a
// zoneinfo datetime: the WALL fields advance by the duration, then the
// zone re-derives the offset. (Across a spring-forward gap this lands an
// hour later in absolute terms than plain epoch addition — same as the
// reference implementation.)
function wallAddMs(epochMs, deltaMs, zone) {
  const p = wallParts(epochMs, zone);
  const naive = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) + deltaMs;
  const d = new Date(naive);
  return zonedTimeToUtc({
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
  }, zone);
}

// "%a %b %-d", uppercased: "THU DEC 17".
function dayLabelUpper(date) {
  const s = `${DAY_SHORT[pyWeekday(date.year, date.month, date.day)]} `
    + `${MONTH_SHORT[date.month - 1]} ${date.day}`;
  return s.toUpperCase();
}

// "%a, %b %-d": "Thu, Dec 17".
function dayValue(date) {
  return `${DAY_SHORT[pyWeekday(date.year, date.month, date.day)]}, `
    + `${MONTH_SHORT[date.month - 1]} ${date.day}`;
}

// "%-I:%M %p": "12:04 PM".
function time12(hour, minute) {
  const h = ((hour + 11) % 12) + 1;
  return `${h}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

module.exports = {
  wallParts, zonedTimeToUtc, pyWeekday, addDays, daysInMonth, wallAddMs,
  dayLabelUpper, dayValue, time12, pad2,
};
