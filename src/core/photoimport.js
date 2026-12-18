'use strict';
// ---------------------------------------------------------------------------
// Add a photo, cropped (v1.4.0, wish list 1A.7).
//
// The flow: "Add a photo" opens the computer's own file picker (no typed
// paths). The picked picture is read here and handed to the window as a
// data URL; the window shows it in a crop frame the shape of the board's
// screen, the person drags and zooms, and the window draws the crop to a
// canvas and sends back a JPEG. That JPEG is saved here into the photos
// folder the board's photo frame already serves. Nothing else changes:
// the photos feature picks the new file up by itself.
//
// Limits, so a wrong pick fails in plain words instead of hanging:
// pictures up to 30 MB in, JPEG/PNG/WebP/GIF; the cropped JPEG back is
// at most 8 MB. File names come from the picked file's name, cleaned to
// letters/digits/dash, never a path.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const MAX_IN = 30 * 1024 * 1024;
const MAX_OUT = 8 * 1024 * 1024;
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

// The board's photo surface is 800 x 480 (the DeskHub screen class); the
// crop frame keeps that shape so what she frames is what the board shows.
const FRAME = { width: 800, height: 480 };

// Read a picked file for the crop screen. -> { ok, dataUrl, name } or
// { ok: false, text } in plain words.
function readForCrop(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!TYPES[ext]) return { ok: false, text: 'That file is not a photo this app can use. Pick a JPEG or PNG picture' };
  let st;
  try { st = fs.statSync(filePath); } catch { return { ok: false, text: 'That file could not be opened' }; }
  if (!st.isFile()) return { ok: false, text: 'That is not a file' };
  if (st.size > MAX_IN) return { ok: false, text: 'That picture is too large (over 30 MB)' };
  let buf;
  try { buf = fs.readFileSync(filePath); } catch { return { ok: false, text: 'That file could not be read' }; }
  return {
    ok: true,
    dataUrl: `data:${TYPES[ext]};base64,${buf.toString('base64')}`,
    name: path.basename(filePath, ext),
  };
}

// A file name from the picked picture's name: safe characters only.
function cleanBase(name) {
  const s = String(name || '').normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'photo';
}

// Save the cropped JPEG (a data URL from the window) into `dir`.
// -> { ok, name } or { ok: false, text }.
function saveCropped({ dir, dataUrl, baseName }) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, text: 'The cropped photo did not come through. Try again' };
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { ok: false, text: 'The cropped photo did not come through. Try again' };
  if (buf.length > MAX_OUT) return { ok: false, text: 'The cropped photo is too large to save' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return { ok: false, text: 'The photos folder could not be made' }; }
  const base = cleanBase(baseName);
  let name = `${base}.jpg`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.jpg`;
  try {
    fs.writeFileSync(path.join(dir, name), buf);
  } catch {
    return { ok: false, text: 'The photo could not be saved into the photos folder' };
  }
  return { ok: true, name };
}

module.exports = { readForCrop, saveCropped, cleanBase, FRAME, MAX_IN, MAX_OUT };
