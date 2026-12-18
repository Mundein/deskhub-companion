'use strict';
// ---------------------------------------------------------------------------
// Small helpers shared by the DeskHub host feature modules (src/core/
// weather.js, calendar.js, ...). They exist because those modules are ports
// of the Python pluginhost plugins, and Python's text/number rules differ
// from JavaScript's in two places that show up on the board:
//
//   fit()     — the plugins' _fit(): trim a string to n chars, ending with
//               "..." (with any trailing space before the dots removed).
//   pyRound() — Python's round(): round-half-to-EVEN ("banker's rounding").
//               JavaScript's Math.round() sends .5 up, which would make a
//               64.5-degree hour print as 65 where the reference prints 64.
// ---------------------------------------------------------------------------

function fit(s, n) {
  const str = String(s ?? '');
  if (str.length <= n) return str;
  return str.slice(0, Math.max(0, n - 3)).replace(/\s+$/, '') + '...';
}

function pyRound(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  // Exactly .5: Python rounds to the even neighbour.
  return f % 2 === 0 ? f : f + 1;
}

// Strict integer parse in Python's int() sense: "12" and "-3" parse,
// "2.5" and "abc" do not (returns the fallback instead of truncating).
function pyInt(v, fallback) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v !== 'string' || !/^[+-]?\d+$/.test(v.trim())) return fallback;
  return parseInt(v.trim(), 10);
}

module.exports = { fit, pyRound, pyInt };
