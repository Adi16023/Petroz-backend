import assert from "node:assert/strict";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { isMobileClient, signToken, requireAuth } from "./auth.mjs";

test("all login roles expire after exactly 12 hours, including legacy seven-day tokens", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "test-only-session-signing-secret";
  try {
    for (const role of ["super_admin", "owner", "manager", "staff", "credit_customer", "auditor", "accounts_auditor", "admin", "hr", "employee"]) {
      const token = signToken({ id: "user", settings_id: "dealer", role });
      const payload = jwt.decode(token);
      assert.equal(payload.exp - payload.iat, 43200);
      const now = Math.floor(Date.now() / 1000);
      for (const age of [43100, 43200, 43201]) {
        const legacy = jwt.sign({ sub: "user", iat: now - age }, process.env.JWT_SECRET, { expiresIn: "7d" });
        let allowed = false;
        const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
        await requireAuth({ query: async () => ({ rows: [{ id: "user", role }] }) })(
          { headers: { authorization: `Bearer ${legacy}` } }, response, () => { allowed = true; },
        );
        assert.equal(allowed, age < 43200);
        if (!allowed) assert.equal(response.statusCode, 401);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
});

test("mobile app tokens never expire, while web tokens keep the 12 hour limit", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "test-only-session-signing-secret";
  try {
    const mobile = signToken({ id: "user", settings_id: "dealer", role: "staff" }, { mobile: true });
    assert.equal(jwt.decode(mobile).exp, undefined);
    assert.equal(jwt.decode(mobile).client, "mobile");
    const web = signToken({ id: "user", settings_id: "dealer", role: "staff" });
    assert.equal(jwt.decode(web).exp - jwt.decode(web).iat, 43200);
    const now = Math.floor(Date.now() / 1000);
    const old = jwt.sign({ sub: "user", client: "mobile", iat: now - 90 * 86400 }, process.env.JWT_SECRET);
    const forged = jwt.sign({ sub: "user", client: "mobile", iat: now - 90 * 86400 }, "some-other-secret");
    const run = async (token) => {
      let allowed = false;
      const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
      await requireAuth({ query: async () => ({ rows: [{ id: "user", role: "staff" }] }) })({ headers: { authorization: `Bearer ${token}` } }, response, () => { allowed = true; });
      return { allowed, status: response.statusCode };
    };
    assert.equal((await run(old)).allowed, true);
    assert.equal((await run(forged)).status, 401);
    assert.equal(isMobileClient({ headers: { "x-client": "Mobile" } }), true);
    assert.equal(isMobileClient({ headers: {} }), false);
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
});
