/*
 * Vectorious photo engine: straightens and color-corrects a photo of flat
 * artwork that was shot at an angle next to a color chart.
 *
 * Classic image processing only, no machine learning:
 *   - perspective: a homography from four clicked corners (direct linear
 *     transform), the artwork's true proportions recovered from the same four
 *     corners (Zhang & He, "Whiteboard scanning and image enhancement", 2007),
 *     and bicubic (Catmull-Rom) resampling at the photo's full resolution
 *   - color: the chart's patches are measured through a second homography and
 *     compared with their published Lab values. The correction is per-channel
 *     gains (white balance and exposure) fitted on the neutral patches, a
 *     monotone tone curve through the grayscale, and a 3x3 color matrix in
 *     linear light fitted by least squares on every patch, constrained so
 *     neutrals stay neutral. Errors are reported as CIEDE2000.
 *
 * Works in a browser window, a Web Worker, or Node (for tests).
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------
  // Linear algebra
  // ------------------------------------------------------------------

  /* Solves A x = b (A is n x n, given as an array of rows) by Gaussian
     elimination with partial pivoting. Returns null when A is singular. */
  function solve(A, b) {
    var n = b.length, M = A.map(function (r, i) { return r.slice().concat([b[i]]); });
    for (var c = 0; c < n; c++) {
      var p = c;
      for (var r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      var t = M[c]; M[c] = M[p]; M[p] = t;
      for (r = c + 1; r < n; r++) {
        var f = M[r][c] / M[c][c];
        if (!f) continue;
        for (var k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    var x = new Array(n);
    for (r = n - 1; r >= 0; r--) {
      var s = M[r][n];
      for (k = r + 1; k < n; k++) s -= M[r][k] * x[k];
      x[r] = s / M[r][r];
    }
    return x;
  }

  /* 3x3 homography (row-major, 9 numbers) that maps the four points `from`
     onto the four points `to`. Points are [x, y] pairs. */
  function homography(from, to) {
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = from[i][0], y = from[i][1], u = to[i][0], v = to[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    var h = solve(A, b);
    if (!h) return null;
    h.push(1);
    return h;
  }

  function applyH(H, x, y) {
    var w = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
  }

  function invert3(m) {
    var a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8];
    var A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    var det = a * A + b * B + c * C;
    if (!det) return null;
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
            B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
            C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }

  function mul3(a, b) {
    var r = new Array(9);
    for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) {
      r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
    return r;
  }

  function mulVec(m, v) {
    return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
            m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
            m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
  }

  // ------------------------------------------------------------------
  // Geometry
  // ------------------------------------------------------------------

  /* Puts four clicked points in the order top-left, top-right, bottom-right,
     bottom-left (clockwise on screen), whatever order they were clicked in. */
  function orderCorners(pts) {
    var cx = 0, cy = 0;
    pts.forEach(function (p) { cx += p[0] / pts.length; cy += p[1] / pts.length; });
    var s = pts.slice().sort(function (p, q) {
      return Math.atan2(p[1] - cy, p[0] - cx) - Math.atan2(q[1] - cy, q[0] - cx);
    });
    var best = 0;
    for (var i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[best][0] + s[best][1]) best = i;
    return s.slice(best).concat(s.slice(0, best));
  }

  function dist(p, q) { return Math.hypot(p[0] - q[0], p[1] - q[1]); }

  /* True width / height of a rectangle seen in perspective, from its four
     corners [TL, TR, BR, BL] in an image of size w x h. Assumes square pixels
     and the lens centre in the middle of the photo (true of an uncropped
     photo). Falls back to the mean edge lengths when the photo is taken
     square-on, where the focal length can't be recovered. */
  function estimateAspect(c, w, h) {
    var u0 = w / 2, v0 = h / 2;
    var m = [c[0], c[1], c[3], c[2]].map(function (p) { return [p[0] - u0, p[1] - v0, 1]; }); // m1..m4: (0,0) (W,0) (0,H) (W,H)
    function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
    function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
    var simple = (dist(c[0], c[1]) + dist(c[3], c[2])) / (dist(c[0], c[3]) + dist(c[1], c[2]));
    var k2 = dot(cross(m[0], m[3]), m[2]) / dot(cross(m[1], m[3]), m[2]);
    var k3 = dot(cross(m[0], m[3]), m[1]) / dot(cross(m[2], m[3]), m[1]);
    var n2 = [k2 * m[1][0] - m[0][0], k2 * m[1][1] - m[0][1], k2 - 1];
    var n3 = [k3 * m[2][0] - m[0][0], k3 * m[2][1] - m[0][1], k3 - 1];
    var size = Math.max(w, h);
    // Nearly parallel edges: the perspective is too weak to measure the focal length.
    if (Math.abs(n2[2]) < 1e-3 && Math.abs(n3[2]) < 1e-3) return { ratio: simple, method: 'edges' };
    var f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    // Phone and camera lenses have focal lengths from roughly 0.3x to 10x the image size.
    if (!isFinite(f2) || f2 < Math.pow(0.3 * size, 2) || f2 > Math.pow(10 * size, 2)) {
      return { ratio: simple, method: 'edges' };
    }
    var r = Math.sqrt((n2[0] * n2[0] + n2[1] * n2[1] + f2 * n2[2] * n2[2]) / (n3[0] * n3[0] + n3[1] * n3[1] + f2 * n3[2] * n3[2]));
    if (!isFinite(r) || r <= 0) return { ratio: simple, method: 'edges' };
    return { ratio: r, method: 'perspective', focal: Math.sqrt(f2) };
  }

  /* Output size that keeps every bit of detail the photo has: the longer of
     each pair of opposite edges sets the scale, so no part of the artwork is
     sampled more coarsely than the photo shows it. */
  function outputSize(c, ratio, maxPixels) {
    var top = Math.max(dist(c[0], c[1]), dist(c[3], c[2]));
    var side = Math.max(dist(c[0], c[3]), dist(c[1], c[2]));
    var W = Math.max(top, side * ratio);
    var H = W / ratio;
    if (maxPixels && W * H > maxPixels) { var s = Math.sqrt(maxPixels / (W * H)); W *= s; H *= s; }
    return { width: Math.max(1, Math.round(W)), height: Math.max(1, Math.round(H)) };
  }

  /* Homography mapping output pixel coordinates (0..W, 0..H) to photo
     coordinates, for corners [TL, TR, BR, BL]. */
  function outputToPhoto(c, W, H) {
    return homography([[0, 0], [W, 0], [W, H], [0, H]], c);
  }

  // ------------------------------------------------------------------
  // Resampling
  // ------------------------------------------------------------------

  /* Renders the output image: for each output pixel, finds where it lands in
     the photo through H (output -> photo) and samples there with a
     Catmull-Rom bicubic filter. src is {data, width, height} RGBA. */
  function warp(src, H, W, Hgt, onProgress) {
    var sw = src.width, sh = src.height, sd = src.data;
    var out = new Uint8ClampedArray(W * Hgt * 4);
    var wx = [0, 0, 0, 0], wy = [0, 0, 0, 0], xs = [0, 0, 0, 0];
    function weights(t, w) {
      var t2 = t * t, t3 = t2 * t;
      w[0] = -0.5 * t3 + t2 - 0.5 * t;
      w[1] = 1.5 * t3 - 2.5 * t2 + 1;
      w[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
      w[3] = 0.5 * t3 - 0.5 * t2;
    }
    var lastReport = 0;
    for (var y = 0; y < Hgt; y++) {
      var py = y + 0.5;
      var nx = H[0] * 0.5 + H[1] * py + H[2], ny = H[3] * 0.5 + H[4] * py + H[5], nw = H[6] * 0.5 + H[7] * py + H[8];
      var o = y * W * 4;
      for (var x = 0; x < W; x++, nx += H[0], ny += H[3], nw += H[6], o += 4) {
        var fx = nx / nw - 0.5, fy = ny / nw - 0.5;
        var ix = Math.floor(fx), iy = Math.floor(fy);
        weights(fx - ix, wx); weights(fy - iy, wy);
        for (var k = 0; k < 4; k++) {
          var xx = ix - 1 + k;
          xs[k] = (xx < 0 ? 0 : xx >= sw ? sw - 1 : xx) * 4;
        }
        var r = 0, g = 0, b = 0;
        for (var j = 0; j < 4; j++) {
          var yy = iy - 1 + j;
          var row = (yy < 0 ? 0 : yy >= sh ? sh - 1 : yy) * sw * 4;
          var wj = wy[j];
          for (k = 0; k < 4; k++) {
            var p = row + xs[k], ww = wj * wx[k];
            r += sd[p] * ww; g += sd[p + 1] * ww; b += sd[p + 2] * ww;
          }
        }
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
      }
      if (onProgress && y - lastReport > 64) { lastReport = y; onProgress(y / Hgt); }
    }
    return out;
  }

  /* Box-filter downscale by an integer-free factor (area averaging), used for
     the quick preview. */
  function downscale(src, maxSide) {
    var s = Math.min(1, maxSide / Math.max(src.width, src.height));
    if (s >= 1) return { data: src.data, width: src.width, height: src.height, scale: 1 };
    var W = Math.max(1, Math.round(src.width * s)), H = Math.max(1, Math.round(src.height * s));
    var acc = new Float64Array(W * H * 3), cnt = new Float64Array(W * H);
    var fx = W / src.width, fy = H / src.height, d = src.data;
    for (var y = 0; y < src.height; y++) {
      var oy = Math.min(H - 1, Math.floor(y * fy)) * W;
      for (var x = 0; x < src.width; x++) {
        var o = oy + Math.min(W - 1, Math.floor(x * fx)), p = (y * src.width + x) * 4;
        acc[o * 3] += d[p]; acc[o * 3 + 1] += d[p + 1]; acc[o * 3 + 2] += d[p + 2]; cnt[o]++;
      }
    }
    var out = new Uint8ClampedArray(W * H * 4);
    for (var i = 0; i < W * H; i++) {
      var n = cnt[i] || 1;
      out[i * 4] = acc[i * 3] / n; out[i * 4 + 1] = acc[i * 3 + 1] / n; out[i * 4 + 2] = acc[i * 3 + 2] / n; out[i * 4 + 3] = 255;
    }
    return { data: out, width: W, height: H, scale: W / src.width };
  }

  // ------------------------------------------------------------------
  // Color science
  // ------------------------------------------------------------------

  function srgbToLinear(v) { // v in 0..1
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  function linearToSrgb(v) {
    if (v <= 0) return 0;
    if (v >= 1) return 1;
    return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  }

  var D50 = [0.96422, 1, 0.82521];
  var SRGB_TO_XYZ = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041];
  var XYZ_TO_SRGB = [3.2404542, -1.5371385, -0.4985314, -0.9692660, 1.8760108, 0.0415560, 0.0556434, -0.2040259, 1.0572252];
  var D50_TO_D65 = [0.9555766, -0.0230393, 0.0631636, -0.0282895, 1.0099416, 0.0210077, 0.0122982, -0.0204830, 1.3299098];
  var D65_TO_D50 = [1.0478112, 0.0228866, -0.0501270, 0.0295424, 0.9904844, -0.0170491, -0.0092345, 0.0150436, 0.7521316];
  var LAB_TO_LIN = mul3(XYZ_TO_SRGB, D50_TO_D65);
  var LIN_TO_D50 = mul3(D65_TO_D50, SRGB_TO_XYZ);

  /* CIELAB (D50, as printed charts are specified) to linear sRGB (D65), with
     Bradford chromatic adaptation. Values outside 0..1 are kept. */
  function labToLinear(lab) {
    var fy = (lab[0] + 16) / 116, fx = fy + lab[1] / 500, fz = fy - lab[2] / 200;
    function finv(t) { return t > 6 / 29 ? t * t * t : 3 * (6 / 29) * (6 / 29) * (t - 4 / 29); }
    return mulVec(LAB_TO_LIN, [D50[0] * finv(fx), D50[1] * finv(fy), D50[2] * finv(fz)]);
  }
  function linearToLab(rgb) {
    var xyz = mulVec(LIN_TO_D50, rgb);
    function f(t) { return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116; }
    var fx = f(xyz[0] / D50[0]), fy = f(xyz[1] / D50[1]), fz = f(xyz[2] / D50[2]);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }
  function srgb8ToLinear(rgb) { return rgb.map(function (v) { return srgbToLinear(v / 255); }); }

  /* CIEDE2000 color difference (Sharma, Wu & Dalal, 2005). */
  function deltaE2000(l1, l2) {
    var rad = Math.PI / 180;
    var C1 = Math.hypot(l1[1], l1[2]), C2 = Math.hypot(l2[1], l2[2]), Cb = (C1 + C2) / 2;
    var G = 0.5 * (1 - Math.sqrt(Math.pow(Cb, 7) / (Math.pow(Cb, 7) + Math.pow(25, 7))));
    var a1 = (1 + G) * l1[1], a2 = (1 + G) * l2[1];
    var c1 = Math.hypot(a1, l1[2]), c2 = Math.hypot(a2, l2[2]);
    var h1 = Math.atan2(l1[2], a1) / rad; if (h1 < 0) h1 += 360;
    var h2 = Math.atan2(l2[2], a2) / rad; if (h2 < 0) h2 += 360;
    var dL = l2[0] - l1[0], dC = c2 - c1, dh = 0;
    if (c1 * c2) { dh = h2 - h1; if (dh > 180) dh -= 360; else if (dh < -180) dh += 360; }
    var dH = 2 * Math.sqrt(c1 * c2) * Math.sin(dh * rad / 2);
    var Lb = (l1[0] + l2[0]) / 2, cb = (c1 + c2) / 2, hb = h1 + h2;
    if (c1 * c2) {
      if (Math.abs(h1 - h2) > 180) hb += h1 + h2 < 360 ? 360 : -360;
      hb /= 2;
    }
    var T = 1 - 0.17 * Math.cos((hb - 30) * rad) + 0.24 * Math.cos(2 * hb * rad) + 0.32 * Math.cos((3 * hb + 6) * rad) - 0.2 * Math.cos((4 * hb - 63) * rad);
    var dTheta = 30 * Math.exp(-Math.pow((hb - 275) / 25, 2));
    var Rc = 2 * Math.sqrt(Math.pow(cb, 7) / (Math.pow(cb, 7) + Math.pow(25, 7)));
    var Sl = 1 + 0.015 * Math.pow(Lb - 50, 2) / Math.sqrt(20 + Math.pow(Lb - 50, 2));
    var Sc = 1 + 0.045 * cb, Sh = 1 + 0.015 * cb * T;
    var Rt = -Math.sin(2 * dTheta * rad) * Rc;
    return Math.sqrt(Math.pow(dL / Sl, 2) + Math.pow(dC / Sc, 2) + Math.pow(dH / Sh, 2) + Rt * (dC / Sc) * (dH / Sh));
  }

  // ------------------------------------------------------------------
  // Charts
  // ------------------------------------------------------------------

  /* The DGK DKC-Pro (5 x 7 in). Patch positions are fractions of the patch
     block, from the outer corner of patch 1 (white, top left) to the outer
     corner of patch 18 (bottom right). Lab values (D50) are DGK's published
     colorimetry from "Complete Guide to Using the DKC-Pro Color Chart". */
  function dkcPro() {
    var names = [
      ['White', [97, 0, 1]], ['Gray 73', [73, 0, 0]], ['Gray 62', [62, 0, 0]], ['Gray 50', [50, 0, 0]], ['Gray 38', [38, 0, 0]], ['Black', [23, 0, 0]],
      ['Red', [48, 59, 39]], ['Yellow', [92, 1, 95]], ['Green', [64, -40, 54]], ['Cyan', [57, -41, -42]], ['Blue', [18, -3, -25]], ['Magenta', [49, 60, -3]],
      ['Skin tone (TSC 01)', [41, 51, 26]], ['Orange (TSC 02)', [61, 29, 57]], ['Teal (TSC 06)', [52, -24, -24]], ['Violet (TSC 08)', [52, 47, -14]], ['Light skin (TSC 09)', [69, 14, 17]], ['Skin (TSC 10)', [64, 12, 17]]
    ];
    var rows = [[0, 106 / 221], [114 / 221, 164 / 221], [172 / 221, 1]];
    var pitch = 54.4 / 322, width = 50 / 322;
    return {
      id: 'dkcpro',
      name: 'DGK DKC-Pro',
      aspect: 322 / 221,
      patches: names.map(function (n, i) {
        var r = Math.floor(i / 6), c = i % 6;
        return { n: i + 1, name: n[0], lab: n[1], neutral: i < 6, rect: [c * pitch, rows[r][0], c * pitch + width, rows[r][1]] };
      })
    };
  }
  var CHARTS = { dkcpro: dkcPro() };

  /* Median color of each patch's middle (inset trims the edges, so a corner
     clicked a little off still samples inside the patch). H maps chart
     coordinates (0..1 across the patch block) to photo pixels. */
  function samplePatches(src, H, chart, inset) {
    inset = inset == null ? 0.25 : inset;
    var Hi = invert3(H);
    return chart.patches.map(function (p) {
      var r = p.rect, dx = (r[2] - r[0]) * inset, dy = (r[3] - r[1]) * inset;
      var u0 = r[0] + dx, u1 = r[2] - dx, v0 = r[1] + dy, v1 = r[3] - dy;
      var q = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map(function (c) { return applyH(H, c[0], c[1]); });
      var x0 = Math.max(0, Math.floor(Math.min.apply(null, q.map(function (c) { return c[0]; }))));
      var x1 = Math.min(src.width - 1, Math.ceil(Math.max.apply(null, q.map(function (c) { return c[0]; }))));
      var y0 = Math.max(0, Math.floor(Math.min.apply(null, q.map(function (c) { return c[1]; }))));
      var y1 = Math.min(src.height - 1, Math.ceil(Math.max.apply(null, q.map(function (c) { return c[1]; }))));
      var area = (x1 - x0 + 1) * (y1 - y0 + 1);
      var step = Math.max(1, Math.floor(Math.sqrt(area / 40000)));
      var R = [], G = [], B = [];
      for (var y = y0; y <= y1; y += step) {
        for (var x = x0; x <= x1; x += step) {
          var uv = applyH(Hi, x + 0.5, y + 0.5);
          if (uv[0] < u0 || uv[0] > u1 || uv[1] < v0 || uv[1] > v1) continue;
          var o = (y * src.width + x) * 4;
          R.push(src.data[o]); G.push(src.data[o + 1]); B.push(src.data[o + 2]);
        }
      }
      if (!R.length) return null;
      return [median(R), median(G), median(B)];
    });
  }

  function median(a) {
    a.sort(function (x, y) { return x - y; });
    var m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  /* Median color of a disc, for the "click a gray spot" mode. */
  function sampleSpot(src, x, y, radius) {
    var R = [], G = [], B = [], r2 = radius * radius;
    var step = Math.max(1, Math.floor(radius / 100));
    for (var j = Math.max(0, Math.floor(y - radius)); j <= Math.min(src.height - 1, y + radius); j += step) {
      for (var i = Math.max(0, Math.floor(x - radius)); i <= Math.min(src.width - 1, x + radius); i += step) {
        if ((i + 0.5 - x) * (i + 0.5 - x) + (j + 0.5 - y) * (j + 0.5 - y) > r2) continue;
        var o = (j * src.width + i) * 4;
        R.push(src.data[o]); G.push(src.data[o + 1]); B.push(src.data[o + 2]);
      }
    }
    return R.length ? [median(R), median(G), median(B)] : null;
  }

  // ------------------------------------------------------------------
  // Fitting the correction
  // ------------------------------------------------------------------

  /* Monotone cubic (Fritsch-Carlson) through points in log-log space, with
     straight extensions past the ends. Returns {lx, ly, m}. */
  function fitTone(xs, ys) {
    var pts = xs.map(function (x, i) { return [x, ys[i]]; })
      .filter(function (p) { return p[0] > 0 && p[1] > 0; })
      .sort(function (a, b) { return a[0] - b[0]; });
    var keep = [];
    pts.forEach(function (p) { // drop points that would make the curve fall
      var last = keep[keep.length - 1];
      if (!last || (p[0] > last[0] * 1.02 && p[1] > last[1] * 1.02)) keep.push(p);
    });
    if (keep.length < 2) return null;
    var lx = keep.map(function (p) { return Math.log(p[0]); }), ly = keep.map(function (p) { return Math.log(p[1]); });
    var n = lx.length, d = [], m = new Array(n);
    for (var i = 0; i < n - 1; i++) d.push((ly[i + 1] - ly[i]) / (lx[i + 1] - lx[i]));
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (i = 0; i < n - 1; i++) {
      var a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { var t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    // Keep the extensions gentle: the chart can't say much about tones past its ends.
    m[0] = Math.min(3, Math.max(0.33, m[0])); m[n - 1] = Math.min(3, Math.max(0.33, m[n - 1]));
    return { lx: lx, ly: ly, m: m };
  }

  function applyTone(t, v) {
    if (!t || v <= 0) return t ? 0 : v;
    var x = Math.log(v), lx = t.lx, ly = t.ly, n = lx.length;
    if (x <= lx[0]) return Math.exp(ly[0] + t.m[0] * (x - lx[0]));
    if (x >= lx[n - 1]) return Math.exp(ly[n - 1] + t.m[n - 1] * (x - lx[n - 1]));
    var i = 0;
    while (x > lx[i + 1]) i++;
    var h = lx[i + 1] - lx[i], s = (x - lx[i]) / h, s2 = s * s, s3 = s2 * s;
    return Math.exp((2 * s3 - 3 * s2 + 1) * ly[i] + (s3 - 2 * s2 + s) * h * t.m[i] + (-2 * s3 + 3 * s2) * ly[i + 1] + (s3 - s2) * h * t.m[i + 1]);
  }

  /* Pre-matrix part of the correction for one linear value in channel c. */
  function curve(corr, c, v) { return applyTone(corr.tone, v * corr.gains[c]); }

  function correctLinear(corr, lin) {
    var v = [curve(corr, 0, lin[0]), curve(corr, 1, lin[1]), curve(corr, 2, lin[2])];
    return corr.matrix ? mulVec(corr.matrix, v) : v;
  }

  /* 3x3 matrix whose rows each sum to 1 (so grays stay gray) that best maps
     the colors `m` to the targets `t`, by least squares, pulled slightly
     toward the identity so a few odd patches can't twist it. */
  function fitMatrix(m, t) {
    var M = [];
    for (var k = 0; k < 3; k++) {
      var saa = 0, sab = 0, sbb = 0, sac = 0, sbc = 0;
      m.forEach(function (mi, i) {
        var a = mi[0] - mi[2], b = mi[1] - mi[2], c = t[i][k] - mi[2];
        saa += a * a; sab += a * b; sbb += b * b; sac += a * c; sbc += b * c;
      });
      var lam = 0.01 * (saa + sbb) + 1e-9;
      var id0 = k === 0 ? 1 : 0, id1 = k === 1 ? 1 : 0;
      var x = solve([[saa + lam, sab], [sab, sbb + lam]], [sac + lam * id0, sbc + lam * id1]);
      if (!x) return null;
      M.push(x[0], x[1], 1 - x[0] - x[1]);
    }
    return M;
  }

  function usable(rgb) {
    return rgb && rgb.every(function (v) { return v < 250 && v > 3; });
  }

  /* Fits a correction from measured chart colors (8-bit sRGB medians, one per
     patch, null where unmeasured). mode: 'full' | 'tone' | 'wb'.
     Returns { corr, mode, used, before, after, patches }. */
  function fitChart(measured, chart, mode) {
    var idx = [];
    chart.patches.forEach(function (p, i) { if (usable(measured[i])) idx.push(i); });
    var neutral = idx.filter(function (i) { return chart.patches[i].neutral; });
    if (neutral.length < 1) return { error: 'None of the gray patches could be measured. They may be clipped to white or black, or the chart corners may be off.' };
    var lin = measured.map(function (m) { return m ? srgb8ToLinear(m) : null; });
    var ref = chart.patches.map(function (p) { return labToLinear(p.lab); });

    // 1. Gains: least squares through the origin over the neutral patches.
    var gains = [0, 1, 2].map(function (c) {
      var num = 0, den = 0;
      neutral.forEach(function (i) { num += lin[i][c] * ref[i][c]; den += lin[i][c] * lin[i][c]; });
      return den ? num / den : 1;
    });
    var corrs = { wb: { gains: gains, tone: null, matrix: null } };

    // 2. Tone curve through the grays, after the gains.
    var tone = null;
    if (neutral.length >= 3) {
      tone = fitTone(neutral.map(function (i) { return (lin[i][0] * gains[0] + lin[i][1] * gains[1] + lin[i][2] * gains[2]) / 3; }),
        neutral.map(function (i) { return (ref[i][0] + ref[i][1] + ref[i][2]) / 3; }));
    }
    corrs.tone = { gains: gains, tone: tone, matrix: null };

    // 3. Color matrix over every usable patch.
    var matrix = null;
    if (idx.length >= 8) {
      var pre = idx.map(function (i) { return correctLinear(corrs.tone, lin[i]); });
      matrix = fitMatrix(pre, idx.map(function (i) { return ref[i]; }));
    }
    corrs.full = { gains: gains, tone: tone, matrix: matrix };

    function score(corr) {
      var per = chart.patches.map(function (p, i) {
        if (!measured[i]) return null;
        var out = corr ? correctLinear(corr, lin[i]) : lin[i];
        return deltaE2000(p.lab, linearToLab(out.map(function (v) { return Math.min(1, Math.max(0, v)); })));
      });
      var sum = 0, n = 0;
      idx.forEach(function (i) { sum += per[i]; n++; });
      return { mean: n ? sum / n : NaN, per: per };
    }
    var before = score(null);
    var order = ['wb', 'tone', 'full'];
    var want = order.indexOf(mode) < 0 ? 2 : order.indexOf(mode);
    // Never apply a step that makes the chart match worse than the step before it.
    var used = 'wb', best = score(corrs.wb);
    for (var s = 1; s <= want; s++) {
      var c = corrs[order[s]];
      if (s === 1 && !c.tone) continue;
      if (s === 2 && !c.matrix) continue;
      var sc = score(c);
      if (sc.mean <= best.mean + 0.05) { used = order[s]; best = sc; }
    }
    return {
      corr: corrs[used], mode: used, requested: order[want], count: idx.length,
      before: before, after: best,
      patches: chart.patches.map(function (p, i) {
        return {
          name: p.name, measured: measured[i], used: idx.indexOf(i) >= 0,
          corrected: measured[i] ? encode(correctLinear(corrs[used], lin[i])) : null,
          reference: encode(ref[i]),
          before: before.per[i], after: best.per[i]
        };
      })
    };
  }

  function encode(lin) { return lin.map(function (v) { return Math.round(linearToSrgb(v) * 255); }); }

  /* White balance from one neutral spot: scales the channels so the spot is
     gray, keeping its brightness. */
  function spotCorrection(rgb) {
    var l = srgb8ToLinear(rgb);
    var Y = 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
    return { gains: l.map(function (v) { return v > 0 ? Y / v : 1; }), tone: null, matrix: null };
  }

  /* Applies a correction to RGBA pixels in place. */
  function applyCorrection(data, corr) {
    if (!corr) return data;
    var luts = [0, 1, 2].map(function (c) {
      var t = new Float32Array(256);
      for (var v = 0; v < 256; v++) t[v] = curve(corr, c, srgbToLinear(v / 255));
      return t;
    });
    var N = 4096, enc = new Uint8Array(N + 1);
    for (var i = 0; i <= N; i++) enc[i] = Math.round(linearToSrgb(i / N) * 255);
    var M = corr.matrix || [1, 0, 0, 0, 1, 0, 0, 0, 1];
    var l0 = luts[0], l1 = luts[1], l2 = luts[2];
    for (var p = 0; p < data.length; p += 4) {
      var r = l0[data[p]], g = l1[data[p + 1]], b = l2[data[p + 2]];
      var R = M[0] * r + M[1] * g + M[2] * b, G = M[3] * r + M[4] * g + M[5] * b, B = M[6] * r + M[7] * g + M[8] * b;
      data[p] = enc[R <= 0 ? 0 : R >= 1 ? N : (R * N + 0.5) | 0];
      data[p + 1] = enc[G <= 0 ? 0 : G >= 1 ? N : (G * N + 0.5) | 0];
      data[p + 2] = enc[B <= 0 ? 0 : B >= 1 ? N : (B * N + 0.5) | 0];
    }
    return data;
  }

  /* Tries the four ways the chart's corners can be assigned to the clicked
     points (the card may be upright, sideways or upside down in the photo)
     and keeps the one whose patches best match the chart's values after
     correction. corners are [TL, TR, BR, BL] in the photo. Pass `only` to
     force one assignment. */
  function fitChartAnyRotation(src, corners, chart, mode, only) {
    var best = null;
    for (var r = 0; r < 4; r++) {
      if (only != null && r !== only) continue;
      var c = corners.slice(r).concat(corners.slice(0, r));
      var H = homography([[0, 0], [1, 0], [1, 1], [0, 1]], c);
      if (!H) continue;
      var measured = samplePatches(src, H, chart);
      var fit = fitChart(measured, chart, mode);
      if (fit.error) { if (!best) best = fit; continue; }
      // Ranking uses the full fit so every rotation is judged the same way.
      var rank = mode === 'full' ? fit.after.mean : fitChart(measured, chart, 'full').after.mean;
      if (!best || best.error || rank < best.rank) { fit.rank = rank; fit.rotation = r; fit.H = H; best = fit; }
    }
    return best;
  }

  // ------------------------------------------------------------------
  // JPEG resolution stamp
  // ------------------------------------------------------------------

  /* Writes a dots-per-inch value into a JPEG's JFIF header (APP0), so print
     software knows the intended size. Returns false if there is no JFIF
     header to patch. */
  function setJpegDpi(bytes, dpi) {
    if (bytes[0] !== 0xFF || bytes[1] !== 0xD8 || bytes[2] !== 0xFF || bytes[3] !== 0xE0) return false;
    if (bytes[6] !== 0x4A || bytes[7] !== 0x46 || bytes[8] !== 0x49 || bytes[9] !== 0x46 || bytes[10] !== 0) return false;
    var d = Math.max(1, Math.min(65535, Math.round(dpi)));
    bytes[13] = 1; // units: dots per inch
    bytes[14] = d >> 8; bytes[15] = d & 255;
    bytes[16] = d >> 8; bytes[17] = d & 255;
    return true;
  }

  // ------------------------------------------------------------------
  // Host: holds the photo's pixels and answers requests. Runs inside the
  // photo worker, or on the main thread when workers aren't available.
  // ------------------------------------------------------------------
  function createHost() {
    var full = null, small = null;
    return function handle(msg, progress) {
      if (msg.type === 'load') {
        full = { data: new Uint8ClampedArray(msg.buffer), width: msg.width, height: msg.height };
        small = downscale(full, 1600);
        return { ok: true };
      }
      if (!full) throw new Error('No photo loaded.');
      if (msg.type === 'chart') {
        var chart = CHARTS[msg.chart];
        var fit = fitChartAnyRotation(full, msg.corners, chart, msg.mode, msg.rotation);
        if (fit.H) fit.rotated = msg.corners.slice(fit.rotation).concat(msg.corners.slice(0, fit.rotation));
        delete fit.H;
        return fit;
      }
      if (msg.type === 'spot') {
        var rgb = sampleSpot(full, msg.x, msg.y, msg.radius);
        return rgb ? { rgb: rgb, corr: spotCorrection(rgb) } : { error: 'Could not sample that spot.' };
      }
      if (msg.type === 'render') {
        var src = msg.preview ? small : full;
        var s = src.width / full.width;
        // H maps output -> full-res photo; scale into the source used.
        var H = mul3([s, 0, 0, 0, s, 0, 0, 0, 1], msg.H);
        var out = warp(src, H, msg.width, msg.height, progress);
        applyCorrection(out, msg.corr);
        return { buffer: out.buffer, width: msg.width, height: msg.height, transfer: [out.buffer] };
      }
      throw new Error('Unknown request ' + msg.type);
    };
  }

  var api = {
    solve: solve,
    homography: homography,
    applyH: applyH,
    invert3: invert3,
    orderCorners: orderCorners,
    estimateAspect: estimateAspect,
    outputSize: outputSize,
    outputToPhoto: outputToPhoto,
    warp: warp,
    downscale: downscale,
    srgbToLinear: srgbToLinear,
    linearToSrgb: linearToSrgb,
    labToLinear: labToLinear,
    linearToLab: linearToLab,
    deltaE2000: deltaE2000,
    CHARTS: CHARTS,
    samplePatches: samplePatches,
    sampleSpot: sampleSpot,
    fitChart: fitChart,
    fitChartAnyRotation: fitChartAnyRotation,
    spotCorrection: spotCorrection,
    applyCorrection: applyCorrection,
    correctLinear: correctLinear,
    setJpegDpi: setJpegDpi,
    createHost: createHost
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VectoriousPhoto = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this);
