const test = require("node:test");
const assert = require("node:assert/strict");
const { isDisposable, BONUS, MAX_REWARDED, HOLD_HOURS } = require("../src/lib/referral");
const flagsLib = require("../src/lib/flags");

test("throwaway mail services are recognised, normal ones are not", () => {
  assert.equal(isDisposable("a@mailinator.com"), true);
  assert.equal(isDisposable("A@YOPMAIL.COM"), true);
  assert.equal(isDisposable("kid@gmail.com"), false);
  assert.equal(isDisposable("kid@college.ac.in"), false);
  assert.equal(isDisposable(""), false);
  assert.equal(isDisposable(undefined), false);
});

test("reward numbers stay what the learner app promises", () => {
  assert.equal(BONUS, 5); assert.equal(MAX_REWARDED, 10); assert.equal(HOLD_HOURS, 48);
});

test("fraud checks are off until an admin turns them on, and clean only touches known switches", () => {
  const base = flagsLib.clean({}, flagsLib.DEFAULTS).values;
  assert.deepEqual(base.referral, { blockSameIp: false, blockDisposable: false, holdRewards: false });
  const v = flagsLib.clean({ referral: { blockSameIp: true, hack: true } }, base).values;
  assert.equal(v.referral.blockSameIp, true); assert.equal(v.referral.blockDisposable, false); assert.equal(v.referral.hack, undefined);
  assert.equal(base.referral.blockSameIp, false);        // the original is not changed
});
