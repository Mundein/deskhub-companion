'use strict';
// ---------------------------------------------------------------------------
// Photos — a port of the pluginhost's photos plugin
// (reference/pluginhost/plugins/photos/plugin.py): the owner's own
// pictures, served from a folder on this machine.
//
// "Showing now" rotates on a clock (config rotateSeconds, default 60):
// the index is the time bucket modulo the photo count, so every client
// agrees on the current picture with no shared state. The next/prev
// actions nudge an in-memory offset on top of the bucket.
//
// An empty (or missing) folder is a normal state, not an error: the tab
// says so in plain words and the picture routes answer 404.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { fit } = require('./util');

const EXTS = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

function extOf(name) {
  const i = name.lastIndexOf('.');
  // A leading-dot name (".jpg") has no suffix, matching Path.suffix.
  return i > 0 ? name.slice(i).toLowerCase() : '';
}

// deps: { dir (absolute photos folder), rotateSeconds, nowSec }
function createPhotos(deps) {
  const dir = deps.dir;
  const rotateSeconds = deps.rotateSeconds ?? 60;
  const nowSec = deps.nowSec || (() => Date.now() / 1000);
  let offset = 0; // next/prev nudges, on top of the time bucket

  function list() {
    let names;
    try {
      names = fs.readdirSync(dir)
        .filter((n) => {
          if (!(extOf(n) in EXTS)) return false;
          try {
            return fs.statSync(path.join(dir, n)).isFile();
          } catch {
            return false;
          }
        });
    } catch {
      return [];
    }
    return names.sort();
  }

  function index(count) {
    if (count <= 0) return 0;
    const rotate = Math.max(5, Math.trunc(rotateSeconds));
    const bucket = Math.floor(Math.floor(nowSec()) / rotate);
    return (((bucket + offset) % count) + count) % count;
  }

  function state() {
    const names = list();
    if (!names.length) {
      return {
        id: 'photos', title: 'Photos', type: 'cards',
        cards: [{ label: 'PHOTOS', value: 'No photos yet', sub: 'add pictures to data/photos' }],
      };
    }
    const i = index(names.length);
    const word = names.length === 1 ? 'picture' : 'pictures';
    return {
      id: 'photos', title: 'Photos', type: 'cards',
      cards: [
        { label: 'PHOTOS', value: `${names.length} ${word}`, sub: fit(names[i], 40) },
        { label: 'SHOWING', value: fit(names[i], 26), sub: `${i + 1} of ${names.length}` },
      ],
    };
  }

  function action(name) {
    const names = list();
    if (name === 'next' || name === 'prev') {
      if (!names.length) return { ok: false, error: 'no photos yet' };
      offset += name === 'next' ? 1 : -1;
      const i = index(names.length);
      return { ok: true, showing: names[i], index: i, count: names.length };
    }
    return { ok: false, error: `unknown action: ${name}` };
  }

  // The picture showing now: {name, data, contentType} or null.
  function current() {
    const names = list();
    if (!names.length) return null;
    return read(names[index(names.length)]);
  }

  // One named picture. A bare file name only, and only one that is
  // actually in the folder — no path walking out of the photos dir.
  function file(name) {
    if (!name || name.includes('/') || name.includes('\\')) return null;
    if (!list().includes(name)) return null;
    return read(name);
  }

  function read(name) {
    let data;
    try {
      data = fs.readFileSync(path.join(dir, name));
    } catch {
      return null;
    }
    return { name, data, contentType: EXTS[extOf(name)] || 'application/octet-stream' };
  }

  return { state, action, current, file, names: () => list(), count: () => list().length };
}

module.exports = { createPhotos };
