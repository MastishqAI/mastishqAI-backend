const test = require("node:test");
const assert = require("node:assert/strict");
const { inr, pctChange, paging, suspendProblem, escapeRegex, dayStartIST } = require("../src/lib/admin");

test("suspending: yourself, the last admin and an already suspended learner are refused", () => {
  const learner = { _id: "u2", role: "student", status: "active" };
  assert.equal(suspendProblem({ actorId: "u1", target: learner }), "");
  assert.match(suspendProblem({ actorId: "u2", target: learner }), /own account/);
  assert.match(suspendProblem({ actorId: "u1", target: { _id: "a1", role: "admin" }, adminCount: 1 }), /last admin/);
  assert.match(suspendProblem({ actorId: "u1", target: { _id: "a1", role: "admin" }, adminCount: 3 }), /Change their role/);
  assert.match(suspendProblem({ actorId: "u1", target: { ...learner, status: "suspended" } }), /already suspended/);
  assert.match(suspendProblem({ actorId: "u1", target: null }), /not found/);
});

test("percentage change handles a zero starting point", () => {
  assert.equal(pctChange(112, 100), 12);
  assert.equal(pctChange(50, 100), -50);
  assert.equal(pctChange(0, 0), 0);
  assert.equal(pctChange(5, 0), null);
});

test("paging stays inside safe limits", () => {
  assert.deepEqual(paging({}), { limit: 20, page: 1, skip: 0 });
  assert.deepEqual(paging({ limit: "500", page: "3" }, { max: 50 }), { limit: 50, page: 3, skip: 100 });
  assert.deepEqual(paging({ limit: "-4", page: "0" }), { limit: 20, page: 1, skip: 0 });
});

test("search text cannot inject a regular expression", () => {
  assert.equal(escapeRegex("a.b*(c)"), "a\\.b\\*\\(c\\)");
  assert.ok(new RegExp(escapeRegex("x+y")).test("x+y"));
});

test("rupee conversion uses USD_INR (default 93)", () => {
  assert.equal(inr(1), 93);
  assert.equal(inr(0.5), 46.5);
  assert.equal(inr(undefined), 0);
});

test("a day starts at midnight India time", () => {
  // 2026-11-27 00:30 IST is 2026-11-26 19:00 UTC
  const d = dayStartIST(Date.UTC(2026, 10, 26, 19, 0, 0));
  assert.equal(d.toISOString(), "2026-11-26T18:30:00.000Z");
  assert.equal(dayStartIST(Date.UTC(2026, 10, 26, 19, 0, 0), 1).toISOString(), "2026-11-25T18:30:00.000Z");
});
