'use strict';
// ---------------------------------------------------------------------------
// The guided connections (v1.3.0), built on flows.js:
//   spotify   connect your own Spotify account (with the developer-app
//             walkthrough Spotify requires), see it connected, disconnect
//   board     be the host for your DeskHub: the app shows that it is
//             announcing, then shows the board's first poll
//   mirror    show another DeskHub host's companion here: pick a host the
//             app found on the network, connect, see the first poll;
//             stop mirroring and see that this app is the host again
//   calendar  (1.3.1) paste the calendar's sharing address; the app tests
//             it and saves only a passing one, then shows what it found
//   weather   (1.3.1) type a town, pick it from the lookup's list; the
//             coordinates come from the pick, never from typing
//
// Nothing here asks for a token, host, URL or key as the way to
// connect. The one named exception is the Spotify walkthrough's single
// step for the two values from the developer page the walkthrough just
// had the owner create, and the calendar's sharing address (pasted,
// then tested before it saves: the calendar service has no sign-in
// this app could use instead). Typing an address for the mirror exists only as
// an advanced fallback inside that flow, never as its first screen.
//
// Every result line is built from what the main process reports back
// (status reads, the verify call, the first poll), never from a timer.
// ---------------------------------------------------------------------------

var Connections = (() => {
  const api = window.companion;
  const { h } = Flow;

  // --- small helpers -------------------------------------------------------
  const pad = (n) => String(n).padStart(2, '0');
  function clock(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function secondsAgo(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 2) return 'just now';
    if (s < 60) return `${s} seconds ago`;
    const m = Math.round(s / 60);
    return m === 1 ? '1 minute ago' : `${m} minutes ago`;
  }
  const STATE_WORDS = {
    printing: 'Printing', building: 'Busy', music: 'Music', sleep: 'Sleeping', idle: 'Idle',
  };

  // A value the owner needs somewhere else (the redirect address), shown
  // exactly, with one Copy button that reports what it did.
  function valueBox(text, ui) {
    return h('div', { class: 'value-box' }, [
      h('code', { class: 'value-text', text }),
      h('button', {
        type: 'button', class: 'btn-secondary', text: 'Copy',
        on: { click: async () => { await api.copyText(text); ui.result('ok', 'Copied to the clipboard'); } },
      }),
    ]);
  }

  // What the person has typed, by field id. A step re-renders on every
  // result (a failed check, say), and that must not wipe the boxes.
  // Cleared whenever a flow opens.
  let typed = {};
  // opts.secret: masked, with a Show/Hide text button inside the box
  // (design pass C7). opts.invalid: red border (a refused value).
  const shown = {};
  function field(id, label, opts = {}) {
    const input = h('input', {
      id,
      type: opts.secret && !shown[id] ? 'password' : 'text',
      spellcheck: 'false', autocomplete: 'off', placeholder: opts.placeholder,
      class: opts.invalid ? 'invalid' : undefined,
      'aria-invalid': opts.invalid ? 'true' : undefined,
      value: id in typed ? typed[id] : (opts.value || ''),
      on: { input: (e) => { typed[id] = e.target.value; } },
    });
    const kids = [h('span', { class: 'field-label', text: label })];
    if (opts.secret) {
      kids.push(h('span', { class: 'field-wrap' }, [input, h('button', {
        type: 'button', class: 'btn-text field-show', text: shown[id] ? 'Hide' : 'Show',
        on: {
          click: (e) => {
            if (e && e.preventDefault) e.preventDefault();
            shown[id] = !shown[id];
            input.type = shown[id] ? 'text' : 'password';
            e.target.textContent = shown[id] ? 'Hide' : 'Show';
          },
        },
      })]));
    } else kids.push(input);
    return h('label', { class: 'field' }, kids);
  }
  // Something typed that has not been saved yet (Close asks first).
  const isDirty = () => Object.values(typed).some((v) => String(v || '').trim());
  const fieldValue = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };

  // A pick list (design pass F3): the chosen row gets three signals, a
  // lighter fill, a border in the tab's accent and a filled radio circle;
  // the others show an empty circle. Same component for every list.
  function pickList(items, picked, onPick) {
    return h('div', { class: 'pick-list', role: 'radiogroup' }, items.map((it, i) => h('button', {
      type: 'button',
      class: `pick${picked === i ? ' sel' : ''}`,
      role: 'radio',
      'aria-checked': String(picked === i),
      on: { click: () => onPick(i) },
    }, [
      h('span', { class: 'pick-text' }, [
        h('span', { class: 'pick-name', text: it.name }),
        it.meta ? h('span', { class: 'pick-meta', text: it.meta }) : null,
      ]),
      h('span', { class: 'pick-radio', 'aria-hidden': 'true' }),
    ])));
  }

  // "0:12", "1:05": elapsed waiting time, counted up (design pass C3).
  function elapsed(totalSeconds) {
    const sec = Math.max(0, Math.floor(totalSeconds));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  // The board flow's plain checklist (design pass C2/C3): what a person
  // can actually check when the board and this computer do not meet.
  function checklist(last = 'Then choose Check again.') {
    return h('div', { class: 'step-extra' }, [
      h('p', { class: 'step-text', text: 'Check:' }),
      h('ul', { class: 'check-list' }, [
        h('li', { text: 'This computer is on Wi-Fi, the same one as your board (not a cable-only network)' }),
        h('li', { text: 'Your router does not have "device isolation" or "guest mode" on for this Wi-Fi' }),
        h('li', { text: 'Your board is switched on and shows it is connected' }),
      ]),
      h('p', { class: 'step-note', text: last }),
    ]);
  }

  // Is the discovery self-check failing right now?
  const problem = (snap) => (snap.discovery || {}).status === 'problem' || !snap.feed.listening;
  // Has a board been here before (so the waiting line can say so)?
  const b2 = (snap) => Boolean(snap.host && snap.host.board && snap.host.board.seen);

  // Line-art schematic of Spotify's developer page (design pass C9):
  // a browser window, the Create app button top right, and the form's
  // Name and Redirect URIs fields. With `highlight`, the Redirect URIs
  // field is drawn in Spotify's green (step 3 reuses it). Built from
  // fixed pieces only.
  function schematic(highlight) {
    const SP = '#1ed760';
    const L = '#e9eaee';
    const M = '#8a90a0';
    const svg = '<svg viewBox="0 0 360 120" class="schematic" role="img" aria-label="Spotify\'s developer page: a Create app button at the top right, and a form with Name and Redirect URIs">'
      + `<rect x="2" y="2" width="356" height="116" rx="8" fill="none" stroke="${L}" stroke-width="1.5"/>`
      + `<path d="M2 20 H358" stroke="${L}" stroke-width="1.5"/>`
      + `<circle cx="14" cy="11" r="3" fill="none" stroke="${M}"/><circle cx="24" cy="11" r="3" fill="none" stroke="${M}"/>`
      + `<rect x="270" y="28" width="78" height="20" rx="10" fill="none" stroke="${highlight ? M : SP}" stroke-width="1.5"/>`
      + `<text x="309" y="42" text-anchor="middle" font-size="10" fill="${highlight ? M : L}">Create app</text>`
      + `<text x="16" y="66" font-size="10" fill="${M}">Name</text>`
      + `<rect x="90" y="56" width="180" height="16" rx="4" fill="none" stroke="${M}" stroke-width="1.2"/>`
      + `<text x="16" y="96" font-size="10" fill="${highlight ? SP : M}">Redirect URIs</text>`
      + `<rect x="90" y="86" width="180" height="16" rx="4" fill="none" stroke="${highlight ? SP : M}" stroke-width="${highlight ? 2 : 1.2}"/>`
      + `<rect x="278" y="86" width="40" height="16" rx="4" fill="none" stroke="${highlight ? SP : M}" stroke-width="1.2"/>`
      + `<text x="298" y="98" text-anchor="middle" font-size="9" fill="${highlight ? SP : M}">Add</text>`
      + '</svg>';
    const box = h('div', { class: 'schematic-box' });
    box.innerHTML = svg;
    return box;
  }

  function nowPlayingLine(st) {
    if (!st || !st.nowPlaying) return 'Nothing playing right now';
    const np = st.nowPlaying;
    const who = np.artist ? ` · ${np.artist}` : '';
    return `${np.playing ? 'Now playing' : 'Paused'}: ${np.track}${who}`;
  }

  // ======================= Spotify =======================
  // Steps as shipped:
  //   intro → 1 dashboard → 2 create app → 3 redirect address →
  //   4 the two values (checked with Spotify) → 5 sign in → waiting →
  //   connected (account + now playing) ; connected → disconnect →
  //   disconnected
  // A saved, already-verified app skips 1-4 (with a way back into them).
  function spotifyFlow(initial) {
    typed = {};
    const TOTAL = 5;
    const flow = {
      title: 'Spotify',
      isDirty,
      total: TOTAL,
      first: initial.connected ? 'connected' : 'intro',
      steps: {
        intro: {
          label: 'Spotify',
          title: 'Show your music on the desk',
          body: () => [
            'Your DeskHub shows what is playing on your Spotify account, with play, pause and skip from the board.',
            'Spotify asks each owner to make a small app of their own on its developer site. It takes a few steps on Spotify\'s site. This app walks you through them one at a time, and you only do it once.',
          ],
          action: {
            label: 'Connect Spotify',
            run: async (ctx) => ({ ok: true, go: ctx.status.appSaved ? 'sign-in' : 'dashboard' }),
          },
        },
        dashboard: {
          number: 1,
          label: 'Your Spotify app',
          title: 'Open the Spotify developer dashboard',
          body: () => [
            'This opens Spotify\'s own site in your browser. Log in with the Spotify account you want on the desk, and accept the developer terms if it asks.',
            'If Spotify is already open in your browser, just continue.',
          ],
          action: {
            label: 'Open the dashboard',
            run: async () => {
              await api.openSpotifyDashboard();
              return { ok: true, text: 'Opened developer.spotify.com in your browser' };
            },
          },
          then: 'create',
          // (1.4.0: "It is already open" is no longer a control; the
          // body says to just continue. Design pass C6.)
          cta: 'Continue',
        },
        create: {
          number: 2,
          label: 'Your Spotify app',
          title: 'Create an app',
          body: () => [
            'On the dashboard, choose Create app.',
            'Any name and description will do, for example "DeskHub". Leave this window open; the next step has the one address Spotify needs.',
          ],
          view: () => schematic(false),
          cta: 'Next',
          then: 'redirect',
        },
        redirect: {
          number: 3,
          label: 'Your Spotify app',
          title: 'Add this redirect address',
          body: () => [
            'In the same form, tap Copy here, paste it into the box called Redirect URIs on Spotify, and choose Add. It has to match exactly, so do not type it.',
          ],
          view: (ctx, ui) => h('div', { class: 'step-extra' }, [
            schematic(true),
            valueBox(ctx.status.redirectUri, ui),
            h('p', { class: 'step-note', text: 'Then tick the agreement box at the bottom and choose Save. Spotify does not ask which APIs you plan to use on this form.' }),
          ]),
          cta: 'Added and saved',
          then: 'values',
        },
        values: {
          number: 4,
          label: 'Your Spotify app',
          title: 'Copy two values from your new app',
          body: () => [
            'Your app\'s page is open on Spotify. Choose Settings there: copy the Client ID, then choose View client secret and copy that too.',
          ],
          fields: true,
          view: (ctx) => h('div', { class: 'step-extra fields' }, [
            field('sp-id', 'Client ID, from your app\'s settings page', { invalid: ctx.pairRefused }),
            field('sp-secret', 'Client secret, from the same page', { secret: true, invalid: ctx.pairRefused }),
          ]),
          action: {
            label: 'Check with Spotify',
            busy: 'Asking Spotify whether this app exists',
            busyLabel: 'Checking',
            run: async (ctx) => {
              const r = await api.spotifySaveApp({ clientId: fieldValue('sp-id'), clientSecret: fieldValue('sp-secret') });
              if (!r.ok) {
                // Spotify checks the two values as a pair, so both boxes
                // are marked and the words say so (design pass C7). A
                // format problem with one value keeps its own wording.
                ctx.pairRefused = /did not accept/i.test(r.error || '');
                return {
                  ok: false,
                  text: ctx.pairRefused
                    ? 'Spotify did not accept these two values together. They are checked as a pair, so copy both again from the same app\'s settings page'
                    : r.error,
                };
              }
              ctx.pairRefused = false;
              typed = {};
              ctx.status = { ...ctx.status, appSaved: true };
              return { ok: true, text: 'Spotify accepted your app. It is saved on this computer' };
            },
          },
          then: 'sign-in',
        },
        'sign-in': {
          number: 5,
          label: 'Sign in',
          title: 'Sign in on Spotify\'s page',
          body: () => [
            'This opens Spotify\'s own sign-in page in your browser. Sign in and choose Agree to let DeskHub Companion see and control what is playing.',
            'Your password goes only to Spotify. This app keeps the resulting sign-in on this computer.',
          ],
          action: {
            label: 'Sign in with Spotify',
            run: async () => { await api.spotifyConnect(); return { ok: true, go: 'waiting' }; },
          },
          secondary: [{
            label: 'Use a different Spotify app',
            when: (ctx) => ctx.status.appSaved,
            go: 'dashboard',
          }],
        },
        waiting: {
          number: 5,
          label: 'Sign in',
          title: 'Finish on the Spotify page',
          body: () => ['Agree on the page that just opened in your browser. This screen moves on by itself when Spotify sends you back.'],
          enter: (ctx, ui) => {
            const started = Date.now();
            ui.result('wait', 'Waiting for Spotify to send you back');
            const check = async () => {
              const st = await api.spotifyStatus();
              ctx.status = st;
              if (st.connected && st.signIn.state !== 'error') { ui.go('connected'); return; }
              if (st.signIn.state === 'error') {
                ui.result('bad', st.signIn.error);
                return;
              }
              const s = Math.round((Date.now() - started) / 1000);
              // After a minute, say what usually went wrong (C3), and the
              // one action that fixes it is the primary.
              const late = s >= 60;
              if (late !== Boolean(ctx.late)) { ctx.late = late; ui.setReady(late); }
              ui.result('wait', late
                ? `Still waiting · ${elapsed(s)}. The Spotify page may be behind other windows`
                : `Waiting for Spotify to send you back · ${elapsed(s)}`);
            };
            ctx.late = false;
            ui.setReady(false);
            ui.every(1000, check);
          },
          // The first minute: no primary, a text button to reopen the
          // page. After a minute, reopening it becomes the primary (C3).
          waiting: true,
          action: {
            label: 'Open the sign-in page again',
            run: async () => { await api.spotifyConnect(); return { ok: true, text: 'Opened the Spotify sign-in page again' }; },
          },
          secondary: [{
            label: 'Open the sign-in page again',
            when: (ctx) => !ctx.late,
            go: async (ui) => { await api.spotifyConnect(); ui.result('ok', 'Opened the Spotify sign-in page again'); },
          }],
        },
        connected: {
          label: 'Spotify',
          title: (ctx) => (ctx.status.account ? `Connected as ${ctx.status.account}` : 'Spotify is connected'),
          body: () => [],
          view: (ctx) => h('div', { class: 'step-extra' }, [
            h('div', { class: 'now-line', text: nowPlayingLine(ctx.status) }),
            h('p', { class: 'step-note', text: 'The desk display shows the same within a few seconds.' }),
          ]),
          enter: (ctx, ui) => {
            const refresh = async () => { ctx.status = await api.spotifyStatus(); ui.rerender(); };
            refresh();
            ui.every(3000, refresh);
          },
          final: true,
          back: false,
          secondary: [{ label: 'Disconnect', go: 'disconnect', danger: true }],
        },
        disconnect: {
          label: 'Disconnect',
          title: 'Disconnect Spotify from this computer',
          body: () => [
            'DeskHub Companion forgets its Spotify sign-in, and the desk display\'s music tab goes back to not connected.',
            'Your Spotify app stays on the developer site, so connecting again later skips straight to signing in.',
          ],
          action: {
            label: 'Disconnect Spotify',
            destructive: true,
            busy: 'Removing the sign-in from this computer',
            run: async () => {
              const r = await api.spotifyDisconnect();
              return r.ok ? { ok: true, go: 'disconnected' } : { ok: false, text: r.error };
            },
          },
        },
        disconnected: {
          label: 'Spotify',
          title: 'Spotify is disconnected',
          body: () => [
            'The sign-in is removed from this computer.',
            'To remove DeskHub from your Spotify account too, delete the app on developer.spotify.com.',
          ],
          final: true,
          back: false,
          secondary: [{ label: 'Connect again', go: 'sign-in' }],
        },
      },
    };
    return flow;
  }

  // ======================= Board pairing =======================
  // Steps as shipped:
  //   (mirroring: stop mirroring first) → 1 this computer is announcing →
  //   2 waiting for the board's first poll → you are the host now
  function boardFlow(snap) {
    const mirroring = Boolean(snap.settings.mirrorHost);
    const discLine = (s) => {
      const d = s.discovery || {};
      if (!s.feed.listening) return ['bad', `This app could not open its port: ${s.feed.error || 'unknown error'}`];
      if (d.status === 'ok') return ['ok', 'This computer can be found on your Wi-Fi'];
      if (d.status === 'problem') return ['bad', 'This app is not visible on this network yet. Your board cannot find it until that changes'];
      return ['wait', 'Checking that this computer can be found on your Wi-Fi'];
    };
    const boardLine = (s) => {
      const b = (s.host && s.host.board) || {};
      if (b.connected) return ['ok', `Your board asked for its tabs ${secondsAgo(b.lastSeenAt)}`];
      if (b.seen) return ['wait', `A board was here ${secondsAgo(b.lastSeenAt)}, waiting for it to ask again`];
      return ['wait', 'No board has asked yet'];
    };
    return {
      title: 'Your board',
      total: 2,
      first: mirroring ? 'stop-mirror' : 'intro',
      steps: {
        'stop-mirror': {
          label: 'Your board',
          title: 'This app is mirroring another host',
          body: (ctx) => [
            `It is showing ${ctx.snap.settings.mirrorLabel || ctx.snap.settings.mirrorHost} right now. To be your board's host, stop mirroring first.`,
          ],
          action: {
            label: 'Stop mirroring',
            destructive: true,
            busy: 'Turning mirroring off and checking it saved',
            run: async () => {
              const r = await api.mirrorDisconnectGuided();
              return r.ok ? { ok: true, go: 'announce' } : { ok: false, text: r.text };
            },
          },
        },
        intro: {
          label: 'Your board',
          title: 'Your DeskHub finds this app by itself',
          body: () => [
            'Your board and this app find each other on your Wi-Fi by themselves. There is no address to type on either side.',
          ],
          cta: 'Start',
          then: 'announce',
        },
        announce: {
          number: 1,
          label: 'This computer',
          title: (ctx) => (problem(ctx.snap) ? 'Your board cannot find this computer yet' : 'This computer is ready for your board'),
          body: () => ['The app checks by itself that your board will be able to find it.'],
          // On a problem (C2): plain checklist, Check again as the
          // primary, Continue demoted to a text button. When the check
          // passes the step moves on by itself.
          view: (ctx) => (problem(ctx.snap) ? checklist() : null),
          enter: (ctx, ui) => {
            ctx.wasProblem = problem(ctx.snap);
            const [t, x] = discLine(ctx.snap); ui.result(t, x);
          },
          onSnap: (ctx, ui) => {
            const now = problem(ctx.snap);
            const ok = (ctx.snap.discovery || {}).status === 'ok';
            if (ctx.wasProblem && ok) { ui.go('board'); return; }
            ctx.wasProblem = ctx.wasProblem || now;
            const [t, x] = discLine(ctx.snap); ui.result(t, x);
          },
          action: {
            label: (ctx) => (problem(ctx.snap) ? 'Check again' : 'Continue'),
            busyLabel: 'Checking',
            run: async (ctx) => {
              if (!problem(ctx.snap)) return { ok: true, go: 'board' };
              await api.discoveryRecheck();
              return { ok: true, text: '' };
            },
          },
          secondary: [{ label: 'Continue anyway', go: 'board', when: (ctx) => problem(ctx.snap) }],
        },
        board: {
          number: 2,
          label: 'Your board',
          title: 'Turn your DeskHub on',
          body: () => ['Keep it on the same Wi-Fi as this computer. When it asks this app for its tabs, this screen moves on by itself.'],
          // No button while waiting (C3): the banner counts up, and after
          // a minute it offers what to check.
          view: (ctx) => (ctx.showChecklist ? checklist('This screen moves on by itself when the board asks for its tabs.') : null),
          enter: (ctx, ui) => {
            const [t] = boardLine(ctx.snap);
            if (t === 'ok') { ui.go('hosting'); return; }
            ctx.waitStarted = Date.now();
            ctx.showChecklist = false;
            ui.setReady(false); // the board moves this step on, not a click
            const tick = () => {
              const [t2, x2] = boardLine(ctx.snap);
              if (t2 === 'ok') { ui.go('hosting'); return; }
              const s = Math.round((Date.now() - ctx.waitStarted) / 1000);
              ctx.late = s >= 60;
              ui.result('wait', b2(ctx.snap) ? `${x2} · ${elapsed(s)}` : `Waiting for your board · ${elapsed(s)}`);
            };
            tick();
            ui.every(1000, tick);
          },
          onSnap: (ctx, ui) => {
            const [t] = boardLine(ctx.snap);
            if (t === 'ok') ui.go('hosting');
          },
          waiting: true,
          secondary: [{
            label: 'What to check',
            note: 'Still nothing? Check the board is on and on the same Wi-Fi.',
            when: (ctx) => ctx.late && !ctx.showChecklist,
            go: (ui) => { ui.ctx.showChecklist = true; ui.rerender(); },
          }],
          then: 'hosting',
        },
        hosting: {
          label: 'Your board',
          title: 'You are the host now',
          body: () => [],
          view: (ctx) => h('div', { class: 'step-extra' }, [
            h('div', { class: 'now-line', text: boardLine(ctx.snap)[1] }),
            h('p', { class: 'step-note', text: 'Your board gets its companion, weather, calendar, photos and music from this app.' }),
          ]),
          onSnap: (ctx, ui) => ui.rerender(),
          final: true,
          back: false,
        },
      },
    };
  }

  // ======================= Mirror another host =======================
  // Steps as shipped:
  //   intro → 1 find a host (the app searches; pick one) → 2 connect
  //   (first poll shown) → mirroring
  //   advanced fallback: find → enter an address → connect
  //   mirroring → stop mirroring → you are the host now (saved, checked)
  function mirrorFlow(snap) {
    typed = {};
    const mirroring = Boolean(snap.settings.mirrorHost);
    return {
      title: 'Mirror another host',
      isDirty,
      total: 2,
      first: mirroring ? 'mirroring' : 'intro',
      steps: {
        intro: {
          label: 'Mirror another host',
          title: 'Watch another computer\'s DeskHub from here',
          body: () => [
            'Use this when another computer is your board\'s host and you want to see its companion on this one.',
            'Normally this app is the host itself, and you do not need this.',
          ],
          action: { label: 'Look for hosts', run: async () => ({ ok: true, go: 'find' }) },
        },
        find: {
          number: 1,
          label: 'Find a host',
          title: 'Hosts on this network',
          body: () => [],
          view: (ctx, ui) => {
            const list = ctx.found || [];
            if (!list.length) return h('div', { class: 'step-extra' });
            // Name only (design pass A5): no address, port or version.
            return pickList(list.map((x) => ({ name: x.label })), ctx.pick, (i) => { ctx.pick = i; ui.setReady(true); });
          },
          enter: async (ctx, ui) => {
            ctx.found = []; ctx.pick = null; ctx.searched = false;
            ui.setReady(false);
            ui.result('wait', 'Looking for DeskHub hosts on this network');
            const r = await api.discoverHosts();
            ctx.found = r.hosts || [];
            ctx.searched = true;
            if (r.error) { ui.result('bad', r.error); return; }
            if (!ctx.found.length) {
              ui.result('bad', 'No DeskHub hosts answered on this network. Hosts that announce themselves are other computers running DeskHub Companion');
              ui.setReady(true); // the primary becomes "Search again"
              return;
            }
            ui.result('ok', ctx.found.length === 1 ? 'Found 1 host. Pick it to connect' : `Found ${ctx.found.length} hosts. Pick one to connect`);
          },
          action: {
            label: (ctx) => (ctx.searched && !(ctx.found || []).length ? 'Search again' : 'Connect'),
            run: async (ctx, ui) => {
              if (!ctx.found || !ctx.found.length) { ui.go('find'); return null; }
              if (ctx.pick === null) return { ok: false, text: 'Pick a host first' };
              const x = ctx.found[ctx.pick];
              ctx.target = { host: x.address, port: x.port, label: x.label };
              return { ok: true, go: 'connect' };
            },
          },
          secondary: [{ label: 'Enter an address', note: 'Not listed?', go: 'manual' }],
        },
        manual: {
          label: 'Advanced',
          fields: true,
          title: 'Enter a host address',
          body: () => ['For a host that does not announce itself, such as the DeskHub server program. You need its address and port from whoever set it up.'],
          view: () => h('div', { class: 'step-extra fields' }, [
            field('mh-host', 'Host name or address'),
            field('mh-port', 'Port', { value: '8780' }),
          ]),
          action: {
            label: 'Connect',
            run: async (ctx) => {
              const host = fieldValue('mh-host').trim();
              if (!host) return { ok: false, text: 'Enter the host\'s name or address first' };
              ctx.target = { host, port: Number(fieldValue('mh-port')) || 8780, label: host };
              return { ok: true, go: 'connect' };
            },
          },
        },
        connect: {
          number: 2,
          label: 'Connect',
          title: (ctx) => (ctx.failed ? `Could not connect to ${ctx.target.label}` : `Connecting to ${ctx.target.label}`),
          body: () => ['The app asks the host for its current state, the same request the board makes.'],
          enter: async (ctx, ui) => {
            ctx.failed = false;
            ui.setReady(false);
            ui.result('wait', `Asking ${ctx.target.host}:${ctx.target.port} for its state`);
            const r = await api.mirrorConnectGuided({ host: ctx.target.host, port: ctx.target.port, label: ctx.target.label });
            if (r.ok) { ctx.firstPollAt = r.firstPollAt; ui.go('mirroring'); return; }
            ctx.failed = true;
            ui.result('bad', `${r.text}. Nothing was saved; this app is still the host`);
            ui.setReady(true);
          },
          action: { label: 'Try again', run: async (_ctx, ui) => { ui.go('connect'); return null; } },
        },
        mirroring: {
          label: 'Mirror another host',
          title: (ctx) => `Mirroring ${(ctx.target && ctx.target.label) || ctx.snap.settings.mirrorLabel || ctx.snap.settings.mirrorHost}`,
          body: () => [],
          view: (ctx) => {
            const m = ctx.snap.mirror || {};
            const c = m.companion;
            const name = (ctx.target && ctx.target.label) || ctx.snap.settings.mirrorLabel || ctx.snap.settings.mirrorHost;
            // No polling times (design pass A5): what it shows, and a
            // plain line only when it stopped answering.
            return h('div', { class: 'step-extra' }, [
              h('div', { class: 'now-line', text: c ? `Its companion is ${STATE_WORDS[c.state] || c.state}${c.detail ? ` · ${c.detail}` : ''}` : 'Waiting for its first answer' }),
              h('p', { class: 'step-note', text: m.status === 'unreachable' ? `${name} is not answering right now` : `Showing ${name}'s companion here` }),
            ]);
          },
          onSnap: (ctx, ui) => ui.rerender(),
          final: true,
          back: false,
          secondary: [{ label: 'Stop mirroring', go: 'stop', danger: true }],
        },
        stop: {
          label: 'Stop mirroring',
          title: 'Stop mirroring and be the host again',
          body: (ctx) => [`This app stops showing ${(ctx.target && ctx.target.label) || ctx.snap.settings.mirrorLabel || ctx.snap.settings.mirrorHost || 'the other computer'} and goes back to being the host for your board.`],
          action: {
            label: 'Stop mirroring',
            destructive: true,
            busy: 'Turning mirroring off and checking it saved',
            run: async () => {
              const r = await api.mirrorDisconnectGuided();
              return r.ok ? { ok: true, go: 'host-again' } : { ok: false, text: r.text };
            },
          },
        },
        'host-again': {
          label: 'Mirror another host',
          title: 'Mirroring is off',
          body: () => [
            'Mirroring is off, and it stays off when the app restarts. This app is the host for your board again.',
          ],
          final: true,
          back: false,
        },
      },
    };
  }

  // A short date for the calendar summary: "Fri 19 Dec, 09:30".
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function shortWhen(ms) {
    const d = new Date(ms);
    return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // What a passing calendar test found, in words.
  function calendarFound(r) {
    const parts = [`${plural(r.total, 'event', 'events')} in this calendar`];
    parts.push(r.upcoming ? `${r.upcoming} in the next ${r.days} days` : `none in the next ${r.days} days`);
    return parts.join(', ');
  }

  // ======================= Calendar (v1.3.1) =======================
  // Steps as shipped:
  //   intro → 1 copy the address (where to find it) → 2 paste and test
  //   → connected (name, events found, next event) ; connected →
  //   replace (back to 2) | remove → removed
  // The test runs in the main process (core/calcheck.js) and the address
  // saves only when it passes. A failed test saves nothing, says why,
  // and the one action becomes "Test again". There is no "save anyway".
  function calendarFlow(initial) {
    typed = {};
    const st = initial || {};
    return {
      title: 'Calendar',
      isDirty,
      total: 2,
      first: st.connected ? 'connected' : 'intro',
      steps: {
        intro: {
          label: 'Calendar',
          title: 'Show your calendar on the desk',
          body: () => [
            'Your calendar app can share a private address for your calendar. This app reads it to show what is coming up on your board.',
            'The app tests the address before it saves it.',
          ],
          action: { label: 'Add a calendar', run: async () => ({ ok: true, go: 'where' }) },
        },
        where: {
          number: 1,
          label: 'Find the address',
          title: 'Copy your calendar\'s sharing address',
          body: () => [],
          // One row per calendar app: its name, then the instruction, and
          // the same privacy sentence on every row (design pass E4).
          view: () => h('div', { class: 'step-extra' }, [
            h('ul', { class: 'where-list' }, [
              ['Google Calendar', 'Settings, pick the calendar, then copy "Secret address in iCal format".', 'Keep this address private: anyone who has it can see the calendar.'],
              ['Apple Calendar', 'On iCloud.com, share the calendar as a public calendar and copy the link.', 'Apple\'s link can be seen by anyone who has it.'],
              ['Outlook', 'Settings, Calendar, Shared calendars: publish it and copy the ICS link.', 'Anyone who has this link can see the calendar.'],
            ].map(([name, how, privacy]) => h('li', {}, [
              h('span', { class: 'where-name', text: name }),
              h('span', { class: 'where-how', text: how }),
              h('span', { class: 'where-privacy', text: privacy }),
            ]))),
          ]),
          cta: 'I have copied it',
          then: 'paste',
        },
        paste: {
          number: 2,
          label: 'Test the address',
          // After a failed test the heading says so, like the board's
          // setup page ("That didn't work"); the result line says why.
          fields: true,
          title: (ctx) => (ctx.calFailed ? 'That address did not work' : 'Paste it here'),
          body: () => ['The app opens the address and reads the calendar. Nothing is saved unless it works.'],
          view: (_ctx, ui) => h('div', { class: 'step-extra fields' }, [
            field('cal-url', 'Calendar address', { placeholder: 'https:// or webcal://' }),
            h('button', {
              type: 'button', class: 'btn-secondary paste-btn', text: 'Paste',
              on: {
                click: async () => {
                  const t = await api.pasteText();
                  typed['cal-url'] = String(t || '').trim();
                  ui.rerender();
                },
              },
            }),
          ]),
          action: {
            label: (ctx) => (ctx.calFailed ? 'Test again' : 'Test this calendar'),
            busy: 'Opening the address and reading the calendar',
            busyLabel: 'Testing',
            run: async (ctx) => {
              const address = fieldValue('cal-url').trim();
              if (!address) return { ok: false, text: 'Paste the address first' };
              const r = await api.calendarConnect(address);
              if (!r.ok) {
                ctx.calFailed = true;
                return { ok: false, text: `${r.text}. Nothing was saved` };
              }
              ctx.calFailed = false;
              ctx.found = r;
              return { ok: true, go: 'connected' };
            },
          },
        },
        connected: {
          label: 'Calendar',
          title: (ctx) => `Connected to ${(ctx.found && ctx.found.name) || st.name || 'your calendar'}`,
          body: () => [],
          view: (ctx) => {
            // Just tested (ctx.found) or re-tested on opening (st.live).
            const r = ctx.found || st.live || {};
            const kids = [];
            if (r.ok) {
              kids.push(h('div', { class: 'now-line', text: calendarFound(r) }));
              kids.push(h('p', { class: 'step-note', text: r.next ? `Next: ${r.next.title} · ${shortWhen(r.next.startMs)}` : 'Nothing coming up yet' }));
            } else if (r.text) {
              kids.push(h('p', { class: 'step-note', text: `Saved, but reading it just now failed: ${r.text}. The board keeps the last good copy` }));
            }
            return h('div', { class: 'step-extra' }, kids);
          },
          enter: (ctx, ui) => {
            if (ctx.found) ui.result('ok', 'The calendar passed the test and is saved on this computer');
          },
          final: true,
          back: false,
          secondary: [
            { label: 'Use another calendar', go: (ui) => { typed = {}; ui.go('paste'); } },
            { label: 'Remove this calendar', go: 'remove', danger: true },
          ],
        },
        remove: {
          label: 'Calendar',
          title: 'Remove this calendar',
          body: () => ['The board stops showing its events. The calendar itself is not changed.'],
          action: {
            label: 'Remove this calendar',
            destructive: true,
            busyLabel: 'Removing',
            run: async () => {
              const r = await api.calendarRemove();
              return r.ok ? { ok: true, go: 'removed' } : { ok: false, text: r.text };
            },
          },
        },
        removed: {
          label: 'Calendar',
          title: 'The calendar is removed',
          body: () => ['Its address is gone from this computer\'s settings.'],
          final: true,
          back: false,
          secondary: [{ label: 'Add a calendar', go: (ui) => { typed = {}; ui.go('where'); } }],
        },
      },
    };
  }

  // ======================= Weather place (v1.3.1) =======================
  // Steps as shipped:
  //   1 type a town or city → 2 pick it from what the lookup found →
  //   set (the place's name) ; set → change (back to 1) | remove →
  //   removed
  // The lookup and the coordinates stay in the main process
  // (core/places.js, core/guided.js PlacePicker): this screen gets names
  // and sends back which one was picked. No numbers are typed or shown.
  function weatherFlow(current) {
    typed = {};
    const w = current || {};
    const isSet = w.latitude !== null && w.latitude !== undefined;
    return {
      title: 'Weather',
      isDirty,
      total: 2,
      first: isSet ? 'set' : 'search',
      steps: {
        search: {
          number: 1,
          label: 'Your place',
          title: 'Where is your desk',
          body: () => ['Type the name of your town or city. The app looks it up and shows what it finds.'],
          fields: true,
          view: () => h('div', { class: 'step-extra fields' }, [field('wx-name', 'Town or city')]),
          action: {
            label: 'Look it up',
            busyLabel: 'Looking up',
            run: async (ctx) => {
              const name = fieldValue('wx-name').trim();
              if (!name) return { ok: false, text: 'Type a town or city first' };
              const r = await api.searchPlaces(name);
              if (!r.ok) return { ok: false, text: r.text };
              if (!r.places.length) {
                return { ok: false, text: `No place called ${name} was found. Check the spelling, or try a nearby larger town` };
              }
              ctx.places = r.places; ctx.query = name; ctx.pick = null;
              return { ok: true, go: 'pick' };
            },
          },
        },
        pick: {
          number: 2,
          label: 'Pick it',
          title: 'Which one is yours',
          body: () => [],
          view: (ctx, ui) => {
            const list = ctx.places || [];
            // Same name and region twice: show the smaller area to tell them apart.
            const key = (p) => `${p.name}|${p.region}`;
            const dup = new Set(list.map(key).filter((k, i, a) => a.indexOf(k) !== i));
            return pickList(list.map((p) => ({
              name: p.name,
              meta: [dup.has(key(p)) ? p.area : '', p.region].filter(Boolean).join(', '),
            })), ctx.pick, (i) => { ctx.pick = i; ui.setReady(true); });
          },
          enter: (ctx, ui) => {
            ui.setReady(ctx.pick !== null && ctx.pick !== undefined);
            const n = (ctx.places || []).length;
            ui.result('ok', n === 1 ? `Found 1 place called ${ctx.query}. Pick it to use it` : `Found ${n} places called ${ctx.query}. Pick yours`);
          },
          action: {
            label: 'Use this place',
            busyLabel: 'Saving',
            run: async (ctx) => {
              if (ctx.pick === null || ctx.pick === undefined) return { ok: false, text: 'Pick a place first' };
              const r = await api.pickPlace(ctx.places[ctx.pick].id);
              if (!r.ok) return { ok: false, text: r.text };
              ctx.saved = r.place;
              return { ok: true, go: 'set' };
            },
          },
          secondary: [{ label: 'Search again', go: 'search' }],
        },
        set: {
          label: 'Weather',
          title: (ctx) => `Weather for ${(ctx.saved && ctx.saved.name) || w.location || 'your place'}`,
          body: (ctx) => {
            const region = (ctx.saved && ctx.saved.region) || (!ctx.saved && w.region) || '';
            return [region ? `${region}. The board's weather card uses this place.` : 'The board\'s weather card uses this place.'];
          },
          enter: (ctx, ui) => { if (ctx.saved) ui.result('ok', 'Saved on this computer'); },
          final: true,
          back: false,
          secondary: [
            { label: 'Pick a different place', go: (ui) => { typed = {}; ui.go('search'); } },
            { label: 'Remove this place', go: 'remove', danger: true },
          ],
        },
        remove: {
          label: 'Weather',
          title: 'Remove your place',
          body: () => ['The board\'s weather card goes blank until a place is picked again.'],
          action: {
            label: 'Remove this place',
            destructive: true,
            busyLabel: 'Removing',
            run: async () => {
              const r = await api.removePlace();
              return r.ok ? { ok: true, go: 'removed' } : { ok: false, text: r.text };
            },
          },
        },
        removed: {
          label: 'Weather',
          title: 'No place is set',
          body: () => ['The place is gone from this computer\'s settings.'],
          final: true,
          back: false,
          secondary: [{ label: 'Pick a place', go: (ui) => { typed = {}; ui.go('search'); } }],
        },
      },
    };
  }

  // ======================= Face settings (v1.4.0, 1A.5) =======================
  // One screen per face: its own setting, chosen from a list (never
  // typed), saved with one button. "Remove from your faces" sits on its
  // own row, red, and keeps at least one face.
  function faceFlow(faceId, snap) {
    const s = snap.settings;
    const f = s.faces || {};
    const mine = f.mine || [];
    const face = Faces.byId(faceId);
    const photos = (snap.glance && snap.glance.photos) || [];
    const choices = {
      companion: {
        title: 'Who sits at the desk',
        items: [['flux', 'Flux'], ['dip', 'Dip'], ['moon', 'Moon']],
        current: s.companion,
        save: (v) => api.updateSettings({ companion: v }),
      },
      today: {
        title: 'Which photo the Today face shows',
        items: [['', 'Each of your photos in turn'], ...photos.map((n) => [n, n.replace(/\.(jpe?g|png)$/i, '')])],
        current: f.todayPhoto || '',
        save: (v) => api.updateSettings({ faces: { todayPhoto: v } }),
      },
      photo: {
        title: 'How often the photo changes',
        items: [[60, 'Every minute'], [300, 'Every 5 minutes'], [900, 'Every 15 minutes'], [3600, 'Every hour']],
        current: (s.host.photos && s.host.photos.rotateSeconds) || 60,
        save: (v) => api.updateSettings({ host: { photos: { rotateSeconds: v } } }),
      },
      clock: {
        title: 'What sits beside the clock',
        items: [[true, 'Your companion'], [false, 'Nothing, just the clock']],
        current: f.clockCompanion !== false,
        save: (v) => api.updateSettings({ faces: { clockCompanion: v } }),
      },
    }[face.id];
    return {
      title: `${face.name} face`,
      first: 'settings',
      steps: {
        settings: {
          label: `${face.name} face`,
          title: choices.title,
          body: () => [face.line],
          view: (ctx, ui) => {
            if (ctx.pick === undefined) {
              const i = choices.items.findIndex(([v]) => v === choices.current);
              ctx.pick = i < 0 ? 0 : i;
            }
            return pickList(choices.items.map(([, name]) => ({ name })), ctx.pick, (i) => { ctx.pick = i; ui.rerender(); });
          },
          action: {
            label: 'Save',
            busyLabel: 'Saving',
            run: async (ctx) => {
              const r = await choices.save(choices.items[ctx.pick][0]);
              if (r && r.errors && r.errors.length) return { ok: false, text: r.errors[0] };
              return { ok: true, go: 'saved' };
            },
          },
          secondary: [
            {
              label: 'Add a photo',
              when: () => face.id === 'today' || face.id === 'photo',
              go: () => { if (window.openPhotoFlow) window.openPhotoFlow(); },
            },
            {
              label: 'Remove from your faces',
              danger: true,
              when: () => mine.includes(face.id) && mine.length > 1,
              go: async (ui) => {
                const rest = mine.filter((id) => id !== face.id);
                const upd = { mine: rest };
                if (f.current === face.id) upd.current = rest[0];
                await api.updateSettings({ faces: upd });
                ui.close();
              },
            },
          ],
        },
        saved: {
          label: `${face.name} face`,
          title: 'Saved',
          body: () => ['Your DeskHub uses it from now on.'],
          final: true,
          back: false,
        },
      },
    };
  }

  // ======================= Add a photo (v1.4.0, 1A.7) =======================
  // Steps as shipped: 1 pick a photo (the computer's own file picker)
  // → 2 frame it (drag to move, slider to zoom, in the board screen's
  // shape) → added. The crop is drawn on a canvas at the board's size
  // (800 x 480) and saved as a JPEG into the photos folder.
  const FRAME = { w: 800, h: 480 };
  function photoFlow() {
    return {
      title: 'Add a photo',
      total: 2,
      first: 'pick',
      steps: {
        pick: {
          number: 1,
          label: 'Pick a photo',
          title: 'Pick a photo from this computer',
          body: () => ['Next you frame it for your board\'s screen.'],
          action: {
            label: 'Choose a photo',
            busyLabel: 'Opening',
            run: async (ctx) => {
              const r = await api.photoPick();
              if (!r || r.canceled) return null;
              if (!r.ok) return { ok: false, text: r.text };
              ctx.img = { dataUrl: r.dataUrl, name: r.name };
              ctx.crop = null;
              return { ok: true, go: 'crop' };
            },
          },
        },
        crop: {
          number: 2,
          label: 'Frame it',
          title: 'Frame it for your board',
          body: () => ['Drag the photo to move it, and use the slider to zoom. What is inside the frame is what your board shows.'],
          view: (ctx, ui) => cropView(ctx, ui),
          action: {
            label: 'Save photo',
            busyLabel: 'Saving',
            run: async (ctx) => {
              const canvas = ctx.canvasEl;
              if (!canvas || !canvas.toDataURL) return { ok: false, text: 'The photo could not be drawn. Try again' };
              drawCrop(ctx); // full size, final
              const r = await api.photoSave(canvas.toDataURL('image/jpeg', 0.9), ctx.img.name);
              if (!r.ok) return { ok: false, text: r.text };
              ctx.savedName = r.name;
              return { ok: true, go: 'added' };
            },
          },
        },
        added: {
          label: 'Add a photo',
          title: 'Added to your photos',
          body: (ctx) => [`It joins the photo frame on your board${ctx.savedName ? `, as ${ctx.savedName.replace(/\.jpg$/, '')}` : ''}.`],
          final: true,
          back: false,
          secondary: [
            {
              label: 'Show it on the Today face',
              go: async (ui) => {
                await api.updateSettings({ faces: { todayPhoto: ui.ctx.savedName } });
                ui.result('ok', 'The Today face shows this photo');
              },
            },
            { label: 'Add another', go: 'pick' },
          ],
        },
      },
    };
  }

  // The crop screen: one canvas at the board's size (CSS scales it down),
  // a zoom slider, and drag to move. Redrawn on every change.
  function drawCrop(ctx) {
    const c = ctx.canvasEl;
    const im = ctx.imageEl;
    if (!c || !im || !c.getContext || !im.naturalWidth) return;
    const g = c.getContext('2d');
    const r = Crop.rect({ imgW: im.naturalWidth, imgH: im.naturalHeight, frameW: FRAME.w, frameH: FRAME.h, ...ctx.crop });
    g.fillStyle = '#000';
    g.fillRect(0, 0, FRAME.w, FRAME.h);
    g.drawImage(im, r.sx, r.sy, r.sw, r.sh, 0, 0, FRAME.w, FRAME.h);
  }
  function cropView(ctx, ui) {
    const canvas = h('canvas', { class: 'crop-canvas', width: String(FRAME.w), height: String(FRAME.h), 'aria-label': 'Your photo, framed for the board' });
    ctx.canvasEl = canvas;
    if (!ctx.crop) ctx.crop = { zoom: 1 };
    const zoom = h('input', {
      type: 'range', class: 'crop-zoom', min: '100', max: '400', step: '5',
      'aria-label': 'Zoom',
      on: { input: (e) => { ctx.crop = { ...ctx.crop, zoom: Number(e.target.value) / 100 }; drawCrop(ctx); } },
    });
    zoom.value = String(Math.round((ctx.crop.zoom || 1) * 100));
    // Drag to move (pointer events: mouse, pen and touch alike).
    let last = null;
    canvas.addEventListener('pointerdown', (e) => { last = { x: e.clientX, y: e.clientY }; if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', (e) => {
      if (!last || !ctx.imageEl) return;
      const im = ctx.imageEl;
      const state = { imgW: im.naturalWidth, imgH: im.naturalHeight, frameW: FRAME.w, frameH: FRAME.h, ...ctx.crop };
      const next = Crop.pan(state, e.clientX - last.x, e.clientY - last.y, canvas.clientWidth || FRAME.w);
      ctx.crop = { ...ctx.crop, cx: next.cx, cy: next.cy };
      last = { x: e.clientX, y: e.clientY };
      drawCrop(ctx);
    });
    const end = () => { last = null; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    if (typeof Image !== 'undefined' && ctx.img) {
      if (!ctx.imageEl || ctx.imageEl.dataset.src !== ctx.img.name) {
        const im = new Image();
        im.dataset.src = ctx.img.name;
        im.onload = () => drawCrop(ctx);
        im.src = ctx.img.dataUrl;
        ctx.imageEl = im;
      } else setTimeout(() => drawCrop(ctx), 0);
    }
    void ui;
    return h('div', { class: 'step-extra crop' }, [
      h('div', { class: 'crop-frame' }, [canvas]),
      h('label', { class: 'crop-zoom-row' }, [h('span', { class: 'field-label', text: 'Zoom' }), zoom]),
    ]);
  }

  return {
    spotifyFlow, boardFlow, mirrorFlow, calendarFlow, weatherFlow, faceFlow, photoFlow,
    nowPlayingLine, clock,
  };
})();
