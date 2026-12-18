'use strict';
// ---------------------------------------------------------------------------
// Agent presence (v1.4.0, wish list 2.5; contract of record in NOTES.md
// "Agent presence contract", approved 2026-12-17).
//
// AI agents on this computer or the LAN post their status to the app's
// existing host port:
//   POST /agent/presence   {"agent": "codex", "state": "working",
//                           "detail": "optional"}
// The app keeps the latest post per agent. An entry goes stale 10
// minutes after its last post and drops out. Live entries
//   - render as presence chips on the Companion home (NAME · STATE, in
//     the device's small caps, like the board and companion chips);
//   - ride the /state payload as an "agents" array, so the board
//     firmware can draw the same chips later (no board change here).
// Local network only, no auth changes, nothing leaves the machine.
//
// Inputs are short display words, cleaned here: agent and state are
// trimmed to 24 characters of letters, digits, space, dot, dash and
// underscore; detail to 40 characters. At most 8 agents are kept (the
// least recently heard is dropped), so a noisy poster cannot grow it.
// ---------------------------------------------------------------------------

const STALE_MS = 10 * 60 * 1000;
const MAX_AGENTS = 8;

function word(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max);
  return s || null;
}

class AgentPresence {
  constructor({ nowMs = () => Date.now(), onChange = () => {} } = {}) {
    this.nowMs = nowMs;
    this.onChange = onChange;
    this.byAgent = new Map(); // key (lowercased agent) -> entry
  }

  // A post from an agent. Returns { ok, entry } or { ok: false, error }.
  post(body) {
    const b = body && typeof body === 'object' ? body : {};
    const agent = word(b.agent, 24);
    const state = word(b.state, 24);
    if (!agent || !state) return { ok: false, error: 'agent and state are required short words' };
    const detail = b.detail === undefined || b.detail === null ? '' : (word(String(b.detail), 40) || '');
    const entry = { agent, state: state.toLowerCase(), detail, at: this.nowMs() };
    const key = agent.toLowerCase();
    this.byAgent.delete(key); // re-insert so Map order = most recent last
    this.byAgent.set(key, entry);
    while (this.byAgent.size > MAX_AGENTS) this.byAgent.delete(this.byAgent.keys().next().value);
    this.onChange();
    return { ok: true, entry };
  }

  // Live entries, most recently heard first; stale ones are dropped.
  live() {
    const now = this.nowMs();
    for (const [k, e] of this.byAgent) if (now - e.at >= STALE_MS) this.byAgent.delete(k);
    return [...this.byAgent.values()].reverse().map((e) => ({ ...e }));
  }

  // The /state "agents" array: the live entries, with the time of the
  // last post in epoch seconds (the payload's own time unit, like "ts").
  wire() {
    return this.live().map((e) => ({
      agent: e.agent, state: e.state, detail: e.detail, ts: Math.floor(e.at / 1000),
    }));
  }
}

module.exports = { AgentPresence, STALE_MS, MAX_AGENTS };
