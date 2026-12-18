'use strict';
// ---------------------------------------------------------------------------
// The window. Four places, one bottom bar:
//   Companion  the home screen: the face she picked (v1.4.0: the
//              companion's studio, Today, Photo frame or Clock), the
//              companion's state in plain words, presence chips (board,
//              companion, AI agents), and the everyday controls (face,
//              mode, who sits at the desk).
//   Faces      the faces gallery and the plan (opened from the home).
//   Market     everything the DeskHub can do, each with its one action.
//   Settings   two cards: "Your DeskHub" (board, Spotify, weather,
//              calendar, photos, night hours, time zone, shortcuts) and
//              "App" (updates, mirror). Every connection is a guided flow.
// The ship gates this file keeps (v1.4.0 design pass): no update address,
// port, file path, zone id or pipe syntax is ever drawn; one fact is said
// once; controls do not move between states.
//
// Values arrive as whole snapshots from the main process (no polling from
// here). This file renders and sends the person's choices back.
//
// Where the companion on the home comes from:
//   - If a mirror host is saved, the window shows that host's companion
//     (and its connection state): the advanced mode.
//   - Otherwise the app IS the host: the window shows this machine's own
//     companion feed, and "connected" means the board is polling this app.
// ---------------------------------------------------------------------------
const api = window.companion;
const $ = (id) => document.getElementById(id);

const els = {
  viewMain: $('view-main'), viewSettings: $('view-settings'), viewMarket: $('view-market'),
  viewFaces: $('view-faces'), viewFlow: $('view-flow'),
  flowBody: $('flow-body'), flowTitle: $('flow-title'), flowClose: $('flow-close'),
  tabbar: $('tabbar'), toSettings: $('to-settings'), toMain: $('to-main'), toMarket: $('to-market'),
  // home
  modeDot: $('mode-dot'),
  faceArea: $('face-area'),
  faceCompanion: $('face-companion'), faceToday: $('face-today'), facePhoto: $('face-photo'), faceClock: $('face-clock'),
  scene: $('scene'), fluxImg: $('flux-img'), moonArt: $('moon-art'),
  tTime: $('t-time'), tDate: $('t-date'), tMonth: $('t-month'), tPhoto: $('t-photo'), tPhotoEmpty: $('t-photo-empty'),
  tWx: $('t-wx'), tNext: $('t-next'),
  pPhoto: $('p-photo'), pEmpty: $('p-empty'),
  cTime: $('c-time'), cDate: $('c-date'), cComp: $('c-comp'),
  stateWord: $('state-word'), stateDetail: $('state-detail'),
  chipCompanion: $('chip-companion'), chipCompanionDot: $('chip-companion-dot'),
  connDot: $('conn-dot'), chipBoard: $('chip-board'), agentChips: $('agent-chips'),
  pairHint: $('pair-hint'), pairBtn: $('pair-btn'),
  discoveryWarn: $('discovery-warn'), mainWarn: $('main-warn'),
  updateBanner: $('update-banner'), updateBannerText: $('update-banner-text'), updateInstall: $('update-install'),
  facesAll: $('faces-all'), faceStrip: $('face-strip'),
  override: $('override'), companionPicker: $('companion-picker'),
  // faces view
  facesBack: $('faces-back'), facesMine: $('faces-mine'), facesGallery: $('faces-gallery'),
  facesGalleryLabel: $('faces-gallery-label'),
  planStatus: $('plan-status'), planToggle: $('plan-toggle'), planRows: $('plan-rows'), planAdd: $('plan-add'),
  // market
  marketList: $('market-list'),
  // settings: your DeskHub
  hBoardStatus: $('h-board-status'), hBoardBtn: $('h-board-btn'),
  hSpStatus: $('h-sp-status'), hSpConnect: $('h-sp-connect'),
  hWxStatus: $('h-wx-status'), hWxBtn: $('h-wx-btn'),
  hCalStatus: $('h-cal-status'), hCalBtn: $('h-cal-btn'),
  hPhotosStatus: $('h-photos-status'), hPhotosAdd: $('h-photos-add'), hPhotosOpen: $('h-photos-open'),
  hNightStatus: $('h-night-status'), hNightBtn: $('h-night-btn'),
  hTz: $('h-tz'),
  scRows: $('sc-rows'), scAdd: $('sc-add'),
  // settings: app
  uStatus: $('u-status'), uVersion: $('u-version'), uInstall: $('u-install'), uCheck: $('u-check'), uAuto: $('u-auto'),
  mStatus: $('m-status'), mBtn: $('m-btn'),
};

let lastSnap = null;
let currentView = 'main';
let flowOrigin = 'main'; // the view a guided flow returns to on Close

// Plain words for the wire states. The board draws the same words;
// "building" is the state the Busy override asks for, and its plain
// word is Busy. Wire strings themselves are never shown.
const STATE_WORDS = {
  printing: 'Printing', building: 'Busy', music: 'Music', sleep: 'Sleeping', idle: 'Idle',
};
const FLUX_FILES = {
  printing: 'flux/flux-printing.png', building: 'flux/flux-building.png',
  music: 'flux/flux-music.png', sleep: 'flux/flux-sleep.png', idle: 'flux/flux-idle.png',
};
// Detail lines this app writes itself, in plainer words.
const PLAIN_DETAILS = {
  'busy (manual)': 'Set by you',
  'night hours (clock rule)': 'Night hours',
};
const COMPANION_NAMES = { flux: 'Flux', dip: 'Dip', moon: 'Moon' };

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 2) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  return m === 1 ? '1 minute ago' : `${m} minutes ago`;
}
const stateWord = (state) => (state ? STATE_WORDS[state] || state : '—');

// The two companion sources arrive in different shapes: this machine's
// feed hands over the raw wire tab ({cards:[{value,sub}, …]}), the mirror
// its parsed reading ({state, detail, forValue}). Normalise both.
function normTab(tab) {
  if (!tab || !Array.isArray(tab.cards) || !tab.cards[0]) return null;
  const forCard = tab.cards.find((c) => c && c.label === 'FOR') || tab.cards[1] || {};
  return {
    state: tab.cards[0].value || '', detail: tab.cards[0].sub || '',
    forText: forCard.value || '', companion: tab.companion || null,
  };
}
function normCompanion(c) {
  if (!c) return null;
  return { state: c.state || '', detail: c.detail || '', forText: c.forValue || '', companion: c.companion || null };
}

// Design pass B1: the line under the headline always has the same
// meaning, so it carries a fixed prefix: what this computer is doing.
function activityLine(shown, mirrorMode) {
  if (!shown || !shown.detail) return '';
  if (PLAIN_DETAILS[shown.detail]) return PLAIN_DETAILS[shown.detail];
  if (mirrorMode) return shown.detail;
  if (shown.state === 'music') return `Playing on ${shown.detail}`;
  return `On this computer: ${shown.detail}`;
}

// Show or hide through the `hidden` ATTRIBUTE: works for HTML and SVG
// alike (v1.2.3 fix: SVG elements have no `hidden` property).
function setShown(el, shown) {
  el.toggleAttribute('hidden', !shown);
}

// Accent colour per state, borrowed from the device's screens.
const STATE_ACCENTS = { printing: 'teal', building: 'orange', music: 'yellow', sleep: 'blue', idle: 'plain' };

function minutesNow() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}
function companionImg(comp, word) {
  if (comp === 'dip') return 'flux/dip-idle.png';
  return (word && FLUX_FILES[word]) || 'flux/flux-idle.png';
}

// ------------------------------ photos ---------------------------------
// The Today and Photo faces show a photo from the folder. The window may
// only show data: images (CSP), so it asks the main process once per
// photo name and keeps the answer.
const photoCache = new Map();
async function photoUrl(name) {
  const key = name || '';
  if (photoCache.has(key)) return photoCache.get(key);
  const r = await api.photoData(name || '');
  // Only a real answer is kept: a photo added later is asked for again.
  if (r && r.dataUrl) photoCache.set(key, r);
  return r || null;
}
// Which photo a face shows right now: the Today face's chosen one, else
// the folder's photos in turn (one per rotation period).
function photoNameFor(snap, face) {
  const photos = (snap.glance && snap.glance.photos) || [];
  if (!photos.length) return null;
  const chosen = snap.settings.faces && snap.settings.faces.todayPhoto;
  if (face === 'today' && chosen && photos.includes(chosen)) return chosen;
  const every = (snap.settings.host.photos && snap.settings.host.photos.rotateSeconds) || 60;
  return photos[Math.floor(Date.now() / 1000 / every) % photos.length];
}
async function showPhoto(imgEl, emptyEl, name) {
  if (!name) { setShown(imgEl, false); setShown(emptyEl, true); return; }
  const p = await photoUrl(name);
  if (p && p.dataUrl) {
    if (imgEl.getAttribute('src') !== p.dataUrl) imgEl.setAttribute('src', p.dataUrl);
    setShown(imgEl, true); setShown(emptyEl, false);
  } else { setShown(imgEl, false); setShown(emptyEl, true); }
}

// ------------------------------ clock faces ----------------------------
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// The wall time in the zone the board uses (the snapshot's `zone`, a
// value only, never drawn).
function wallNow(zone) {
  const d = new Date();
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: zone || undefined, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: false, weekday: 'long',
    }).formatToParts(d).map((p) => [p.type, p.value]));
    return {
      year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
      hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday: parts.weekday,
    };
  } catch {
    return {
      year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
      hour: d.getHours(), minute: d.getMinutes(), weekday: DAYS[d.getDay()],
    };
  }
}
function timeText(w) {
  const h12 = w.hour % 12 === 0 ? 12 : w.hour % 12;
  return `${h12}:${String(w.minute).padStart(2, '0')}`;
}
function renderClocks(snap) {
  const w = wallNow(snap && snap.zone);
  const date = `${w.weekday}, ${MONTHS[w.month - 1]} ${w.day}`;
  els.tTime.textContent = timeText(w);
  els.tDate.textContent = date;
  els.cTime.textContent = timeText(w);
  els.cDate.textContent = date;
  // The month grid, rebuilt only when the day changes.
  const key = `${w.year}-${w.month}-${w.day}`;
  if (els.tMonth.dataset.key !== key) {
    els.tMonth.dataset.key = key;
    const g = Faces.monthGrid(w.year, w.month, w.day);
    els.tMonth.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'm-row m-head';
    for (const d of ['S', 'M', 'T', 'W', 'T', 'F', 'S']) {
      const c = document.createElement('span'); c.textContent = d; head.appendChild(c);
    }
    els.tMonth.appendChild(head);
    for (const week of g.weeks) {
      const row = document.createElement('div');
      row.className = 'm-row';
      for (const day of week) {
        const c = document.createElement('span');
        c.textContent = day ? String(day) : '';
        if (day === g.today) { c.className = 'm-today'; c.setAttribute('aria-current', 'date'); }
        row.appendChild(c);
      }
      els.tMonth.appendChild(row);
    }
  }
}

// ------------------------------ home ------------------------------------

function renderMain(snap) {
  const s = snap.settings;
  const mirrorMode = Boolean(s.mirrorHost);
  const shown = mirrorMode ? normCompanion(snap.mirror.companion) : normTab(snap.feed.tab);
  const word = shown ? shown.state : null;
  const comp = (shown && shown.companion) || s.companion || 'flux';

  // Which face (wish list 1A.5/1A.6): the plan's, if it is on, else the
  // picked one.
  const face = Faces.currentFace(s.faces, minutesNow());
  setShown(els.faceCompanion, face === 'companion');
  setShown(els.faceToday, face === 'today');
  setShown(els.facePhoto, face === 'photo');
  setShown(els.faceClock, face === 'clock');

  // Companion face: the studio scene follows the foreground app (2.2),
  // in this companion's own room (2.3).
  const app = mirrorMode ? (shown && shown.detail) : snap.feed.foregroundApp;
  const cat = Scenes.categoryFor(app, word);
  const sceneKey = `${comp}|${cat}`;
  if (els.scene.dataset.key !== sceneKey) {
    els.scene.dataset.key = sceneKey;
    els.scene.innerHTML = Scenes.sceneSvg(comp, cat);
  }
  if (comp === 'moon') {
    setShown(els.fluxImg, false);
    setShown(els.moonArt, true);
  } else {
    setShown(els.fluxImg, true);
    setShown(els.moonArt, false);
    const img = companionImg(comp, word);
    if (!els.fluxImg.src.endsWith(img)) els.fluxImg.src = img;
  }
  // Clock face: the companion beside it (or not).
  setShown(els.cComp, s.faces.clockCompanion !== false && comp !== 'moon');
  const cimg = companionImg(comp, word);
  if (!els.cComp.src.endsWith(cimg)) els.cComp.src = cimg;
  renderClocks(snap);

  // Today face: weather and next event (each left out when not set up).
  const g = snap.glance || {};
  els.tWx.textContent = g.weather ? `${g.weather.temp} ${g.weather.sky}${g.weather.place ? ` · ${g.weather.place}` : ''}`.trim() : '';
  els.tNext.textContent = g.next ? `Next: ${g.next.title} · ${g.next.day === 'TODAY' ? '' : `${g.next.day.charAt(0)}${g.next.day.slice(1).toLowerCase()} `}${g.next.when}` : '';
  if (face === 'today') showPhoto(els.tPhoto, els.tPhotoEmpty, photoNameFor(snap, 'today'));
  if (face === 'photo') showPhoto(els.pPhoto, els.pEmpty, photoNameFor(snap, 'photo'));

  // Headline (the one statement of mode) and the activity line.
  els.stateWord.textContent = word ? stateWord(word) : '—';
  els.stateDetail.textContent = activityLine(shown, mirrorMode);
  const accent = (word && STATE_ACCENTS[word]) || 'plain';
  els.modeDot.className = `mode-dot ${accent}`;
  // Presence chips: the companion chip is WHO (B1), the board chip is
  // the connection, then one chip per live AI agent (2.5).
  els.chipCompanion.textContent = COMPANION_NAMES[comp] || comp;
  els.chipCompanionDot.className = `chip-dot ${accent}`;

  let dot = 'off';
  let chipText;
  let hint = '';
  if (mirrorMode) {
    const m = snap.mirror;
    const name = s.mirrorLabel || 'Host';
    if (m.status === 'connected') { dot = 'ok'; chipText = `${name} · connected`; }
    else if (m.status === 'connecting') { dot = 'busy'; chipText = `${name} · connecting`; }
    else if (m.status === 'unreachable') { dot = 'bad'; chipText = `${name} · not answering`; hint = `${name} is not answering`; }
    else { dot = 'off'; chipText = `${name} · off`; }
  } else if (!snap.feed.listening) {
    dot = 'bad'; chipText = 'Board · error';
  } else if (snap.host && snap.host.board.connected) {
    dot = 'ok'; chipText = 'Board · connected';
  } else if (snap.host && snap.host.board.seen) {
    dot = 'off'; chipText = 'Board · away';
    hint = `Board last seen ${ago(Date.now() - snap.host.board.lastSeenAt)}`;
  } else {
    dot = 'busy'; chipText = 'Board · waiting';
    hint = 'Board not connected yet';
  }
  els.connDot.className = `chip-dot ${dot}`;
  els.chipBoard.textContent = chipText;
  els.agentChips.innerHTML = '';
  for (const a of snap.agents || []) {
    const chip = document.createElement('span');
    chip.className = 'chip chip-agent';
    const d = document.createElement('span');
    d.className = `chip-dot ${/work|busy|run|think/.test(a.state) ? 'busy' : /error|fail|stuck/.test(a.state) ? 'bad' : 'ok'}`;
    const t = document.createElement('span');
    t.textContent = `${a.agent} · ${a.state}${a.detail ? ` ${a.detail}` : ''}`;
    chip.appendChild(d); chip.appendChild(t);
    els.agentChips.appendChild(chip);
  }
  // The status band (fixed height; B3).
  els.pairHint.textContent = hint;
  els.pairHint.hidden = !hint;
  els.pairBtn.hidden = mirrorMode || !snap.feed.listening || Boolean(snap.host && snap.host.board.connected);

  // A server problem, in plain words (no ports).
  const serverProblem = !mirrorMode && (snap.feed.error || snap.collision);
  els.mainWarn.hidden = !serverProblem;
  if (serverProblem) els.mainWarn.textContent = 'Your board cannot reach this app right now. Restarting the app usually fixes it';

  // Discovery problem (v1.2.2): visible in every mode (v1.2.3).
  const disc = snap.discovery || { status: 'idle', detail: '' };
  const discProblem = disc.status === 'problem';
  els.discoveryWarn.hidden = !discProblem;
  if (discProblem) {
    els.discoveryWarn.textContent = `Discovery problem — ${disc.detail || 'this app is not announcing on this network'}`;
  }

  // Update ready: said plainly, with the one action it needs.
  const u = snap.updates || {};
  const ready = u.status === 'downloaded';
  els.updateBanner.hidden = !ready;
  if (ready) els.updateBannerText.textContent = `Version ${u.newVersion || ''} is ready`.replace(/\s+is/, ' is');

  // The face strip: her faces, the current one marked. A plan that is
  // on says so; a tap on a face turns the plan off (her explicit pick).
  els.faceStrip.innerHTML = '';
  for (const id of s.faces.mine.length ? s.faces.mine : ['companion']) {
    const f = Faces.byId(id);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `face-tile-mini${id === face ? ' sel' : ''}`;
    b.dataset.v = id;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(id === face));
    b.textContent = f.name;
    b.addEventListener('click', () => api.updateSettings({ faces: { current: id, followPlan: false } }));
    els.faceStrip.appendChild(b);
  }
  if (s.faces.followPlan && s.faces.plan.length) {
    const note = document.createElement('span');
    note.className = 'strip-note';
    note.textContent = 'Following your plan';
    els.faceStrip.appendChild(note);
  }

  for (const b of els.override.querySelectorAll('button')) {
    b.classList.toggle('sel', b.dataset.v === s.override);
    b.setAttribute('aria-checked', String(b.dataset.v === s.override));
  }
  // The picker is drawn FROM the saved settings, every render. The
  // window never sends a companion value on its own: the only sender is
  // the click handler below, i.e. a choice the user made (v1.2.3 pin).
  for (const b of els.companionPicker.querySelectorAll('button')) {
    b.classList.toggle('sel', b.dataset.v === s.companion);
    b.setAttribute('aria-checked', String(b.dataset.v === s.companion));
  }
}

// ------------------------------ faces view ----------------------------

function faceTile(id, snap, mine) {
  const f = Faces.byId(id);
  const showing = Faces.currentFace(snap.settings.faces, minutesNow()) === id;
  const tile = document.createElement('section');
  tile.className = `face-tile${showing ? ' sel' : ''}`;
  tile.dataset.face = id;
  const art = document.createElement('div');
  art.className = `face-art face-art-${id}`;
  art.setAttribute('aria-hidden', 'true');
  const name = document.createElement('div');
  name.className = 'face-name';
  name.textContent = showing ? `${f.name} · showing` : f.name;
  const line = document.createElement('div');
  line.className = 'face-line';
  line.textContent = f.line;
  const row = document.createElement('div');
  row.className = 'face-btns';
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'btn-secondary';
  if (mine) {
    main.textContent = 'Show';
    main.disabled = showing;
    main.addEventListener('click', () => api.updateSettings({ faces: { current: id, followPlan: false } }));
  } else {
    main.textContent = 'Add';
    main.addEventListener('click', () => api.updateSettings({ faces: { mine: [...snap.settings.faces.mine, id] } }));
  }
  const set = document.createElement('button');
  set.type = 'button';
  set.className = 'btn-text';
  set.textContent = 'Settings';
  set.addEventListener('click', () => openFlow('face', 'faces', id));
  row.appendChild(main);
  row.appendChild(set);
  tile.appendChild(art); tile.appendChild(name); tile.appendChild(line); tile.appendChild(row);
  return tile;
}

function renderFaces(snap) {
  const f = snap.settings.faces;
  els.facesMine.innerHTML = '';
  for (const id of f.mine) els.facesMine.appendChild(faceTile(id, snap, true));
  const rest = Faces.IDS.filter((id) => !f.mine.includes(id));
  els.facesGallery.innerHTML = '';
  for (const id of rest) els.facesGallery.appendChild(faceTile(id, snap, false));
  setShown(els.facesGalleryLabel, rest.length > 0);

  // The plan (1A.6): rows "From <time> show <face>", chosen from lists.
  const on = f.followPlan;
  els.planStatus.textContent = on ? (f.plan.length ? 'On' : 'On, add a time below') : 'Off';
  els.planStatus.className = `conn-status${on ? ' ok' : ''}`;
  els.planToggle.textContent = on ? 'Turn off' : 'Turn on';
  els.planRows.innerHTML = '';
  f.plan.forEach((row, i) => {
    const r = document.createElement('div');
    r.className = 'plan-row';
    const from = document.createElement('span');
    from.className = 'plan-word';
    from.textContent = 'From';
    const time = document.createElement('select');
    time.setAttribute('aria-label', 'From');
    for (let m = 0; m < 24 * 60; m += 30) {
      const o = document.createElement('option');
      o.value = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      o.textContent = Faces.timeLabel(m);
      time.appendChild(o);
    }
    time.value = row.at;
    const show = document.createElement('span');
    show.className = 'plan-word';
    show.textContent = 'show';
    const face = document.createElement('select');
    face.setAttribute('aria-label', 'Face');
    for (const x of Faces.FACES) {
      const o = document.createElement('option');
      o.value = x.id; o.textContent = x.name;
      face.appendChild(o);
    }
    face.value = row.face;
    const save = () => {
      const plan = f.plan.map((p, j) => (j === i ? { at: time.value, face: face.value } : p));
      api.updateSettings({ faces: { plan } });
    };
    time.addEventListener('change', save);
    face.addEventListener('change', save);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'btn-text btn-text-danger';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => api.updateSettings({ faces: { plan: f.plan.filter((_, j) => j !== i) } }));
    r.appendChild(from); r.appendChild(time); r.appendChild(show); r.appendChild(face); r.appendChild(rm);
    els.planRows.appendChild(r);
  });
}

// ------------------------------ market ---------------------------------

// The one action each built-in entry offers, by state (design pass D1:
// Ready entries get one too, never a dead end).
function marketAction(e) {
  const ready = e.status === 'Ready';
  switch (e.id) {
    case 'weather': return [ready ? 'Change' : 'Pick your place', () => openFlow('weather', 'market')];
    case 'calendar': return [ready ? 'Manage' : 'Add a calendar', () => openFlow('calendar', 'market')];
    case 'spotify': return [ready ? 'Manage' : 'Set up Spotify', () => openFlow('spotify', 'market')];
    case 'photos': return ['Open folder', () => api.openPhotos()];
    case 'shortcuts': return [ready ? 'Edit in Settings' : 'Set up in Settings', () => showView('settings')];
    default: return e.builtIn ? ['Set up in Settings', () => showView('settings')] : null;
  }
}

function renderMarket(snap) {
  els.marketList.innerHTML = '';
  for (const e of snap.market || []) {
    const row = document.createElement('section');
    row.className = 'panel market-row';
    const head = document.createElement('header');
    const h = document.createElement('h2');
    h.textContent = e.name; // no version numbers (D1)
    const st = document.createElement('span');
    st.className = 'pill' + (e.status === 'Ready' ? ' st-ok' : '');
    st.textContent = e.status;
    head.appendChild(h);
    head.appendChild(st);
    const p = document.createElement('p');
    p.className = 'market-desc';
    p.textContent = e.description;
    row.appendChild(head);
    row.appendChild(p);
    const act = marketAction(e);
    if (act) {
      const foot = document.createElement('div');
      foot.className = 'market-foot';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary';
      btn.textContent = act[0];
      btn.addEventListener('click', act[1]);
      foot.appendChild(btn);
      row.appendChild(foot);
    }
    els.marketList.appendChild(row);
  }
}

// ------------------------------ settings -------------------------------

function status(el, text, ok) {
  el.textContent = text;
  el.className = `conn-status${ok ? ' ok' : ''}`;
}

function renderSettings(snap) {
  const h = snap.host || {};
  const host = snap.settings.host;
  const st = h.status || {};
  const b = h.board || {};
  status(els.hBoardStatus, b.connected ? 'Connected' : (b.seen ? `Last seen ${ago(Date.now() - b.lastSeenAt)}` : 'Not connected'), b.connected);
  els.hBoardBtn.textContent = b.connected ? 'Details' : 'Connect your board';
  const spOn = st.spotify === 'connected';
  status(els.hSpStatus, spOn ? 'Connected' : 'Not connected', spOn);
  els.hSpConnect.textContent = spOn ? 'Manage' : 'Set up Spotify';
  // Weather and calendar: the VALUE in primary text, not coloured as a
  // state (design pass D3); never coordinates, never the address.
  const wx = host.weather || {};
  const wxOn = wx.latitude !== null && wx.latitude !== undefined;
  els.hWxStatus.textContent = wxOn ? (wx.location || 'Place set') : 'No place yet';
  els.hWxStatus.className = `conn-status${wxOn ? ' value' : ''}`;
  els.hWxBtn.textContent = wxOn ? 'Change' : 'Pick your place';
  const cal = host.calendar || {};
  els.hCalStatus.textContent = cal.icsUrl ? (cal.name || 'Your calendar') : 'Not connected';
  els.hCalStatus.className = `conn-status${cal.icsUrl ? ' value' : ''}`;
  els.hCalBtn.textContent = cal.icsUrl ? 'Manage' : 'Add a calendar';
  // Photos: the count, never the folder's path (A3).
  const n = ((snap.glance && snap.glance.photos) || []).length;
  els.hPhotosStatus.textContent = n ? `${n} photo${n === 1 ? '' : 's'}` : 'No photos yet';
  els.hPhotosStatus.className = `conn-status${n ? ' value' : ''}`;
  // Night hours: the sleep rule, in people's words (A2).
  const night = snap.settings.sleepRule;
  status(els.hNightStatus, night ? '11 pm – 6 am, your companion sleeps' : 'Off', false);
  els.hNightBtn.textContent = night ? 'Turn off' : 'Turn on';
  // Time zone: friendly names only (A3, §5). Rebuilt when the list
  // changes; the option values are zone ids and are never drawn.
  const z = snap.zones || { options: [], current: '' };
  const zkey = z.options.map((o) => o.value).join('|');
  if (els.hTz.dataset.key !== zkey) {
    els.hTz.dataset.key = zkey;
    els.hTz.innerHTML = '';
    for (const o of z.options) {
      const opt = document.createElement('option');
      opt.value = o.value; opt.textContent = o.label;
      els.hTz.appendChild(opt);
    }
  }
  if (document.activeElement !== els.hTz) els.hTz.value = z.current;
  renderShortcuts(snap);

  // Updates (A1): status, version, the automatic-check box, Check now.
  // Never the update address.
  const u = snap.updates || {};
  let line;
  let bad = false;
  switch (u.status) {
    case 'dev': line = 'Updates run in the installed app'; break;
    case 'checking': line = 'Checking for updates'; break;
    case 'up-to-date': line = 'Up to date'; break;
    case 'downloading': line = `Downloading version ${u.newVersion || ''}`.trim(); break;
    case 'downloaded': line = `Version ${u.newVersion || ''} is ready to install`.replace('  ', ' '); break;
    case 'failed': line = `${u.error || 'The update check did not work'}. The app tries again later`; bad = true; break;
    default: line = 'No check yet';
  }
  els.uStatus.textContent = line;
  els.uStatus.className = `conn-status${u.status === 'up-to-date' || u.status === 'downloaded' ? ' ok' : ''}${bad ? ' bad' : ''}`;
  els.uVersion.textContent = `Version ${u.currentVersion || ''}`.trim();
  els.uInstall.hidden = u.status !== 'downloaded';
  els.uCheck.hidden = u.status === 'downloaded';
  els.uAuto.checked = snap.settings.updates.autoCheck !== false;

  // Mirror (advanced, optional): the host's NAME, never its address.
  const mirroring = Boolean(snap.settings.mirrorHost);
  const label = snap.settings.mirrorLabel || 'another computer';
  status(els.mStatus, mirroring ? `Showing ${label}` : 'Off', mirroring && snap.mirror.status === 'connected');
  els.mBtn.textContent = mirroring ? 'Manage' : 'Mirror a host';
}

// Shortcuts (A3): one row per shortcut, a name she can edit, what it
// opens (the app's name or the website's name, never a path), Remove.
function renderShortcuts(snap) {
  const items = (snap.settings.host.shortcuts && snap.settings.host.shortcuts.items) || [];
  const key = JSON.stringify(items);
  if (els.scRows.dataset.key === key) return; // keep focus while typing
  els.scRows.dataset.key = key;
  els.scRows.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'sc-empty';
    empty.textContent = 'No shortcuts yet';
    els.scRows.appendChild(empty);
    return;
  }
  items.forEach((it, i) => {
    const r = document.createElement('div');
    r.className = 'sc-row';
    const name = document.createElement('input');
    name.type = 'text';
    name.value = it.name;
    name.setAttribute('aria-label', 'Shortcut name');
    name.addEventListener('change', () => {
      const v = name.value.trim();
      if (!v) { name.value = it.name; return; }
      api.updateSettings({ host: { shortcuts: { items: items.map((x, j) => (j === i ? { ...x, name: v.slice(0, 40) } : x)) } } });
    });
    const what = document.createElement('span');
    what.className = 'sc-what';
    what.textContent = shortcutWhat(it);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'btn-text btn-text-danger';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => api.updateSettings({ host: { shortcuts: { items: items.filter((_, j) => j !== i) } } }));
    r.appendChild(name); r.appendChild(what); r.appendChild(rm);
    els.scRows.appendChild(r);
  });
}
function shortcutWhat(it) {
  if (it.kind === 'url') {
    const m = /^https?:\/\/([^/:?#]+)/i.exec(it.target || '');
    return m ? `Opens ${m[1].replace(/^www\./, '')}` : 'Opens a website';
  }
  const base = String(it.target || '').split(/[\\/]/).pop().replace(/\.(exe|lnk|url|bat|cmd|app)$/i, '');
  return base ? `Opens ${base}` : 'Opens an app';
}

function render(snap) {
  lastSnap = snap;
  Flow.snapshot(snap);
  renderMain(snap);
  renderFaces(snap);
  renderMarket(snap);
  renderSettings(snap);
}

// ------------------------------ view switch ----------------------------

const TAB_OF = { main: 'main', faces: 'main', market: 'market', settings: 'settings' };

function showView(which) {
  const leavingFlow = which !== 'flow' && currentView === 'flow';
  currentView = which; // first, so the flow's onClose sees it and stays out
  if (leavingFlow) Flow.closeActive();
  const tab = TAB_OF[which === 'flow' ? flowOrigin : which] || 'main';
  els.viewMain.hidden = which !== 'main';
  els.viewFaces.hidden = which !== 'faces';
  els.viewSettings.hidden = which !== 'settings';
  els.viewMarket.hidden = which !== 'market';
  els.viewFlow.hidden = which !== 'flow';
  // A flow is a sheet: no tab bar under it (C4). Its step label takes the
  // accent of the tab it was opened from (B4).
  els.tabbar.hidden = which === 'flow';
  els.viewFlow.className = `view flow-view accent-${tab}`;
  els.toMain.classList.toggle('sel', tab === 'main');
  els.toMarket.classList.toggle('sel', tab === 'market');
  els.toSettings.classList.toggle('sel', tab === 'settings');
  window.scrollTo(0, 0);
}

// Open a guided flow (connections.js) in the flow view.
async function openFlow(kind, origin, arg) {
  flowOrigin = origin;
  let def;
  const ctx = { snap: lastSnap };
  if (kind === 'spotify') {
    ctx.status = await api.spotifyStatus();
    def = Connections.spotifyFlow(ctx.status);
  } else if (kind === 'calendar') {
    ctx.cal = await api.calendarStatus();
    def = Connections.calendarFlow(ctx.cal);
  } else if (kind === 'weather') def = Connections.weatherFlow(lastSnap.settings.host.weather || {});
  else if (kind === 'board') def = Connections.boardFlow(lastSnap);
  else if (kind === 'face') def = Connections.faceFlow(arg, lastSnap);
  else if (kind === 'photo') def = Connections.photoFlow();
  else def = Connections.mirrorFlow(lastSnap);
  els.flowTitle.textContent = def.title;
  Flow.open(def, {
    mount: els.flowBody,
    ctx,
    onClose: () => { if (currentView === 'flow') { currentView = origin; showView(origin); } },
  });
  showView('flow');
}
// The face settings flow's "Add a photo" opens the photo flow.
window.openPhotoFlow = () => openFlow('photo', flowOrigin);
els.flowClose.addEventListener('click', () => { if (Flow.requestClose()) showView(flowOrigin); });

els.toSettings.addEventListener('click', () => showView('settings'));
els.toMarket.addEventListener('click', () => showView('market'));
els.toMain.addEventListener('click', () => showView('main'));
els.facesAll.addEventListener('click', () => showView('faces'));
els.facesBack.addEventListener('click', () => showView('main'));

// -------------------------------- controls -----------------------------

for (const b of els.override.querySelectorAll('button')) {
  b.addEventListener('click', () => api.updateSettings({ override: b.dataset.v }));
}
for (const b of els.companionPicker.querySelectorAll('button')) {
  b.addEventListener('click', () => api.updateSettings({ companion: b.dataset.v }));
}
els.planToggle.addEventListener('click', () => {
  const f = lastSnap.settings.faces;
  const upd = { followPlan: !f.followPlan };
  // Turning the plan on with no rows starts it with two sensible ones
  // she can change: Today in the morning, the companion from 9.
  if (!f.followPlan && !f.plan.length) upd.plan = [{ at: '07:00', face: 'today' }, { at: '09:00', face: 'companion' }];
  api.updateSettings({ faces: upd });
});
els.planAdd.addEventListener('click', () => {
  const f = lastSnap.settings.faces;
  const last = f.plan.length ? Faces.minutesOf(f.plan[f.plan.length - 1].at) : 7 * 60;
  const m = Math.min(23 * 60 + 30, (f.plan.length ? last + 60 : last));
  const at = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  api.updateSettings({ faces: { plan: [...f.plan, { at, face: 'photo' }] } });
});

els.mBtn.addEventListener('click', () => openFlow('mirror', 'settings'));
els.pairBtn.addEventListener('click', () => openFlow('board', 'main'));
els.hBoardBtn.addEventListener('click', () => openFlow('board', 'settings'));
els.hSpConnect.addEventListener('click', () => openFlow('spotify', 'settings'));
els.hWxBtn.addEventListener('click', () => openFlow('weather', 'settings'));
els.hCalBtn.addEventListener('click', () => openFlow('calendar', 'settings'));
els.hPhotosAdd.addEventListener('click', () => openFlow('photo', 'settings'));
els.hPhotosOpen.addEventListener('click', () => api.openPhotos());
els.hNightBtn.addEventListener('click', () => api.updateSettings({ sleepRule: !lastSnap.settings.sleepRule }));
els.hTz.addEventListener('change', () => api.updateSettings({ host: { timezone: els.hTz.value } }));
els.scAdd.addEventListener('click', async () => {
  const r = await api.shortcutPickApp();
  if (!r || !r.ok) return;
  const items = (lastSnap.settings.host.shortcuts && lastSnap.settings.host.shortcuts.items) || [];
  api.updateSettings({ host: { shortcuts: { items: [...items, { name: r.name, kind: 'app', target: r.target }] } } });
});
els.updateInstall.addEventListener('click', () => api.installUpdate());
els.uInstall.addEventListener('click', () => api.installUpdate());
els.uCheck.addEventListener('click', () => api.checkUpdate());
els.uAuto.addEventListener('change', () => api.updateSettings({ updates: { autoCheck: els.uAuto.checked } }));

// The clock faces tick once a second; everything else redraws on
// snapshots from the main process.
const clockTick = setInterval(() => { if (lastSnap) renderClocks(lastSnap); }, 1000);
// (Under the test harness, Node's timer must not keep the run alive.)
if (clockTick && typeof clockTick.unref === 'function') clockTick.unref();

api.getSnapshot().then(render);
api.onUpdate(render);
