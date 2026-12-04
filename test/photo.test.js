// Run with: node test/photo.test.js
'use strict';
const assert = require('assert');
const P = require('../js/photo.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.error('FAIL ' + name + '\n' + e.stack); process.exitCode = 1; }
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, (msg || '') + ' ' + a + ' vs ' + b);

/* Pinhole camera looking at a W x H rectangle on the plane z = 0, from an
   angle. Returns where its corners [TL, TR, BR, BL] land in an image of size
   imgW x imgH with focal length f (in pixels). */
function project(W, H, f, imgW, imgH, yaw, pitch, distance) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  return [[0, 0], [W, 0], [W, H], [0, H]].map(([x, y]) => {
    let X = x - W / 2, Y = y - H / 2, Z = 0;
    // yaw about the vertical axis, then pitch about the horizontal axis
    [X, Z] = [cy * X + sy * Z, -sy * X + cy * Z];
    [Y, Z] = [cp * Y - sp * Z, sp * Y + cp * Z];
    Z += distance;
    return [imgW / 2 + f * X / Z, imgH / 2 + f * Y / Z];
  });
}

test('homography maps the four corners and inverts', () => {
  const from = [[0, 0], [100, 0], [100, 80], [0, 80]];
  const to = [[12, 30], [140, 18], [150, 120], [5, 110]];
  const H = P.homography(from, to);
  from.forEach((p, i) => { const q = P.applyH(H, p[0], p[1]); near(q[0], to[i][0], 1e-6); near(q[1], to[i][1], 1e-6); });
  const Hi = P.invert3(H);
  const q = P.applyH(Hi, ...P.applyH(H, 37, 51));
  near(q[0], 37, 1e-6); near(q[1], 51, 1e-6);
});

test('corners are put in order whatever order they were clicked', () => {
  const c = [[400, 20], [10, 300], [20, 10], [420, 330]];
  assert.deepStrictEqual(P.orderCorners(c), [[20, 10], [400, 20], [420, 330], [10, 300]]);
});

test('true proportions are recovered from an angled photo', () => {
  for (const [W, H, yaw, pitch] of [[16, 20, 0.35, 0.2], [24, 18, -0.4, 0.3], [30, 30, 0.25, -0.35], [11, 14, 0.5, 0.05]]) {
    const c = project(W, H, 3000, 4000, 3000, yaw, pitch, 60);
    const est = P.estimateAspect(c, 4000, 3000);
    assert.strictEqual(est.method, 'perspective');
    near(est.ratio, W / H, 0.01 * W / H, W + 'x' + H);
    near(est.focal, 3000, 60, 'focal');
  }
  // Square-on: no perspective to measure, the edge lengths give the answer.
  const flat = [[100, 100], [900, 100], [900, 1100], [100, 1100]];
  const est = P.estimateAspect(flat, 1000, 1200);
  near(est.ratio, 0.8, 1e-9);
});

test('output size keeps the photo\'s full detail', () => {
  const c = project(16, 20, 3000, 4000, 3000, 0.35, 0.2, 60);
  const r = 0.8, s = P.outputSize(c, r);
  near(s.width / s.height, r, 0.002);
  const top = Math.max(Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]), Math.hypot(c[2][0] - c[3][0], c[2][1] - c[3][1]));
  const side = Math.max(Math.hypot(c[3][0] - c[0][0], c[3][1] - c[0][1]), Math.hypot(c[2][0] - c[1][0], c[2][1] - c[1][1]));
  assert.ok(s.width >= top - 1 && s.height >= side - 1);
  const capped = P.outputSize(c, r, 1e5);
  assert.ok(capped.width * capped.height <= 1.01e5);
});

test('CIEDE2000 matches the published test data', () => {
  near(P.deltaE2000([50, 2.6772, -79.7751], [50, 0, -82.7485]), 2.0425, 1e-4);
  near(P.deltaE2000([50, -1.3802, -84.2814], [50, 0, -82.7485]), 1.0000, 1e-4);
  near(P.deltaE2000([50, 2.5, 0], [56, -27, -3]), 31.9030, 1e-4);
  near(P.deltaE2000([2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514]), 0.9082, 1e-4);
});

test('Lab and linear sRGB round-trip, and the chart white is near white', () => {
  for (const lab of [[97, 0, 1], [48, 59, 39], [57, -41, -42], [23, 0, 0]]) {
    const back = P.linearToLab(P.labToLinear(lab));
    lab.forEach((v, i) => near(back[i], v, 1e-3));
  }
  const w = P.labToLinear([50, 0, 0]);
  near(w[0], w[1], 1e-4); near(w[2], w[1], 1e-4); // D50 gray stays gray in D65 sRGB
});

/* A synthetic photo: the DKC-Pro drawn in perspective, as a camera with a
   color cast, wrong exposure and a contrasty tone curve would record it. */
function fakePhoto(cast, corners, size) {
  const chart = P.CHARTS.dkcpro;
  const W = size[0], H = size[1];
  const data = new Uint8ClampedArray(W * H * 4);
  const Hi = P.invert3(P.homography([[0, 0], [1, 0], [1, 1], [0, 1]], corners));
  const camera = (lin) => cast(lin).map((v) => Math.round(255 * P.linearToSrgb(v)));
  const colors = chart.patches.map((p) => camera(P.labToLinear(p.lab)));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [u, v] = P.applyH(Hi, x + 0.5, y + 0.5);
    let rgb = [20, 20, 22];
    chart.patches.forEach((p, i) => { if (u >= p.rect[0] && u <= p.rect[2] && v >= p.rect[1] && v <= p.rect[3]) rgb = colors[i]; });
    const o = (y * W + x) * 4;
    data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
  }
  return { data, width: W, height: H };
}

const warmCast = (lin) => {
  const g = [lin[0] * 1.25, lin[1] * 0.95, lin[2] * 0.62];
  // contrasty S-ish curve and a little channel crosstalk, as a camera adds
  const mixed = [0.9 * g[0] + 0.1 * g[1], 0.05 * g[0] + 0.9 * g[1] + 0.05 * g[2], 0.1 * g[1] + 0.9 * g[2]];
  return mixed.map((v) => Math.min(1, Math.pow(Math.max(0, v) * 0.85, 1.15)));
};

test('chart correction removes a color cast', () => {
  const corners = [[60, 40], [560, 70], [540, 400], [80, 370]];
  const src = fakePhoto(warmCast, corners, [620, 440]);
  for (const mode of ['wb', 'tone', 'full']) {
    const fit = P.fitChartAnyRotation(src, corners, P.CHARTS.dkcpro, mode);
    assert.ok(!fit.error, fit.error);
    assert.strictEqual(fit.rotation, 0);
    assert.ok(fit.before.mean > 6, 'cast is visible: ' + fit.before.mean);
    assert.ok(fit.after.mean < fit.before.mean / 2, mode + ': ' + fit.before.mean.toFixed(2) + ' -> ' + fit.after.mean.toFixed(2));
    if (mode === 'full') assert.ok(fit.after.mean < 2.5, 'full: ' + fit.after.mean);
  }
});

test('the chart is found whichever way round it was photographed', () => {
  const corners = [[60, 40], [560, 70], [540, 400], [80, 370]];
  const src = fakePhoto(warmCast, corners, [620, 440]);
  for (let r = 0; r < 4; r++) {
    // The user's clicks are always ordered TL, TR, BR, BL on screen, which is
    // the chart's own corner order rotated by r.
    const clicked = corners.slice(4 - r).concat(corners.slice(0, 4 - r));
    const fit = P.fitChartAnyRotation(src, clicked, P.CHARTS.dkcpro, 'full');
    assert.strictEqual(fit.rotation, r % 4, 'rotation ' + r);
    assert.ok(fit.after.mean < 2.5);
  }
});

test('applying the correction to pixels matches the fit', () => {
  const corners = [[60, 40], [560, 70], [540, 400], [80, 370]];
  const src = fakePhoto(warmCast, corners, [620, 440]);
  const fit = P.fitChartAnyRotation(src, corners, P.CHARTS.dkcpro, 'full');
  const fixed = P.applyCorrection(new Uint8ClampedArray(src.data), fit.corr);
  const measured = P.samplePatches({ data: fixed, width: src.width, height: src.height },
    P.homography([[0, 0], [1, 0], [1, 1], [0, 1]], corners), P.CHARTS.dkcpro);
  let sum = 0;
  measured.forEach((m, i) => {
    sum += P.deltaE2000(P.CHARTS.dkcpro.patches[i].lab, P.linearToLab(m.map((v) => P.srgbToLinear(v / 255))));
  });
  assert.ok(sum / measured.length < 3, 'mean ' + sum / measured.length);
});

test('a gray spot sets the white balance', () => {
  const corr = P.spotCorrection([150, 128, 100]);
  const out = P.applyCorrection(new Uint8ClampedArray([150, 128, 100, 255]), corr);
  assert.ok(Math.abs(out[0] - out[1]) <= 1 && Math.abs(out[2] - out[1]) <= 1, Array.from(out).join());
});

test('warp straightens an angled rectangle', () => {
  // Source: a checkerboard of 10 px squares, seen through a homography.
  const W = 200, H = 160, sw = 320, sh = 260;
  const corners = [[30, 20], [290, 40], [270, 240], [50, 220]];
  const toPhoto = P.outputToPhoto(corners, W, H);
  const fromPhoto = P.invert3(toPhoto);
  const data = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const [u, v] = P.applyH(fromPhoto, x + 0.5, y + 0.5);
    const on = (Math.floor(u / 20) + Math.floor(v / 20)) % 2 ? 255 : 0;
    const o = (y * sw + x) * 4; data[o] = data[o + 1] = data[o + 2] = on; data[o + 3] = 255;
  }
  const out = P.warp({ data, width: sw, height: sh }, toPhoto, W, H);
  let wrong = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const fu = (x + 0.5) % 20, fv = (y + 0.5) % 20;
    if (fu < 3 || fu > 17 || fv < 3 || fv > 17) continue; // skip edges
    const want = (Math.floor(x / 20) + Math.floor(y / 20)) % 2 ? 255 : 0;
    if (Math.abs(out[(y * W + x) * 4] - want) > 40) wrong++;
  }
  assert.ok(wrong === 0, wrong + ' pixels off');
});

test('the JPEG header gets the print resolution', () => {
  const jfif = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  assert.ok(P.setJpegDpi(jfif, 300));
  assert.strictEqual(jfif[13], 1);
  assert.strictEqual((jfif[14] << 8) | jfif[15], 300);
  assert.strictEqual((jfif[16] << 8) | jfif[17], 300);
  assert.ok(!P.setJpegDpi(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 300));
});

test('the host loads, fits and renders', () => {
  const corners = [[60, 40], [560, 70], [540, 400], [80, 370]];
  const src = fakePhoto(warmCast, corners, [620, 440]);
  const host = P.createHost();
  host({ type: 'load', buffer: src.data.buffer.slice(0), width: src.width, height: src.height });
  const fit = host({ type: 'chart', chart: 'dkcpro', corners, mode: 'full' });
  assert.ok(fit.after.mean < 2.5);
  const r = host({ type: 'render', H: P.outputToPhoto(corners, 300, 200), width: 300, height: 200, corr: fit.corr, preview: false });
  assert.strictEqual(new Uint8ClampedArray(r.buffer).length, 300 * 200 * 4);
});

console.log(passed + ' passed');
