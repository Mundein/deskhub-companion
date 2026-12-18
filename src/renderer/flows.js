'use strict';
// ---------------------------------------------------------------------------
// Guided flows (v1.3.0; layout reworked in v1.4.0): the step-by-step pattern every connection in
// this app is built from. The rule it enforces (the "guided connections"
// ship gate):
//   - one action per screen, in order;
//   - the app does the work between steps and SHOWS what happened (the
//     result line) before asking for the next thing. Result text comes
//     from what the app actually observed, never from a timer pretending
//     to make progress;
//   - Back wherever a step can be revisited, and every flow ends on a
//     screen that names the end state.
//
// A flow is a plain object: { title, total, first, steps: { id: step } }.
// A step:
//   number    its place in the numbered part of the flow (omit for the
//             intro and end screens, which carry no number)
//   label     short name shown in the step label ("Your Spotify app")
//   title     the one-line heading (string, or fn(ctx) -> string)
//   body      fn(ctx) -> [string | Node]: what to do on this screen
//   view      fn(ctx, ui) -> Node: extra content (inputs, a value to
//             copy, a pick list)
//   enter     fn(ctx, ui): runs when the step is shown (start a search,
//             start watching for a sign-in)
//   onSnap    fn(ctx, ui): runs on each new window snapshot while shown
//   action    { label, busy, busyLabel, destructive,
//               run: async fn(ctx, ui) -> { ok, text, go } }
//             the step's one primary action (destructive: drawn red,
//             v1.4.0 design pass C8). On success the result line
//             shows `text` and the primary button turns into Continue
//             (to `then`), unless `go` names the next step directly.
//   then      the next step id after success, or for a step with no
//             action (string, or fn(ctx) -> id)
//   cta       label for a step whose primary is just "go on" (default
//             Continue)
//   secondary [{ label, go, danger, note }]: extra actions, each on its
//             own row above the action row (go: step id or fn(ui)).
//             danger: red text (Remove, Disconnect). note: drawn as a
//             small link under the result instead, after the note text
//             ("Not listed?" + "Enter an address").
//   back      false hides Back on this step
//   final     true: the primary is Done and closes the flow
//   waiting   true: while not ready, no primary button at all (the
//             result banner is the status; v1.4.0 design pass C3)
//   fields    true: the step has typed input; Close asks first when
//             the flow's isDirty() says something unsaved is typed
//
// Layout rule (v1.4.0, design pass C1/C6): the action row holds at most
// two controls, Back on the left and the primary on the right, so the
// primary is always in the same place and never clipped.
//
// ui (handed to step functions): result(tone, text), go(id), back(),
// every(ms, fn), rerender(), close(), setReady(bool).
// tone: 'ok' | 'bad' | 'wait' | 'info'.
//
// Rendering uses a small h() helper with only appendChild, textContent,
// className, setAttribute and addEventListener, so the same code runs
// in the window and in the test harness's fake DOM.
// ---------------------------------------------------------------------------

// `var`, not const: the window loads flows.js, connections.js and
// renderer.js as separate classic scripts, and they share these names
// through the global object.
var Flow = (() => {
  function h(tag, props = {}, kids = []) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'value' || k === 'type' || k === 'disabled' || k === 'placeholder') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of [].concat(kids)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.appendChild(typeof kid === 'string' ? h('span', { text: kid }) : kid);
    }
    return el;
  }

  function clear(el) {
    // Works for the real DOM and the fake one alike.
    el.innerHTML = '';
  }

  let active = null; // the one open flow, or null

  class Runner {
    constructor(def, ctx, mount, onClose) {
      this.def = def;
      this.ctx = ctx;
      this.mount = mount;
      this.onClose = onClose;
      this.history = [];
      this.timers = [];
      this.cur = null;
      this.go(def.first, { push: false });
    }

    step() { return this.def.steps[this.cur]; }

    // What a step function gets to work with.
    ui() {
      const self = this;
      return {
        result: (tone, text) => self.setResult(tone, text),
        go: (id) => self.go(id),
        back: () => self.back(),
        every: (ms, fn) => { self.timers.push(setInterval(fn, ms)); },
        rerender: () => self.render(),
        close: () => self.close(),
        setReady: (ready) => { self.ready = ready; self.render(); },
        ctx: self.ctx,
      };
    }

    stopTimers() {
      for (const t of this.timers) clearInterval(t);
      this.timers = [];
    }

    go(id, { push = true } = {}) {
      if (!this.def.steps[id]) throw new Error(`flow ${this.def.title}: no step "${id}"`);
      if (push && this.cur) this.history.push(this.cur);
      this.stopTimers();
      this.cur = id;
      this.gen = (this.gen || 0) + 1; // each entry to a step is a new generation
      this.done = false;
      this.busy = false;
      this.ready = true;
      this.confirmingClose = false;
      this.result = null;
      this.render();
      const s = this.step();
      if (s.enter) Promise.resolve(s.enter(this.ctx, this.ui())).catch((e) => this.setResult('bad', e.message));
    }

    back() {
      const prev = this.history.pop();
      if (prev) this.go(prev, { push: false });
    }

    close() {
      this.stopTimers();
      if (active === this) active = null;
      if (this.onClose) this.onClose();
    }

    setResult(tone, text) {
      this.result = text ? { tone, text } : null;
      this.render();
    }

    snapshot(snap) {
      this.ctx.snap = snap;
      const s = this.step();
      if (s && s.onSnap) s.onSnap(this.ctx, this.ui());
    }

    async runAction() {
      const s = this.step();
      if (this.busy) return;
      if (this.done || !s.action) {
        if (s.final) { this.close(); return; }
        const next = typeof s.then === 'function' ? s.then(this.ctx) : s.then;
        if (next) this.go(next);
        return;
      }
      this.busy = true;
      this.result = s.action.busy ? { tone: 'wait', text: s.action.busy } : null;
      this.render();
      const gen = this.gen;
      let r;
      try {
        r = await s.action.run(this.ctx, this.ui());
      } catch (e) {
        r = { ok: false, text: e.message };
      }
      // The action moved on (or re-entered this same step) while it ran:
      // the new step owns the screen now.
      if (this.gen !== gen) return;
      this.busy = false;
      if (!r) { this.render(); return; }
      if (r.ok && r.go) { this.go(r.go); return; }
      this.done = Boolean(r.ok) && Boolean(s.then);
      this.result = r.text ? { tone: r.ok ? 'ok' : 'bad', text: r.text } : null;
      this.render();
    }

    // Close asks once, inside the card, when the step holds typed input
    // that has not been saved (design pass C4). Returns true when the
    // flow may close now.
    requestClose() {
      const s = this.step();
      const dirty = s && s.fields && typeof this.def.isDirty === 'function' && this.def.isDirty();
      if (!dirty || this.confirmingClose) { this.close(); return true; }
      this.confirmingClose = true;
      this.render();
      return false;
    }

    render() {
      const s = this.step();
      const ctx = this.ctx;
      const ui = this.ui();
      const val = (v) => (typeof v === 'function' ? v(ctx) : v);
      clear(this.mount);

      // The small label above the heading only where it orients: "Step 2
      // of 5 · Your Spotify app", or a context word that is not just the
      // flow's own title again (design pass E5).
      let label = null;
      if (s.number) label = `Step ${s.number} of ${this.def.total} · ${s.label}`;
      else if (s.label && s.label !== this.def.title) label = s.label;
      const body = (s.body ? s.body(ctx) : []).map((b) => (typeof b === 'string'
        ? h('p', { class: 'step-text', text: b }) : b));

      let primaryLabel;
      if (s.final && (this.done || !s.action)) primaryLabel = 'Done';
      else if (this.busy) primaryLabel = (s.action && s.action.busyLabel) || 'Working';
      else if (this.done || !s.action) primaryLabel = s.cta || 'Continue';
      else primaryLabel = val(s.action.label);
      // A step that is only waiting for something outside (the board's
      // first poll) shows no button-shaped status at all (C3): the result
      // banner carries the state, and the primary appears when ready.
      const hidePrimary = s.waiting && !this.ready && !this.busy;
      const danger = s.action && val(s.action.destructive) && !this.done;
      const primary = hidePrimary ? null : h('button', {
        type: 'button', class: danger ? 'btn-primary btn-danger' : 'btn-primary', text: primaryLabel,
        disabled: this.busy || !this.ready,
        on: { click: () => this.runAction() },
      });
      const backBtn = s.back !== false && this.history.length
        ? h('button', { type: 'button', class: 'btn-text', text: 'Back', on: { click: () => this.back() } })
        : null;
      // Every action beyond Back and the primary gets its own row above
      // the action row (C1/C6): left-aligned, full hit height. A
      // secondary with `note` is a small link under the result banner
      // instead ("Not listed? Enter an address").
      const more = [];
      const notes = [];
      for (const x of (s.secondary || []).filter((y) => !y.when || y.when(ctx))) {
        const click = () => (typeof x.go === 'function' ? x.go(ui) : this.go(x.go));
        const btn = h('button', {
          type: 'button', class: x.danger ? 'btn-text btn-text-danger' : 'btn-text', text: val(x.label),
          on: { click },
        });
        if (x.note) notes.push(h('p', { class: 'step-link' }, [val(x.note), btn]));
        else more.push(btn);
      }

      const result = this.result
        ? h('div', { class: `result tone-${this.result.tone}`, role: 'status' }, [
          h('span', { class: 'result-dot' }),
          h('span', { class: 'result-text', text: this.result.text }),
        ])
        : null;

      const confirm = this.confirmingClose
        ? h('div', { class: 'close-confirm', role: 'alertdialog' }, [
          h('span', { class: 'close-confirm-text', text: 'Close without saving?' }),
          h('button', { type: 'button', class: 'btn-text', text: 'Keep going', on: { click: () => { this.confirmingClose = false; this.render(); } } }),
          h('button', { type: 'button', class: 'btn-secondary', text: 'Close', on: { click: () => this.close() } }),
        ])
        : null;

      this.mount.appendChild(h('section', { class: 'step', 'data-step': this.cur }, [
        confirm,
        label ? h('div', { class: 'step-label', text: label }) : null,
        h('h2', { class: 'step-title', text: val(s.title) }),
        h('div', { class: 'step-body' }, body),
        s.view ? s.view(ctx, ui) : null,
        result,
        ...notes,
        more.length ? h('div', { class: 'step-more' }, more) : null,
        h('div', { class: 'step-actions' }, [
          backBtn,
          h('span', { class: 'step-spacer' }),
          primary,
        ]),
      ]));
    }
  }

  // Open a flow in `mount` (the flow view's body). Closes any open one.
  function open(def, { mount, ctx = {}, onClose } = {}) {
    if (active) active.close();
    active = new Runner(def, ctx, mount, onClose);
    return active;
  }

  return {
    h,
    open,
    current: () => active,
    snapshot: (snap) => { if (active) active.snapshot(snap); },
    closeActive: () => { if (active) active.close(); },
    // The flow view's Close button: may ask first (see requestClose).
    requestClose: () => (active ? active.requestClose() : true),
  };
})();
