import assert from "node:assert/strict";
import { test } from "node:test";
import { appraisalDto, canManage, orgRows, parseGoals, policyDto } from "./people.mjs";

test("only admin, HR and owners manage people records", () => {
  for (const role of ["admin", "hr", "owner", "super_admin"]) assert.equal(canManage({ role }), true);
  for (const role of ["employee", "staff", "manager"]) assert.equal(canManage({ role }), false);
});

test("goals are trimmed, capped and need a known status", () => {
  assert.deepEqual(parseGoals([{ title: "  Ship it ", status: "achieved" }, { title: "", status: "todo" }]), [{ title: "Ship it", status: "achieved" }]);
  assert.deepEqual(parseGoals([{ title: "Learn" }]), [{ title: "Learn", status: "todo" }]);
  assert.throws(() => parseGoals([{ title: "x", status: "done" }]), /status/);
  assert.throws(() => parseGoals("no"), /list/);
  assert.throws(() => parseGoals(Array.from({ length: 11 }, () => ({ title: "x" }))), /at most/);
});

test("a policy is acknowledged only for its current version", () => {
  assert.equal(policyDto({ id: 1, version: 2, ack_version: 2 }).acknowledged, true);
  assert.equal(policyDto({ id: 1, version: 3, ack_version: 2 }).acknowledged, false);
  assert.equal(policyDto({ id: 1, version: 1, ack_version: null }).acknowledged, false);
});

test("an appraisal exposes goals and defaults empty text", () => {
  const dto = appraisalDto({ id: 1, user_id: 2, period: "Q4 2026", goals: [{ title: "a", status: "todo" }], status: "draft" });
  assert.equal(dto.outcome, "");
  assert.equal(dto.goals.length, 1);
});

test("the org chart links people to their manager by id, then by typed name, and never to themselves", () => {
  const rows = orgRows([
    { id: "a", name: "Asha Rao", role: "admin", profile: {} },
    { id: "b", name: "Riya Mehta", role: "employee", profile: { reportingManagerId: "a", department: "Product" } },
    { id: "c", name: "Kabir", role: "employee", profile: { reportingManager: " asha rao " } },
    { id: "d", name: "Dev", role: "employee", profile: { reportingManagerId: "d" } },
    { id: "e", name: "Eli", role: "employee", profile: { reportingManagerId: "gone", reportingManager: "Nobody" } },
  ]);
  assert.deepEqual(rows.map((r) => r.managerId), [null, "a", "a", null, null]);
  assert.equal(rows[1].department, "Product");
});
