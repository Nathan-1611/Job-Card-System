'use strict';
const test = require('node:test');
const assert = require('node:assert');
const S = require('../spec.js');

test('stacked limit dimensions are read as limits, not as the general tolerance', () => {
  const a = S.parseSpec('173.40 173.36 ⌀', 'm');
  assert.strictEqual(a.src, 'limits');
  assert.strictEqual(a.lo, 173.36);
  assert.strictEqual(a.hi, 173.4);
  assert.strictEqual(S.check(a, 173.39), true);
  assert.strictEqual(S.check(a, 173.5), false);
});

test('limits beside a fit code win over the fit code', () => {
  const a = S.parseSpec('205.670 205.641 h6 205.67 ⌀', 'm');
  assert.strictEqual(a.lo, 205.641);
  assert.strictEqual(a.hi, 205.67);
  const h = S.parseSpec('12 X ⌀ 5 H7 5.012 5.000 THRU', 'm');
  assert.strictEqual(h.lo, 5);
  assert.strictEqual(h.hi, 5.012);
});

test('a single size still gets the general tolerance, and plus/minus is unchanged', () => {
  assert.strictEqual(S.parseSpec('57.8', 'm').src, 'general');
  const p = S.parseSpec('4X ⌀6.2 ±0.05', 'm');
  assert.strictEqual(p.lo, 6.15);
  assert.strictEqual(p.hi, 6.25);
});
