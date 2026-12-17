/*
 * Vectorious lasso engine: turns lasso selections into a mask and removes
 * everything outside it (makes it transparent).
 *
 * Classic algorithms only, no machine learning:
 *   - selections are polygons in image pixels, combined in order (new, add,
 *     subtract, invert) and filled with the nonzero rule, so a freehand loop
 *     that crosses itself still fills. Edges are anti-aliased with 4 sub-rows
 *     per pixel and exact horizontal coverage.
 *   - feathering is a three-pass box blur of the mask (close to a Gaussian).
 *   - the magnetic lasso is "intelligent scissors" (Mortensen & Barrett,
 *     1995): a cost map that is cheap along strong edges (Sobel gradient
 *     magnitude), and Dijkstra's shortest path from the last anchor to the
 *     pointer, so the outline snaps to the edge between them.
 *
 * Works in a browser window, a Web Worker, or Node (for tests).
 */
(function (root) {
  'use strict';

  var SUB = 4; // sub-rows per pixel row for anti-aliasing

  // Coverage of one polygon, limited to its bounding box. pts: [[x, y], ...]
  // in mask pixels. Returns null when the polygon misses the mask.
  function rasterizePolygon(pts, w, h) {
    var n = pts.length;
    if (n < 3) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, i;
    for (i = 0; i < n; i++) {
      var p = pts[i];
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    }
    var x0 = Math.max(0, Math.floor(minX)), x1 = Math.min(w, Math.ceil(maxX));
    var y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(h, Math.ceil(maxY));
    if (x1 <= x0 || y1 <= y0) return null;
    var bw = x1 - x0, bh = y1 - y0;
    var cov = new Float32Array(bw * bh);

    // Edge table sorted by top y; the active list holds edges crossing the sub-row.
    var edges = [];
    for (i = 0; i < n; i++) {
      var a = pts[i], b = pts[(i + 1) % n];
      if (a[1] === b[1]) continue;
      var dir = a[1] < b[1] ? 1 : -1;
      var top = dir > 0 ? a : b, bot = dir > 0 ? b : a;
      edges.push({ ya: top[1], yb: bot[1], x: top[0], dxdy: (bot[0] - top[0]) / (bot[1] - top[1]), dir: dir });
    }
    edges.sort(function (e, f) { return e.ya - f.ya; });
    var next = 0, active = [], xs = [], w8 = 1 / SUB;
    for (var row = y0; row < y1; row++) {
      for (var s = 0; s < SUB; s++) {
        var ys = row + (s + 0.5) / SUB;
        while (next < edges.length && edges[next].ya <= ys) active.push(edges[next++]);
        xs.length = 0;
        for (i = active.length - 1; i >= 0; i--) {
          var e = active[i];
          if (e.yb <= ys) { active.splice(i, 1); continue; }
          if (e.ya > ys) continue;
          xs.push({ x: e.x + (ys - e.ya) * e.dxdy, dir: e.dir });
        }
        if (xs.length < 2) continue;
        xs.sort(function (p, q) { return p.x - q.x; });
        var wind = 0, base = (row - y0) * bw;
        for (i = 0; i < xs.length - 1; i++) {
          wind += xs[i].dir;
          if (wind === 0) continue;
          var sa = Math.max(x0, xs[i].x), sb = Math.min(x1, xs[i + 1].x);
          if (sb <= sa) continue;
          var ia = Math.floor(sa), ib = Math.floor(sb);
          if (ia === ib) { cov[base + ia - x0] += (sb - sa) * w8; continue; }
          cov[base + ia - x0] += (ia + 1 - sa) * w8;
          for (var px = ia + 1; px < ib; px++) cov[base + px - x0] += w8;
          if (ib < x1) cov[base + ib - x0] += (sb - ib) * w8;
        }
      }
    }
    return { x0: x0, y0: y0, w: bw, h: bh, cov: cov };
  }

  // Three-pass box blur of a Uint8 mask, in place. radius in pixels.
  function featherMask(mask, w, h, radius) {
    var r = Math.round(radius);
    if (r < 1) return mask;
    var tmp = new Float32Array(w * h), src = new Float32Array(w * h), i, x, y;
    for (i = 0; i < w * h; i++) src[i] = mask[i];
    function pass(a, b, len, stride, lines, lstride) {
      var inv = 1 / (2 * r + 1);
      for (var l = 0; l < lines; l++) {
        var o = l * lstride, sum = 0, k;
        for (k = -r; k <= r; k++) sum += a[o + Math.min(len - 1, Math.max(0, k)) * stride];
        for (k = 0; k < len; k++) {
          b[o + k * stride] = sum * inv;
          sum += a[o + Math.min(len - 1, k + r + 1) * stride] - a[o + Math.max(0, k - r) * stride];
        }
      }
    }
    for (var p = 0; p < 3; p++) {
      pass(src, tmp, w, 1, h, w);
      pass(tmp, src, h, w, w, 1);
    }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; mask[i] = Math.round(src[i]); }
    return mask;
  }

  // ops: [{ op: 'new' | 'add' | 'sub', pts }, { op: 'invert' }], in image pixels.
  // scale maps image pixels to mask pixels (for a smaller preview mask).
  // Returns a Uint8Array, 255 = keep, 0 = remove.
  function buildMask(ops, w, h, opts) {
    opts = opts || {};
    var scale = opts.scale || 1, feather = (opts.feather || 0) * scale;
    var m = new Float32Array(w * h), any = false, i, j;
    for (var k = 0; k < ops.length; k++) {
      var op = ops[k];
      if (op.op === 'invert') {
        for (i = 0; i < m.length; i++) m[i] = 1 - m[i];
        any = true;
        continue;
      }
      if (op.op === 'new') m.fill(0);
      var pts = scale === 1 ? op.pts : op.pts.map(function (p) { return [p[0] * scale, p[1] * scale]; });
      var r = rasterizePolygon(pts, w, h);
      any = true;
      if (!r) continue;
      for (var y = 0; y < r.h; y++) {
        for (var x = 0; x < r.w; x++) {
          var c = Math.min(1, r.cov[y * r.w + x]);
          if (!c) continue;
          j = (y + r.y0) * w + x + r.x0;
          m[j] = op.op === 'sub' ? m[j] * (1 - c) : m[j] + c - m[j] * c;
        }
      }
    }
    var out = new Uint8Array(w * h);
    if (!any) { out.fill(255); return out; }
    for (i = 0; i < m.length; i++) out[i] = Math.round(Math.max(0, Math.min(1, m[i])) * 255);
    if (feather >= 1) featherMask(out, w, h, feather / 2);
    return out;
  }

  // Multiply the image's alpha by the mask (RGBA bytes, in place).
  function applyMask(data, mask) {
    for (var i = 0; i < mask.length; i++) {
      var a = mask[i];
      if (a === 255) continue;
      data[i * 4 + 3] = Math.round(data[i * 4 + 3] * a / 255);
      if (data[i * 4 + 3] === 0) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 0;
    }
    return data;
  }

  // Bounding box of the pixels the mask keeps, or null if none.
  function maskBounds(mask, w, h) {
    var x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        if (!mask[y * w + x]) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  // ------------------------------------------------------------------
  // Magnetic lasso (intelligent scissors)
  // ------------------------------------------------------------------
  // Cost per pixel: low on strong edges. Gradient is the Sobel magnitude of
  // the most changing channel, after a light blur against noise, normalized
  // by its 98th percentile so faint and strong images behave alike.
  function edgeCost(data, w, h) {
    var n = w * h, lum = new Float32Array(n * 3), i, c;
    for (i = 0; i < n; i++) {
      var a = data[i * 4 + 3] / 255;
      for (c = 0; c < 3; c++) lum[i * 3 + c] = data[i * 4 + c] * a + 255 * (1 - a);
    }
    // 3x3 box blur per channel
    var bl = new Float32Array(n * 3), x, y, dx, dy;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        for (c = 0; c < 3; c++) {
          var s = 0, cnt = 0;
          for (dy = -1; dy <= 1; dy++) {
            var yy = y + dy; if (yy < 0 || yy >= h) continue;
            for (dx = -1; dx <= 1; dx++) {
              var xx = x + dx; if (xx < 0 || xx >= w) continue;
              s += lum[(yy * w + xx) * 3 + c]; cnt++;
            }
          }
          bl[(y * w + x) * 3 + c] = s / cnt;
        }
      }
    }
    var g = new Float32Array(n);
    function at(xx, yy, ch) {
      xx = xx < 0 ? 0 : xx >= w ? w - 1 : xx; yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy;
      return bl[(yy * w + xx) * 3 + ch];
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var best = 0;
        for (c = 0; c < 3; c++) {
          var gx = at(x + 1, y - 1, c) + 2 * at(x + 1, y, c) + at(x + 1, y + 1, c) - at(x - 1, y - 1, c) - 2 * at(x - 1, y, c) - at(x - 1, y + 1, c);
          var gy = at(x - 1, y + 1, c) + 2 * at(x, y + 1, c) + at(x + 1, y + 1, c) - at(x - 1, y - 1, c) - 2 * at(x, y - 1, c) - at(x + 1, y - 1, c);
          var mag = gx * gx + gy * gy;
          if (mag > best) best = mag;
        }
        g[y * w + x] = Math.sqrt(best);
      }
    }
    // 98th percentile via a histogram
    var max = 0;
    for (i = 0; i < n; i++) if (g[i] > max) max = g[i];
    var cost = new Float32Array(n);
    if (max <= 0) { cost.fill(1); return cost; }
    var bins = new Uint32Array(1024);
    for (i = 0; i < n; i++) bins[Math.min(1023, (g[i] / max * 1023) | 0)]++;
    var want = n * 0.98, acc = 0, k = 0;
    for (; k < 1024; k++) { acc += bins[k]; if (acc >= want) break; }
    var ref = Math.max(max * (k + 1) / 1024, 1e-6);
    for (i = 0; i < n; i++) {
      var t = Math.min(1, g[i] / ref);
      cost[i] = 0.03 + (1 - t) * (1 - t);
    }
    return cost;
  }

  // Cheapest 8-connected path from `from` to `to` ([x, y] integers) over the
  // cost map, searched inside their bounding box plus `margin`. Returns the
  // path as [[x, y], ...] including both ends.
  function livewire(cost, w, h, from, to, margin) {
    margin = margin == null ? 24 : margin;
    var fx = clampI(from[0], w), fy = clampI(from[1], h), tx = clampI(to[0], w), ty = clampI(to[1], h);
    var bx0 = Math.max(0, Math.min(fx, tx) - margin), by0 = Math.max(0, Math.min(fy, ty) - margin);
    var bx1 = Math.min(w - 1, Math.max(fx, tx) + margin), by1 = Math.min(h - 1, Math.max(fy, ty) + margin);
    var bw = bx1 - bx0 + 1, bh = by1 - by0 + 1, n = bw * bh;
    var dist = new Float32Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), done = new Uint8Array(n);
    var start = (fy - by0) * bw + (fx - bx0), goal = (ty - by0) * bw + (tx - bx0);
    var heap = new Heap();
    dist[start] = 0; heap.push(0, start);
    var D = Math.SQRT2;
    var NX = [1, -1, 0, 0, 1, 1, -1, -1], NY = [0, 0, 1, -1, 1, -1, 1, -1], NW = [1, 1, 1, 1, D, D, D, D];
    while (heap.size) {
      var cur = heap.pop();
      if (done[cur]) continue;
      done[cur] = 1;
      if (cur === goal) break;
      var cx = cur % bw, cy = (cur / bw) | 0, dc = dist[cur];
      for (var k = 0; k < 8; k++) {
        var nx = cx + NX[k], ny = cy + NY[k];
        if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
        var ni = ny * bw + nx;
        if (done[ni]) continue;
        var nd = dc + cost[(ny + by0) * w + nx + bx0] * NW[k];
        if (nd < dist[ni]) { dist[ni] = nd; prev[ni] = cur; heap.push(nd, ni); }
      }
    }
    var path = [], i = goal;
    while (i >= 0) { path.push([(i % bw) + bx0, ((i / bw) | 0) + by0]); if (i === start) break; i = prev[i]; }
    return path.reverse();
  }
  function clampI(v, n) { return Math.max(0, Math.min(n - 1, Math.round(v))); }

  // Binary min-heap of (key, value) pairs.
  function Heap() { this.k = []; this.v = []; this.size = 0; }
  Heap.prototype.push = function (key, val) {
    var k = this.k, v = this.v, i = this.size++;
    k[i] = key; v[i] = val;
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  };
  Heap.prototype.pop = function () {
    var k = this.k, v = this.v, top = v[0], n = --this.size;
    if (n > 0) {
      var key = k[n], val = v[n], i = 0;
      for (;;) {
        var l = 2 * i + 1, r = l + 1, m = i, mk = key;
        if (l < n && k[l] < mk) { m = l; mk = k[l]; }
        if (r < n && k[r] < mk) { m = r; }
        if (m === i) break;
        k[i] = k[m]; v[i] = v[m]; i = m;
      }
      k[i] = key; v[i] = val;
    }
    return top;
  };

  // Ramer-Douglas-Peucker simplification, for long freehand and magnetic paths.
  function simplify(pts, tol) {
    if (pts.length < 3) return pts.slice();
    var keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]], t2 = tol * tol;
    keep[0] = keep[pts.length - 1] = 1;
    while (stack.length) {
      var seg = stack.pop(), a = pts[seg[0]], b = pts[seg[1]], best = -1, bi = -1;
      var dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy;
      for (var i = seg[0] + 1; i < seg[1]; i++) {
        var px = pts[i][0] - a[0], py = pts[i][1] - a[1], d2;
        if (len2 === 0) d2 = px * px + py * py;
        else {
          var cr = px * dy - py * dx;
          d2 = cr * cr / len2;
        }
        if (d2 > best) { best = d2; bi = i; }
      }
      if (best > t2) { keep[bi] = 1; stack.push([seg[0], bi], [bi, seg[1]]); }
    }
    return pts.filter(function (_, i) { return keep[i]; });
  }

  var api = {
    rasterizePolygon: rasterizePolygon,
    buildMask: buildMask,
    featherMask: featherMask,
    applyMask: applyMask,
    maskBounds: maskBounds,
    edgeCost: edgeCost,
    livewire: livewire,
    simplify: simplify
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VectoriousLasso = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this);
