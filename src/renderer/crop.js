'use strict';
// ---------------------------------------------------------------------------
// Crop math for "Add a photo" (v1.4.0, wish list 1A.7), shared by the
// window (crop screen) and the tests. Pure numbers, no DOM.
//
// The crop always has the board screen's shape (frameW x frameH). At
// zoom 1 it is the largest such rectangle that fits in the picture
// ("fill the screen, cut the edges"); zoom 2 shows half as much, up to
// zoom 4. The centre (cx, cy, in picture pixels) moves when she drags;
// the rectangle is kept inside the picture, so there are never empty
// bars in the result.
// ---------------------------------------------------------------------------

var Crop = (() => {
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 4;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // -> { sx, sy, sw, sh }: the part of the picture that becomes the photo.
  function rect({ imgW, imgH, frameW, frameH, zoom = 1, cx, cy }) {
    const aspect = frameW / frameH;
    let sw; let sh;
    if (imgW / imgH > aspect) { sh = imgH; sw = imgH * aspect; } else { sw = imgW; sh = imgW / aspect; }
    const z = clamp(Number(zoom) || 1, MIN_ZOOM, MAX_ZOOM);
    sw /= z; sh /= z;
    const x = clamp((cx === undefined ? imgW / 2 : cx) - sw / 2, 0, imgW - sw);
    const y = clamp((cy === undefined ? imgH / 2 : cy) - sh / 2, 0, imgH - sh);
    return { sx: x, sy: y, sw, sh };
  }

  // A drag of (dx, dy) screen pixels over a crop frame drawn `viewW`
  // pixels wide moves the centre the other way, in picture pixels
  // (dragging the picture right shows more of its left side). The new
  // centre is clamped through rect(), so it never leaves the picture.
  function pan(state, dx, dy, viewW) {
    const r = rect(state);
    const k = r.sw / viewW;
    const moved = rect({ ...state, cx: r.sx + r.sw / 2 - dx * k, cy: r.sy + r.sh / 2 - dy * k });
    return { ...state, cx: moved.sx + moved.sw / 2, cy: moved.sy + moved.sh / 2 };
  }

  return { rect, pan, MIN_ZOOM, MAX_ZOOM };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Crop;
