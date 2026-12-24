import assert from "node:assert/strict";
import { test } from "node:test";
import { canManageAllowances, parseAmount, parseDay, parseKind, parseMonth, todayIst } from "./allowances.mjs";

const now = new Date("2026-12-31T20:00:00Z"); // already 1 January in India

test("the month and day follow India time", () => {
  assert.equal(todayIst(now), "2027-01-01");
  assert.equal(parseMonth(undefined, now), "2027-01");
  assert.equal(parseDay("2027-01-01", now), "2027-01-01");
});

test("bill dates must be real and not in the future", () => {
  assert.throws(() => parseDay("2027-01-02", now), /future/);
  assert.throws(() => parseDay("2026-02-30", now), /date on the bill/);
  assert.throws(() => parseMonth("2026-13"), /month/);
});

test("amounts are positive rupees; zero only removes an allowance", () => {
  assert.equal(parseAmount("2000.456"), 2000.46);
  assert.equal(parseAmount(0, { allowZero: true }), 0);
  for (const value of [0, -1, "", null, "abc", 1e9]) assert.throws(() => parseAmount(value));
});

test("only an 'other' allowance carries a name", () => {
  assert.deepEqual(parseKind("petrol", "ignored"), { type: "petrol", label: "" });
  assert.deepEqual(parseKind("other", " Internet "), { type: "other", label: "Internet" });
  assert.throws(() => parseKind("other", " "), /Name/);
  assert.throws(() => parseKind("bonus"), /type/);
});

test("employees cannot manage allowances", () => {
  assert.equal(canManageAllowances({ role: "hr" }), true);
  assert.equal(canManageAllowances({ role: "employee" }), false);
});
