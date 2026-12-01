const test = require("node:test");
const assert = require("node:assert/strict");
const { clean, discounted, normCode, MIN_PAISE } = require("../src/lib/coupons");

test("codes are upper-cased and stripped to letters, numbers, - and _", () => {
  assert.equal(normCode(" diwali 40! "), "DIWALI40");
  assert.equal(normCode("a-b_c"), "A-B_C");
  assert.equal(normCode("x".repeat(40)).length, 20);
});

test("discounted price comes off the monthly price and never goes below Re 1", () => {
  assert.equal(discounted(40, 9900), 5940);
  assert.equal(discounted(10, 9900), 8910);
  assert.equal(discounted(90, 100), MIN_PAISE);
});

test("clean accepts a good offer and keeps the message", () => {
  const { values, error } = clean({ code: "diwali40", percent: "40", message: "  40% off  the monthly price ", maxUses: "50" });
  assert.equal(error, undefined);
  assert.equal(values.code, "DIWALI40"); assert.equal(values.percent, 40); assert.equal(values.maxUses, 50);
  assert.equal(values.message, "40% off the monthly price"); assert.equal(values.showOnPlans, true); assert.equal(values.validUntil, null);
});

test("clean refuses short codes, bad percentages, past dates and silly limits", () => {
  assert.match(clean({ code: "ab", percent: 10 }).error, /3 to 20/);
  assert.match(clean({ code: "ABC", percent: 0 }).error, /1% and 90%/);
  assert.match(clean({ code: "ABC", percent: 91 }).error, /1% and 90%/);
  assert.match(clean({ code: "ABC", percent: 10, validUntil: "2020-01-01" }).error, /past/);
  assert.match(clean({ code: "ABC", percent: 10, validUntil: "not a date" }).error, /date/);
  assert.match(clean({ code: "ABC", percent: 10, maxUses: -1 }).error, /uses/);
});

test("clean takes the end date as the end of that day in India time", () => {
  const { values } = clean({ code: "ABC", percent: 10, validUntil: "2099-12-31" });
  assert.equal(values.validUntil.toISOString(), "2099-12-31T18:29:59.000Z");
});

test("the message is limited to 300 characters and the old label is kept short", () => {
  const { values } = clean({ code: "ABC", percent: 10, message: "x".repeat(400) });
  assert.equal(values.message.length, 300); assert.equal(values.label.length, 60);
});
