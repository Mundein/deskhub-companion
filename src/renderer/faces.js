'use strict';
// ---------------------------------------------------------------------------
// Faces (v1.4.0, wish list 1A.4–1A.6): what the home screen shows.
//
// The wish list's reference devices (two Divoom desk screens and a "Personal Space
// Terminal") all share one shape: a screen whose FACE you pick from a
// gallery, and a plan for which face shows when. This file is the shared
// rulebook for that, loaded by the window as a classic script and by
// the tests with require():
//   - FACES: the faces there are, in gallery order;
//   - faceForTime(plan, minutes): which face a plan shows at a time;
//   - currentFace(faces settings, now): the face on screen right now;
//   - monthGrid(year, month, today): the Today face's calendar grid.
// It holds no state and touches no DOM.
// ---------------------------------------------------------------------------

var Faces = (() => {
  // id, name, and one line saying what it is, for the gallery tile.
  const FACES = [
    { id: 'companion', name: 'Companion', line: 'Your companion at its desk, doing what you are doing' },
    { id: 'today', name: 'Today', line: 'The time, this month, the weather and your photo, all at once' },
    { id: 'photo', name: 'Photo frame', line: 'Your photos, one at a time' },
    { id: 'clock', name: 'Clock', line: 'A big clock, with your companion beside it' },
  ];
  const IDS = FACES.map((f) => f.id);
  const byId = (id) => FACES.find((f) => f.id === id) || FACES[0];

  // "07:30" -> 450; anything else -> null.
  function minutesOf(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
  }

  // 450 -> "7:30 am", for plan rows.
  function timeLabel(minutes) {
    const h = Math.floor(minutes / 60) % 24;
    const m = minutes % 60;
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
  }

  // A plan is a list of { at: "HH:MM", face }: "from this time, show this
  // face". The face showing at `minutes` (0–1439) is the one whose start
  // time came most recently; before the first start of the day, the last
  // entry is still running from the evening before. Bad rows are
  // ignored. An empty plan shows nothing (null).
  function faceForTime(plan, minutes) {
    const rows = (Array.isArray(plan) ? plan : [])
      .map((r) => ({ at: minutesOf(r && r.at), face: r && r.face }))
      .filter((r) => r.at !== null && IDS.includes(r.face))
      .sort((a, b) => a.at - b.at);
    if (!rows.length) return null;
    let pick = rows[rows.length - 1];
    for (const r of rows) if (r.at <= minutes) pick = r;
    return pick.face;
  }

  // The face on screen: the plan's, when she turned the plan on and it
  // has rows; otherwise the one she picked.
  function currentFace(faces, minutes) {
    const f = faces || {};
    if (f.followPlan) {
      const planned = faceForTime(f.plan, minutes);
      if (planned) return planned;
    }
    return IDS.includes(f.current) ? f.current : 'companion';
  }

  // A month as weeks of day numbers (null = padding), Sunday first, with
  // today's day number. month is 1–12.
  function monthGrid(year, month, today) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < first; i++) cells.push(null);
    for (let d = 1; d <= days; d++) cells.push(d);
    while (cells.length % 7) cells.push(null);
    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
    return { weeks, today };
  }

  return { FACES, IDS, byId, minutesOf, timeLabel, faceForTime, currentFace, monthGrid };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Faces;
