'use strict';
// ---------------------------------------------------------------------------
// Time zones in people's words (v1.4.0, design pass A3 + stage §5).
//
// The app ships NO baked hometown. A fresh install uses this computer's
// own time zone (the system setting), which is right for nearly every
// recipient. Settings offers a dropdown of friendly names ("Los Angeles
// (Pacific)") for the rare desk whose board should show another zone.
// The zone ids ("US/Pacific") are values the window sends
// back; they are never drawn on screen.
//
// Stored value: host.timezone = '' means "this computer's zone" (the
// default); anything else is a zone id the person picked.
// ---------------------------------------------------------------------------

// The zone this computer is set to, or UTC if the runtime cannot say.
function systemZone() {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (z) return z;
  } catch { /* fall through */ }
  return 'UTC';
}

// The zone the host features actually use.
function effectiveZone(host) {
  const z = host && typeof host.timezone === 'string' ? host.timezone.trim() : '';
  return z || systemZone();
}

// A short list people recognise: the big US zones first (the product's
// home market), then one well-known city per common offset. Labels are
// the city and, where people say it, the zone's everyday name.
const ZONES = [
  ['Pacific/Honolulu', 'Honolulu (Hawaii)'],
  ['America/Anchorage', 'Anchorage (Alaska)'],
  ['US/Pacific', 'Los Angeles (Pacific)'],
  ['America/Phoenix', 'Phoenix (Arizona)'],
  ['America/Denver', 'Denver (Mountain)'],
  ['America/Chicago', 'Chicago (Central)'],
  ['America/New_York', 'New York (Eastern)'],
  ['America/Halifax', 'Halifax (Atlantic)'],
  ['America/Sao_Paulo', 'São Paulo'],
  ['Europe/London', 'London'],
  ['Europe/Dublin', 'Dublin'],
  ['Europe/Lisbon', 'Lisbon'],
  ['Europe/Paris', 'Paris'],
  ['Europe/Berlin', 'Berlin'],
  ['Europe/Madrid', 'Madrid'],
  ['Europe/Rome', 'Rome'],
  ['Europe/Amsterdam', 'Amsterdam'],
  ['Europe/Stockholm', 'Stockholm'],
  ['Europe/Athens', 'Athens'],
  ['Europe/Istanbul', 'Istanbul'],
  ['Africa/Johannesburg', 'Johannesburg'],
  ['Asia/Dubai', 'Dubai'],
  ['Asia/Kolkata', 'India'],
  ['Asia/Bangkok', 'Bangkok'],
  ['Asia/Singapore', 'Singapore'],
  ['Asia/Shanghai', 'China'],
  ['Asia/Tokyo', 'Tokyo'],
  ['Asia/Seoul', 'Seoul'],
  ['Australia/Perth', 'Perth'],
  ['Australia/Sydney', 'Sydney'],
  ['Pacific/Auckland', 'Auckland'],
];
const LABELS = new Map(ZONES);

// A friendly name for any zone id: the curated label, else the city
// part with underscores as spaces ("America/Argentina/Buenos_Aires" ->
// "Buenos Aires"). Never the raw id.
function labelFor(zone) {
  if (LABELS.has(zone)) return LABELS.get(zone);
  if (zone === 'UTC' || zone === 'Etc/UTC') return 'Universal time (UTC)';
  const city = String(zone || '').split('/').pop().replace(/_/g, ' ').trim();
  return city || 'This computer\'s time zone';
}

// What the window needs for the dropdown: the options (value = zone id,
// label = friendly name), with "Automatic (this computer's)" first, and
// the current choice. If the computer's zone or a saved pick is not in
// the short list, it is added so the dropdown can show it selected.
function zoneChoices(host) {
  const sys = systemZone();
  const saved = host && typeof host.timezone === 'string' ? host.timezone.trim() : '';
  const options = [{ value: '', label: `Automatic: ${labelFor(sys)}` }];
  const ids = ZONES.map(([id]) => id);
  if (saved && !ids.includes(saved)) ids.push(saved);
  for (const id of ids) options.push({ value: id, label: labelFor(id) });
  return { options, current: saved };
}

module.exports = { systemZone, effectiveZone, labelFor, zoneChoices, ZONES };
