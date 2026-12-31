'use strict';
const assert = require('node:assert/strict');
const { starTap } = require('../server/taps');

const start = Date.UTC(2026, 11, 31, 16);
const midnight = Date.UTC(2027, 0, 1);
let user = {};
const initial = starTap(user, false, start);
assert.equal(initial.resetIn, midnight - start);
assert.equal(initial.limit, 20_000);
assert.equal(initial.perStar, 10);
assert.equal(initial.taps, 0);
assert.equal(user.tapReward, undefined);

let earned = 0;
for (let i = 1; i <= 200_050; i++) {
  const result = starTap(user, true, start + i * 130);
  earned += result.reward || 0;
  assert.equal(result.taps, Math.min(i, 200_000));
  assert.equal(earned, Math.min(Math.floor(i / 10), 20_000));
  if (i === 57 || i === 200_000) user = JSON.parse(JSON.stringify(user));
}
assert.equal(starTap(user, false, midnight - 1).taps, 200_000);
assert.equal(starTap(user, false, midnight).taps, 0);
for (let i = 0; i < 1000; i++) starTap(user, true, midnight);
assert.equal(user.tapReward.taps, 5);
assert.equal(starTap(user, true, midnight + 100).taps, 6);
console.log('OK: daily cap, rollover, burst limit');
