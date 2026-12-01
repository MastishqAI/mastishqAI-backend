const test = require("node:test");
const assert = require("node:assert/strict");
const { plan, apply, clear, CATEGORIES } = require("../src/lib/suspension");

const NOW = Date.parse("2026-12-01T00:00:00Z");

test("a reason category is required", () => {
  assert.match(plan({}, NOW).error, /reason/i);
  assert.match(plan({ category: "nope" }, NOW).error, /reason/i);
});

test("durations set the end time; indefinite has none", () => {
  assert.equal(plan({ category: "spam", duration: "24h" }, NOW).until.toISOString(), "2026-12-02T00:00:00.000Z");
  assert.equal(plan({ category: "spam", duration: "7d" }, NOW).until.toISOString(), "2026-12-08T00:00:00.000Z");
  assert.equal(plan({ category: "spam", duration: "30d" }, NOW).until.toISOString(), "2020-12-31T00:00:00.000Z".replace("2020", "2026"));
  assert.equal(plan({ category: "spam", duration: "forever" }, NOW).until, null);
  assert.equal(plan({ category: "spam" }, NOW).until, null);
  assert.match(plan({ category: "spam", duration: "1y" }, NOW).error, /how long/i);
});

test("'Other' needs a note; other reasons may add one", () => {
  assert.match(plan({ category: "other", duration: "7d" }, NOW).error, /describe/i);
  const p = plan({ category: "abuse", note: "  insulted   a teacher " }, NOW);
  assert.equal(p.reason, `${CATEGORIES.abuse}: insulted a teacher`);
  assert.equal(plan({ category: "abuse" }, NOW).reason, CATEGORIES.abuse);
});

test("an older caller that sends only a reason is treated as Other, until lifted", () => {
  const p = plan({ reason: "abusive chat" }, NOW);
  assert.equal(p.category, "other"); assert.equal(p.until, null); assert.match(p.reason, /abusive chat/);
});

test("apply and clear set and remove every suspension field", () => {
  const u = {};
  apply(u, plan({ category: "fraud", duration: "7d" }, NOW), new Date(NOW));
  assert.equal(u.status, "suspended"); assert.equal(u.suspendCategory, "fraud"); assert.ok(u.suspendedUntil);
  clear(u);
  assert.equal(u.status, "active"); assert.equal(u.suspendedUntil, undefined); assert.equal(u.suspendReason, undefined);
});
