'use strict';
// ---------------------------------------------------------------------------
// The Market: the plugin catalog, moved into the app.
//
// On the pluginhost, the market was the host's catalog page: a
// catalog.json listing the plugins (id, name, version, description),
// each either installed or available to install, with enable/disable
// for the installed ones. The board no longer carries any of that —
// the catalog now lives here, as a view in this app.
//
// The port keeps the catalog data exactly (src/core/catalog.json is
// the pluginhost's catalog, unchanged) and reconciles it against what
// this app actually is: the five real features are built into the app
// rather than installable packages, so their market status is the
// honest app-side equivalent — Ready when set up, "Not set up yet"
// when not. The demo plugin (hello) was never part of the app and is
// labelled as such; there is no Install button for anything, because
// there is nothing here that installing would mean. Nothing in this
// module touches the board feed: the market is the owner's surface,
// not the board's.
// ---------------------------------------------------------------------------

const catalogData = require('./catalog.json');

// The catalog entries, in catalog order.
function catalog() {
  return Array.isArray(catalogData.plugins) ? catalogData.plugins : [];
}

// Feature ids that are built into this app (the DeskHost features).
const BUILT_IN = ['weather', 'calendar', 'photos', 'shortcuts', 'spotify'];

// Is a built-in feature set up, judged from the settings alone?
function isSetUp(id, settings) {
  const host = (settings && settings.host) || {};
  switch (id) {
    case 'weather': return host.weather && host.weather.latitude != null;
    case 'calendar': return Boolean(host.calendar && host.calendar.icsUrl);
    case 'photos': return true; // folder-based; nothing to configure
    case 'shortcuts': return Boolean(host.shortcuts && host.shortcuts.items
      && host.shortcuts.items.length > 0);
    case 'spotify': return Boolean(host.spotify && host.spotify.clientId);
    default: return false;
  }
}

// The market list for the window: every catalog entry with its
// app-side status in plain words.
function marketList(settings) {
  return catalog().map((e) => {
    const builtIn = BUILT_IN.includes(e.id);
    let status;
    if (!builtIn) status = 'Not part of this app';
    else status = isSetUp(e.id, settings) ? 'Ready' : 'Not set up yet';
    return {
      id: e.id,
      name: e.name || e.id,
      version: e.version || '',
      description: e.description || '',
      builtIn,
      status,
    };
  });
}

module.exports = { catalog, marketList, BUILT_IN };
