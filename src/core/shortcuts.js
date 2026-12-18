'use strict';
// ---------------------------------------------------------------------------
// Shortcuts — a port of the pluginhost's shortcuts plugin
// (reference/pluginhost/plugins/shortcuts/plugin.py): big buttons that
// open the owner's apps and web pages ON THE COMPUTER RUNNING THIS APP.
//
// Safety shape, deliberately narrow (same as the reference):
//   * The shortcut list comes ONLY from this app's own settings,
//     written by the owner in this app's window. Nothing remote can add
//     a shortcut, and nothing is ever launched at startup or from
//     state().
//   * A launch happens only as the result of a deliberate "launch"
//     action call (a tap on the board), for an item already in the list.
//   * kind "url" targets must be http:// or https:// — no file://, no
//     shell tricks. kind "app" targets go to the OS opener as a single
//     argument, never through a shell.
//
// The one deliberate divergence from the pluginhost tab shape: the
// reference tab is type "cards" with no endpoint, so board taps can
// never launch anything. This app's board tab (boardTab()) is type
// "control" with the same cards PLUS an endpoint and buttons — the
// production host's control-tab vocabulary (see NOTES.md).
// ---------------------------------------------------------------------------

const { spawn } = require('child_process');
const { fit } = require('./util');

const MAX_CARDS = 6;

// The settings sanitizer, mirroring the plugin's _items(): an entry
// counts only with a name and a target; kind defaults to "url".
function validItems(items) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (it && typeof it === 'object' && it.name && it.target) {
      out.push({
        name: String(it.name),
        kind: String(it.kind ?? 'url'),
        target: String(it.target),
      });
    }
  }
  return out;
}

// 'Name | app|url | target' per line -> {items, bad} (bad = line count).
// The only way shortcuts enter settings as text: typed by the owner
// into this app on their own machine.
function parseShortcutsText(text) {
  const items = [];
  let bad = 0;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('|').map((p) => p.trim());
    if (parts.length !== 3 || !parts[0] || !parts[2]
        || !['app', 'url'].includes(parts[1])) {
      bad += 1;
      continue;
    }
    items.push({ name: parts[0], kind: parts[1], target: parts[2] });
  }
  return { items, bad };
}

// The single launch code path per OS.
function openerCommand(target, platform) {
  if (platform.startsWith('win')) return ['cmd', '/c', 'start', '', target];
  if (platform === 'darwin') return ['open', target];
  return ['xdg-open', target];
}

// Fire-and-forget spawn of the OS opener. Kept as one tiny function so
// tests can stand in for it — tests must never open real apps.
function defaultRun(cmd) {
  const child = spawn(cmd[0], cmd.slice(1), {
    detached: true, stdio: 'ignore', shell: false,
  });
  child.unref();
}

// deps: { items, run (cmd array) -> void, platform }
function createShortcuts(deps) {
  const run = deps.run || defaultRun;
  const platform = deps.platform || process.platform;
  const items = () => validItems(deps.items);

  function launch(item) {
    const { kind, target } = item;
    if (kind === 'url') {
      if (!target.toLowerCase().startsWith('http://')
          && !target.toLowerCase().startsWith('https://')) {
        return {
          ok: false,
          error: 'web shortcuts must start with http:// or https://',
        };
      }
    } else if (kind !== 'app') {
      return { ok: false, error: `unknown kind: ${kind}` };
    }
    run(openerCommand(target, platform));
    return { ok: true, launched: item.name };
  }

  function state() {
    const list = items();
    if (!list.length) {
      return {
        id: 'shortcuts', title: 'Shortcuts', type: 'cards',
        cards: [{ label: 'SHORTCUTS', value: 'None yet', sub: 'add them in setup' }],
      };
    }
    const cards = list.slice(0, MAX_CARDS).map((it) => ({
      label: fit(it.name.toUpperCase(), 20),
      value: fit(it.name, 26),
      sub: it.kind === 'app' ? 'app' : 'web page',
    }));
    return { id: 'shortcuts', title: 'Shortcuts', type: 'cards', cards };
  }

  // The board-facing tab: the state() cards on a control surface, so a
  // tap on the board can actually launch (see the header note).
  function boardTab() {
    const tab = state();
    const list = items();
    return {
      ...tab,
      type: 'control',
      endpoint: '/plugin/shortcuts/board',
      buttons: list.slice(0, MAX_CARDS).map((it, i) => ({
        label: fit(it.name, 18),
        action: `launch:${i}`,
      })),
    };
  }

  function action(name, args) {
    if (name !== 'launch') return { ok: false, error: `unknown action: ${name}` };
    const list = items();
    let item = null;
    if (args && typeof args === 'object' && 'index' in args) {
      const n = Number(args.index);
      item = Number.isInteger(n) ? (list[n] ?? null) : null;
      // Python's int() truncates a float index; mirror that.
      if (item === null && Number.isFinite(n)) item = list[Math.trunc(n)] ?? null;
    } else if (args && typeof args === 'object' && args.name) {
      item = list.find((it) => it.name === args.name) || null;
    }
    if (item === null) return { ok: false, error: 'no such shortcut' };
    try {
      return launch(item);
    } catch (e) {
      return { ok: false, error: `could not open: ${e.message}` };
    }
  }

  return { state, boardTab, action, count: () => items().length };
}

module.exports = { createShortcuts, parseShortcutsText, validItems, openerCommand };
