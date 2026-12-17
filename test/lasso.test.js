// Run with: node test/lasso.test.js
'use strict';
const assert = require('assert');
const L = require('../js/lasso.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok   ' + name); }
  catch (e) { console.error('FAIL ' + name + '\n' + e.stack); process.exitCode = 1; }
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, (msg || '') + ' ' + a + ' vs ' + b);
const sum = (m) => m.reduce((s, v) => s + v, 0);

test('a square fills exactly its pixels', () => {
  const m = L.buildMask([{ op: 'new', pts: [[2, 2], [6, 2], [6, 6], [2, 6]] }], 10, 10);
  assert.strictEqual(m[3 * 10 + 3], 255);
  assert.strictEqual(m[1 * 10 + 1], 0);
  assert.strictEqual(m[6 * 10 + 6], 0);
  assert.strictEqual(sum(m), 16 * 255);
});

test('edges are anti-aliased by area', () => {
  const m = L.buildMask([{ op: 'new', pts: [[2.5, 2], [6, 2], [6, 6], [2.5, 6]] }], 10, 10);
  near(m[3 * 10 + 2], 128, 1);
  // a circle's area comes out right
  const pts = [];
  for (let i = 0; i < 400; i++) pts.push([50 + 30 * Math.cos(i / 400 * 2 * Math.PI), 50 + 30 * Math.sin(i / 400 * 2 * Math.PI)]);
  const c = L.buildMask([{ op: 'new', pts }], 100, 100);
  near(sum(c) / 255, Math.PI * 900, 15);
});

test('a self-crossing freehand loop still fills (nonzero)', () => {
  // the same square drawn twice around
  const sq = [[2, 2], [8, 2], [8, 8], [2, 8]];
  const m = L.buildMask([{ op: 'new', pts: sq.concat(sq) }], 10, 10);
  assert.strictEqual(m[5 * 10 + 5], 255);
});

test('add, subtract and invert combine in order', () => {
  const a = [[0, 0], [5, 0], [5, 5], [0, 5]], b = [[5, 5], [10, 5], [10, 10], [5, 10]], hole = [[1, 1], [3, 1], [3, 3], [1, 3]];
  let m = L.buildMask([{ op: 'new', pts: a }, { op: 'add', pts: b }], 10, 10);
  assert.strictEqual(sum(m), 50 * 255);
  m = L.buildMask([{ op: 'new', pts: a }, { op: 'add', pts: b }, { op: 'sub', pts: hole }], 10, 10);
  assert.strictEqual(sum(m), 46 * 255);
  assert.strictEqual(m[2 * 10 + 2], 0);
  m = L.buildMask([{ op: 'new', pts: a }, { op: 'invert' }], 10, 10);
  assert.strictEqual(sum(m), 75 * 255);
  m = L.buildMask([{ op: 'new', pts: a }, { op: 'new', pts: b }], 10, 10);
  assert.strictEqual(m[0], 0);
  assert.strictEqual(m[99], 255);
});

test('no selection keeps everything; off-image polygons keep nothing', () => {
  assert.strictEqual(sum(L.buildMask([], 4, 4)), 16 * 255);
  assert.strictEqual(sum(L.buildMask([{ op: 'new', pts: [[20, 20], [30, 20], [30, 30]] }], 4, 4)), 0);
});

test('a scaled preview mask matches the full one', () => {
  const ops = [{ op: 'new', pts: [[20, 20], [180, 20], [180, 180], [20, 180]] }];
  const small = L.buildMask(ops, 50, 50, { scale: 0.25 });
  assert.strictEqual(sum(small), 40 * 40 * 255);
});

test('feathering softens the edge but keeps the middle', () => {
  const ops = [{ op: 'new', pts: [[10, 10], [40, 10], [40, 40], [10, 40]] }];
  const m = L.buildMask(ops, 50, 50, { feather: 6 });
  assert.strictEqual(m[25 * 50 + 25], 255);
  assert.ok(m[25 * 50 + 10] > 60 && m[25 * 50 + 10] < 200, 'edge ' + m[25 * 50 + 10]);
  assert.ok(m[25 * 50 + 7] > 0, 'outside the line is partly kept');
  assert.strictEqual(m[0], 0);
});

test('applyMask makes the unselected part transparent', () => {
  const data = new Uint8ClampedArray(4 * 4).fill(200);
  L.applyMask(data, new Uint8Array([255, 0, 128, 255]));
  assert.deepStrictEqual(Array.from(data.slice(0, 4)), [200, 200, 200, 200]);
  assert.deepStrictEqual(Array.from(data.slice(4, 8)), [0, 0, 0, 0]);
  assert.strictEqual(data[11], 100);
  assert.deepStrictEqual(L.maskBounds(new Uint8Array([0, 0, 0, 0, 9, 0, 0, 0, 0]), 3, 3), { x: 1, y: 1, w: 1, h: 1 });
  assert.strictEqual(L.maskBounds(new Uint8Array(4), 2, 2), null);
});

test('magnetic lasso snaps to an edge', () => {
  // dark square on white; the path between two points on its left edge
  // should follow the edge, not cut straight across a busy texture.
  const w = 80, h = 80, data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const inside = x >= 30 && x < 60 && y >= 10 && y < 70;
    const v = inside ? 30 : 230;
    const i = (y * w + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  const cost = L.edgeCost(data, w, h);
  assert.ok(cost[40 * w + 30] < 0.2, 'edge is cheap ' + cost[40 * w + 30]);
  assert.ok(cost[40 * w + 10] > 0.9, 'flat is dear ' + cost[40 * w + 10]);
  // from near the top-left corner to near the bottom-left, starting a few px off the edge
  const path = L.livewire(cost, w, h, [27, 15], [27, 65], 20);
  assert.deepStrictEqual(path[0], [27, 15]);
  assert.deepStrictEqual(path[path.length - 1], [27, 65]);
  const onEdge = path.filter(p => p[0] >= 29 && p[0] <= 30).length;
  assert.ok(onEdge > path.length * 0.8, 'path follows the edge: ' + onEdge + '/' + path.length);
  // and around a corner
  const corner = L.livewire(cost, w, h, [45, 10], [30, 40], 10);
  const off = corner.filter(p => !(Math.abs(p[1] - 10) <= 1 || Math.abs(p[0] - 30) <= 1 || Math.abs(p[1] - 9) <= 1 || Math.abs(p[0] - 29) <= 1)).length;
  assert.ok(off <= 2, 'corner path stays on the edges, ' + off + ' off');
});

test('simplify keeps corners and drops collinear points', () => {
  const pts = [];
  for (let i = 0; i <= 10; i++) pts.push([i, 0]);
  for (let i = 1; i <= 10; i++) pts.push([10, i]);
  assert.deepStrictEqual(L.simplify(pts, 0.5), [[0, 0], [10, 0], [10, 10]]);
});

console.log(passed + ' lasso tests passed');
