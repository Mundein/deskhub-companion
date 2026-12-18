'use strict';
// ---------------------------------------------------------------------------
// Studio scenes (v1.4.0, wish list 2.2 + 2.3): the room around the
// companion follows what this computer is doing.
//
// The app already knows the foreground application (core/foreground.js,
// proven live on Windows). This file turns that name into a category
// (coding, browsing, music, ...) and draws the companion's room for it:
//   - each companion has its OWN room (2.3): Flux works in a workshop
//     (pegboard, toolbox), Dip in a room with a fish tank and plants,
//     Moon in a little observatory (telescope, star chart);
//   - the props on the desk and the screen change with the category
//     (2.2): code brackets on the monitor, headphones and notes for
//     music, a controller for games, speech bubbles for chat, ...;
//   - each companion holds the category in its own way (one small
//     signature prop per companion and category, below), so the three
//     rooms do not just recolour one drawing;
//   - night (the sleep state) dims the room: moon in the window, lamp
//     off.
// Art style: white line work on the deep-navy stage, one accent colour
// per companion (Flux orange, Dip teal, Moon yellow), the thingy look.
// No gradients, no glows.
//
// sceneSvg() returns an SVG string built only from the fixed pieces in
// this file (no text from the computer goes into it), so the window can
// set it as markup safely. categoryFor() is the one place app names are
// read. Both are pure and tested.
// ---------------------------------------------------------------------------

var Scenes = (() => {
  // App name -> category. Matched case-insensitively against the
  // foreground app's name as the OS reports it ("Code", "chrome",
  // "Spotify", "explorer", ...). First match wins; order matters where
  // names overlap.
  const RULES = [
    ['music', /spotify|itunes|apple music|^music$|tidal|deezer|winamp|foobar|amazon music|soundcloud|musicbee/i],
    ['video', /netflix|youtube|disney|prime video|plex|vlc|mpv|media player|quicktime|hulu|twitch|tv$/i],
    ['games', /steam|epic games|minecraft|roblox|league of legends|valorant|battle\.net|gog|xbox|riot|fortnite|genshin|overwatch|game/i],
    ['chat', /discord|slack|teams|whatsapp|telegram|messages|messenger|signal|skype|zoom|facetime|mail|outlook|thunderbird/i],
    ['design', /photoshop|illustrator|figma|blender|gimp|krita|procreate|canva|lightroom|premiere|resolve|after effects|clip studio|affinity|sketch|inkscape|paint/i],
    ['code', /^code$|visual studio|cursor|intellij|pycharm|webstorm|android studio|xcode|sublime|notepad\+\+|vim|emacs|terminal|powershell|cmd|iterm|warp|wezterm|alacritty|github desktop|windowsterminal/i],
    ['write', /word|docs|notion|obsidian|notes|onenote|pages|notepad|textedit|scrivener|bear|evernote|excel|sheets|numbers|powerpoint|keynote/i],
    ['browse', /chrome|firefox|edge|safari|brave|opera|arc|vivaldi|browser/i],
    ['files', /explorer|finder|files|nautilus|dolphin|total commander/i],
  ];
  const CATEGORIES = ['code', 'browse', 'music', 'video', 'files', 'chat', 'write', 'design', 'games', 'desk', 'night'];

  // The category for a foreground app, the companion state and whether
  // it is night. Sleep -> night; the Music state with no music app in
  // front -> music; nothing in front -> desk (the plain room).
  function categoryFor(appName, state) {
    if (state === 'sleep') return 'night';
    const name = String(appName || '').trim();
    for (const [cat, re] of RULES) if (name && re.test(name)) return cat;
    if (state === 'music') return 'music';
    return 'desk';
  }

  // Plain words for the home's activity line ("On this computer: Code").
  const CATEGORY_WORDS = {
    code: 'Coding', browse: 'Browsing', music: 'Listening', video: 'Watching', files: 'Sorting files',
    chat: 'Chatting', write: 'Writing', design: 'Making something', games: 'Playing', desk: 'At the desk', night: 'Night hours',
  };

  const ACCENT = { flux: '#ff8a1f', dip: '#2ec4b6', moon: '#ffcf00' };
  const LINE = '#e9eaee';
  const DIM = '#5a6070';

  // --- drawing helpers (strings) ------------------------------------------
  const a = (s) => s; // marker for readability: an SVG fragment
  const stroke = (c = LINE, w = 2) => `fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"`;

  // The room every companion shares the shape of: back wall line, floor,
  // window (sky by day, moon by night), desk with a monitor, a lamp.
  function room(night, accent) {
    const sky = night
      ? a(`<circle cx="64" cy="48" r="9" ${stroke(LINE)}/><circle cx="68" cy="45" r="8" fill="#0b1226" stroke="none"/><path d="M44 36 l2 0 M90 40 l2 0 M80 30 l2 0" ${stroke(LINE, 2)}/>`)
      : a(`<path d="M42 60 q10 -12 22 -4 q8 -10 20 0" ${stroke(LINE, 1.5)}/>`);
    return a(`
      <path d="M0 190 H400" ${stroke(DIM, 1.5)}/>
      <rect x="30" y="22" width="76" height="62" rx="4" ${stroke(LINE)}/>
      <path d="M68 22 V84 M30 53 H106" ${stroke(LINE, 1.5)}/>
      ${sky}
      <path d="M232 176 H372 M244 176 V212 M360 176 V212" ${stroke(LINE)}/>
      <rect x="276" y="122" width="62" height="42" rx="4" ${stroke(LINE)}/>
      <path d="M307 164 V176 M292 176 H322" ${stroke(LINE)}/>
      <path d="M356 176 V138 l-12 -14" ${stroke(LINE)}/>
      <path d="M334 120 l20 -6 l4 12 z" ${night ? stroke(DIM) : `fill="${accent}" stroke="${accent}" stroke-width="2" stroke-linejoin="round"`}/>`);
  }

  // Each companion's own room furniture (2.3).
  function roomOf(companion, accent, night) {
    if (companion === 'dip') {
      // Dip: a fish tank on a low shelf, two plants.
      return a(`
        <rect x="126" y="40" width="56" height="38" rx="3" ${stroke(LINE)}/>
        <path d="M126 50 H182" ${stroke(LINE, 1.2)}/>
        <path d="M146 64 q6 -6 12 0 q-6 6 -12 0 z M158 64 l5 -4 v8 z" fill="${accent}" stroke="${accent}" stroke-width="1"/>
        <circle cx="170" cy="58" r="2" ${stroke(LINE, 1)}/><circle cx="174" cy="52" r="1.5" ${stroke(LINE, 1)}/>
        <path d="M120 78 H188" ${stroke(LINE)}/>
        <path d="M14 190 V168 h20 V190 M24 168 q-10 -18 0 -28 q10 10 0 28" ${stroke(LINE)}/>
        <path d="M206 190 V176 h14 V190 M213 176 q-8 -10 0 -18 q8 8 0 18" ${night ? stroke(DIM) : stroke(accent)}/>`);
    }
    if (companion === 'moon') {
      // Moon: a star chart on the wall and a telescope at the window.
      return a(`
        <rect x="128" y="30" width="58" height="46" rx="3" ${stroke(LINE)}/>
        <path d="M140 64 L152 44 L166 54 L176 38" ${stroke(accent, 1.5)}/>
        <circle cx="140" cy="64" r="2" fill="${LINE}"/><circle cx="152" cy="44" r="2" fill="${LINE}"/>
        <circle cx="166" cy="54" r="2" fill="${LINE}"/><circle cx="176" cy="38" r="2" fill="${LINE}"/>
        <path d="M112 132 L150 108 M130 121 l6 10 M118 128 L106 190 M124 124 L140 190 M121 126 L123 190" ${stroke(LINE)}/>
        <path d="M150 108 l6 -4 l4 7 l-6 4 z" ${stroke(accent)}/>`);
    }
    // Flux (default): a pegboard of tools and a toolbox.
    return a(`
      <rect x="124" y="28" width="66" height="50" rx="3" ${stroke(LINE)}/>
      <path d="M136 40 v22 M132 40 h8 M152 38 l10 10 l-4 4 l-10 -10 z M174 40 v24 M170 64 h8" ${stroke(LINE, 1.5)}/>
      <path d="M150 62 l8 -8" ${stroke(accent, 2)}/>
      <rect x="132" y="168" width="54" height="22" rx="3" ${stroke(LINE)}/>
      <path d="M150 168 v-6 h18 v6 M132 178 H186" ${stroke(LINE)}/>`);
  }

  // What is on the monitor and the desk, per category (2.2).
  function props(cat, accent) {
    const screen = {
      code: `<path d="M294 136 l-8 7 l8 7 M320 136 l8 7 l-8 7 M311 133 l-8 20" ${stroke(accent)}/>`,
      browse: `<circle cx="307" cy="143" r="11" ${stroke(accent)}/><path d="M296 143 H318 M307 132 q-8 11 0 22 q8 -11 0 -22" ${stroke(accent, 1.5)}/>`,
      music: `<path d="M296 150 v-10 h4 v10 M304 150 v-16 h4 v16 M312 150 v-8 h4 v8 M320 150 v-13 h4 v13" ${stroke(accent, 1.5)}/>`,
      video: `<path d="M300 133 v20 l17 -10 z" ${stroke(accent)}/>`,
      files: `<path d="M290 136 h10 l3 3 h20 v16 h-33 z" ${stroke(accent)}/>`,
      chat: `<path d="M288 132 h22 v12 h-14 l-6 5 v-5 h-2 z M304 147 h22 v10 h-2 v5 l-6 -5 h-14 z" ${stroke(accent, 1.5)}/>`,
      write: `<path d="M290 134 H324 M290 141 H320 M290 148 H316 M290 155 H306" ${stroke(accent, 1.5)}/>`,
      design: `<path d="M292 155 q8 -24 30 -20 M314 134 l8 -2 l-2 8" ${stroke(accent)}/>`,
      games: `<rect x="300" y="136" width="5" height="5" fill="${accent}"/><rect x="310" y="141" width="5" height="5" fill="${accent}"/><rect x="295" y="146" width="5" height="5" fill="${accent}"/>`,
      desk: '',
      night: '',
    }[cat] || '';
    const desk = {
      code: `<path d="M250 168 h22 v-6 h-22 z" ${stroke(LINE, 1.5)}/>`,
      browse: '',
      music: `<path d="M244 166 q0 -16 14 -16 q14 0 14 16 M244 162 v8 M272 162 v8" ${stroke(LINE)}/><path d="M220 110 v-14 l10 -3 v14 M220 110 a3 3 0 1 1 -1 -1 M230 107 a3 3 0 1 1 -1 -1" ${stroke(accent, 1.5)}/>`,
      video: `<path d="M248 170 l10 -12 l10 12 z" ${stroke(LINE, 1.5)}/>`,
      files: `<path d="M246 172 h24 M248 166 h20 M250 160 h16" ${stroke(LINE, 1.5)}/>`,
      chat: `<rect x="252" y="154" width="12" height="20" rx="2" ${stroke(LINE, 1.5)}/>`,
      write: `<path d="M244 172 h26 v-8 h-26 z M268 158 l-12 12" ${stroke(LINE, 1.5)}/>`,
      design: `<path d="M244 174 l26 -4 M262 158 l8 12" ${stroke(LINE, 1.5)}/>`,
      games: `<path d="M244 170 q0 -10 10 -10 h8 q10 0 10 10 q0 6 -6 4 l-4 -4 h-8 l-4 4 q-6 2 -6 -4 z" ${stroke(LINE, 1.5)}/>`,
      desk: `<path d="M250 160 h14 v14 h-14 z M264 164 q6 0 6 4 q0 4 -6 4" ${stroke(LINE, 1.5)}/>`,
      night: `<path d="M210 60 h10 l-10 10 h10 M226 44 h7 l-7 7 h7" ${stroke(LINE, 1.5)}/>`,
    }[cat] || '';
    return screen + desk;
  }

  // One small prop per companion and category: how THIS companion does
  // the thing (Flux tinkers, Dip waters plants, Moon looks at stars).
  const SIGNATURE = {
    flux: {
      code: 'a wrench on the desk', music: 'a speaker it built', games: 'a joystick it soldered', design: 'a soldering iron', default: 'a wrench on the desk',
    },
    dip: {
      code: 'a mug of tea', music: 'a bubble rising in the tank', games: 'a rubber duck', design: 'a watering can', default: 'a watering can',
    },
    moon: {
      code: 'a star map open', music: 'a crescent record', games: 'a tiny planet', design: 'a compass', default: 'a star map open',
    },
  };
  function signature(companion, cat, accent) {
    if (cat === 'night') return '';
    if (companion === 'dip') {
      if (cat === 'music') return `<circle cx="160" cy="46" r="3" ${stroke(accent, 1.2)}/>`;
      if (cat === 'games') return `<path d="M210 186 q0 -8 8 -8 q4 0 4 4 h4 q0 4 -4 4 v4 z" ${stroke(accent, 1.5)}/>`;
      if (cat === 'code') return `<path d="M226 172 h10 v6 h-10 z M236 174 h3 v3 h-3" ${stroke(accent, 1.5)}/>`;
      return `<path d="M218 186 h14 l6 -6 M222 186 v-8 h10 v8" ${stroke(accent, 1.5)}/>`;
    }
    if (companion === 'moon') {
      if (cat === 'music') return `<circle cx="226" cy="178" r="8" ${stroke(accent, 1.5)}/><circle cx="226" cy="178" r="2" fill="${accent}"/>`;
      if (cat === 'games') return `<circle cx="228" cy="176" r="6" ${stroke(accent, 1.5)}/><path d="M218 178 q10 -6 20 -4" ${stroke(accent, 1.2)}/>`;
      if (cat === 'design') return `<path d="M222 186 l6 -14 l6 14 M228 172 v-4" ${stroke(accent, 1.5)}/>`;
      return `<path d="M216 184 h20 v-8 h-20 z M222 180 l3 -2 l3 2 l3 -2" ${stroke(accent, 1.2)}/>`;
    }
    if (cat === 'music') return `<rect x="216" y="168" width="14" height="20" rx="2" ${stroke(accent, 1.5)}/><circle cx="223" cy="180" r="4" ${stroke(accent, 1.2)}/>`;
    if (cat === 'games') return `<path d="M222 188 v-12 M218 176 h8" ${stroke(accent, 1.5)}/><circle cx="222" cy="174" r="3" fill="${accent}"/>`;
    if (cat === 'design') return `<path d="M214 186 l16 -10 M230 176 l3 -2" ${stroke(accent, 1.5)}/>`;
    return `<path d="M214 186 l14 -8 m0 0 l3 -5 l4 3 l-3 4 z" ${stroke(accent, 1.5)}/>`;
  }

  // The whole scene as an SVG string (viewBox 400 x 240). The character
  // itself is drawn by the window on top, centred, as before.
  function sceneSvg(companion, cat) {
    const comp = ACCENT[companion] ? companion : 'flux';
    const accent = ACCENT[comp];
    const c = CATEGORIES.includes(cat) ? cat : 'desk';
    const night = c === 'night';
    return `<svg class="scene-art${night ? ' night' : ''}" viewBox="0 0 400 240" preserveAspectRatio="xMidYMax meet" aria-hidden="true" data-companion="${comp}" data-category="${c}">`
      + room(night, accent) + roomOf(comp, accent, night) + props(c, accent) + signature(comp, c, accent)
      + '</svg>';
  }

  return { categoryFor, sceneSvg, CATEGORIES, CATEGORY_WORDS, SIGNATURE, ACCENT };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Scenes;
