'use strict';
// Generates the app icon (build/icon.png, 512 px) and the tray icon
// (build/tray.png, 32 px) with no image libraries: draw pixels into a
// buffer, then wrap them in a minimal PNG (zlib-compressed RGBA rows).
// The design is a pale moon face on a dark disc — the board's companion
// is a moon, so the icon echoes it. Run: npm run icons

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// CRC32 for PNG chunks.
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Render with 4x4 supersampling so edges are smooth at small sizes.
function draw(size) {
  const px = Buffer.alloc(size * size * 4);
  const S = 4;
  const shapes = (u, v) => { // u, v in [0,1]; returns [r,g,b,a] or null
    const d = (x, y, cx, cy) => Math.hypot(x - cx, y - cy);
    if (d(u, v, 0.5, 0.5) > 0.48) return null;               // outside disc
    let col = [28, 32, 52];                                   // night disc
    if (d(u, v, 0.5, 0.5) < 0.34) {
      col = [236, 230, 205];                                  // moon face
      if (d(u, v, 0.40, 0.44) < 0.045 || d(u, v, 0.60, 0.44) < 0.045) col = [40, 40, 56]; // eyes
      const m = d(u, v, 0.5, 0.52);                           // smile arc
      if (v > 0.56 && m > 0.12 && m < 0.165) col = [40, 40, 56];
    }
    return [...col, 255];
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const c = shapes((x + (sx + 0.5) / S) / size, (y + (sy + 0.5) / S) / size);
          if (c) { acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255; }
        }
      }
      const n = acc[3] / 255;
      const i = (y * size + x) * 4;
      if (n) { px[i] = acc[0] / n; px[i + 1] = acc[1] / n; px[i + 2] = acc[2] / n; }
      px[i + 3] = acc[3] / (S * S);
    }
  }
  return encodePng(size, px);
}

const out = path.join(__dirname, '..', 'build');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), draw(512));
fs.writeFileSync(path.join(out, 'tray.png'), draw(32));
console.log('wrote build/icon.png (512) and build/tray.png (32)');
