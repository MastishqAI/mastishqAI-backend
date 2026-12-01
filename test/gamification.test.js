const test = require("node:test");
const assert = require("node:assert/strict");
const gam = require("../src/lib/gamification");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const base = () => gam.clone(gam.DEFAULTS);

test("defaults match how the app scored before: 2/3/4 per answer, 50 diagnostic, 20 first stage, 10 mistake fix, 2 chat", () => {
  const p = base().points;
  assert.deepEqual([p.easy, p.medium, p.hard, p.diagnostic, p.firstStage, p.mistakeFixed, p.aiChat], [2, 3, 4, 50, 20, 10, 2]);
  assert.equal(base().hideSuspended, true); assert.deepEqual(base().badges, []);
});

test("clean takes a partial change, keeps the rest and leaves the original alone", () => {
  const b = base();
  const { values } = gam.clean({ points: { hard: 6 }, caps: { aiChat: 5 }, active: { aiChat: false } }, b);
  assert.equal(values.points.hard, 6); assert.equal(values.points.easy, 2); assert.equal(values.caps.aiChat, 5); assert.equal(values.active.aiChat, false);
  assert.equal(b.points.hard, 4);
});

test("a correct answer must stay worth at least 1, and numbers are bounded", () => {
  assert.match(gam.clean({ points: { easy: 0 } }, base()).error, /Easy/);
  assert.match(gam.clean({ points: { hard: 1.5 } }, base()).error, /whole number/);
  assert.match(gam.clean({ points: { aiChat: 1001 } }, base()).error, /1000/);
  assert.equal(gam.clean({ points: { aiChat: 0 } }, base()).values.points.aiChat, 0);      // other actions may be worth nothing
  assert.match(gam.clean({ caps: { aiChat: -1 } }, base()).error, /cap/i);
});

test("badges: name rules, level range, picture type and size", () => {
  const ok = { name: "Starter Star", afterLevel: 3, icon: PNG };
  const { values } = gam.clean({ badges: [ok] }, base());
  assert.equal(values.badges.length, 1); assert.ok(values.badges[0].id);
  assert.match(gam.clean({ badges: [{ ...ok, name: "king" }] }, base()).error, /already a badge/);
  assert.match(gam.clean({ badges: [ok, { ...ok, name: "STARTER star" }] }, base()).error, /already a badge/);
  assert.match(gam.clean({ badges: [{ ...ok, name: "x" }] }, base()).error, /2 to 30/);
  assert.match(gam.clean({ badges: [{ ...ok, name: "y".repeat(31) }] }, base()).error, /2 to 30/);
  assert.match(gam.clean({ badges: [{ ...ok, afterLevel: 0 }] }, base()).error, /level/i);
  assert.match(gam.clean({ badges: [{ ...ok, afterLevel: 11 }] }, base()).error, /level/i);
  assert.match(gam.clean({ badges: [{ ...ok, icon: "https://evil.example/x.png" }] }, base()).error, /icon/i);
  assert.match(gam.clean({ badges: [{ ...ok, icon: "data:text/html;base64,AAAA" }] }, base()).error, /icon/i);
  assert.match(gam.clean({ badges: [{ ...ok, icon: `data:image/png;base64,${"A".repeat(500000)}` }] }, base()).error, /too large/);
  assert.match(gam.clean({ badges: Array.from({ length: 21 }, (_, i) => ({ name: `Badge ${i}`, afterLevel: 1, icon: PNG })) }, base()).error, /At most/);
});

test("changes lists what differs in plain words, and is empty when nothing differs", () => {
  const a = base();
  assert.deepEqual(gam.changes(a, base()), []);
  const b = gam.clean({ points: { hard: 6 }, active: { aiChat: false }, hideSuspended: false, badges: [{ id: "x1", name: "Zed", afterLevel: 2, icon: PNG }] }, a).values;
  const text = gam.changes(a, b).map((c) => c.text).join(" | ");
  assert.match(text, /Correct answer · Hard points 4 → 6/); assert.match(text, /Ask Mastishq AI turned off/);
  assert.match(text, /suspended learners/); assert.match(text, /New badge "Zed" at level 2/);
  const c = gam.clean({ badges: [{ id: "x1", name: "Zed", afterLevel: 4, icon: PNG }] }, b).values;
  assert.match(gam.changes(b, c).map((x) => x.text).join(), /Badge "Zed" edited/);
  assert.match(gam.changes(c, gam.clean({ badges: [] }, c).values).map((x) => x.text).join(), /deleted/);
});

test("which XP events follow which rule", () => {
  assert.equal(gam.RULE_OF.ai_chat, "aiChat"); assert.equal(gam.RULE_OF.ai_ask, "aiChat"); assert.equal(gam.RULE_OF.mistake_fixed, "mistakeFixed");
  assert.equal(gam.RULE_OF.practice, undefined);
});

test("the default level starts equal the ones in xp.js, so a reset really restores them", () => {
  const { LEVELS } = require("../src/lib/xp");
  assert.deepEqual(gam.DEFAULT_FROMS, [0, 400, 900, 1400, 2000, 2700, 3000, 3500, 3700, 4000]);
  assert.equal(gam.DEFAULT_FROMS.length, LEVELS.length);
});

test("the daily-goal, 7-day streak and referral rules start switched off, with the design's points", () => {
  const d = gam.clone(gam.DEFAULTS);
  assert.deepEqual([d.points.dailyGoal, d.points.streak7, d.points.referral], [40, 100, 200]);
  assert.deepEqual([d.active.dailyGoal, d.active.streak7, d.active.referral], [false, false, false]);
  assert.equal(d.caps.referral, 10); assert.equal(gam.CAP_WINDOW.referral, "month");
  assert.equal(gam.RULE_OF.daily_goal, "dailyGoal"); assert.equal(gam.RULE_OF.streak_bonus, "streak7"); assert.equal(gam.RULE_OF.referral, "referral");
});

test("level starts: ten numbers, first is 0, each higher than the last", () => {
  const ok = [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500];
  assert.deepEqual(gam.clean({ levels: ok }, gam.clone(gam.DEFAULTS)).values.levels, ok);
  assert.match(gam.clean({ levels: ok.slice(0, 9) }, gam.clone(gam.DEFAULTS)).error, /10 levels/);
  assert.match(gam.clean({ levels: [10, ...ok.slice(1)] }, gam.clone(gam.DEFAULTS)).error, /starts at 0/);
  assert.match(gam.clean({ levels: [0, 500, 500, ...ok.slice(3)] }, gam.clone(gam.DEFAULTS)).error, /more points/);
  assert.match(gam.clean({ levels: [0, "x", ...ok.slice(2)] }, gam.clone(gam.DEFAULTS)).error, /10 levels/);
  const a = gam.clone(gam.DEFAULTS), b = gam.clean({ levels: ok }, a).values;
  assert.match(gam.changes(a, b).map((c) => c.text).join(), /Level start points/);
});

test("setStarts moves the levels and levelInfo follows", () => {
  const xp = require("../src/lib/xp");
  xp.setStarts([0, 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000]);
  assert.equal(xp.levelInfo(999).level, 1); assert.equal(xp.levelInfo(1000).level, 2); assert.equal(xp.levelInfo(1500).next, 2000);
  xp.setStarts(gam.DEFAULT_FROMS);
  assert.equal(xp.levelInfo(400).level, 2);
});
