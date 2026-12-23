import test from "node:test";
import assert from "node:assert/strict";
import { assertFaceMatched, assertQrCode, modeOf, newQrSecret, qrCodeFor, qrFence, qrMatches, strictFence } from "./qr-punch.mjs";
import { assertPunchAllowed, judgePunch } from "./geofence.mjs";

const outlet = { id: "11111111-1111-1111-1111-111111111111", qr_secret: newQrSecret() };
const fence = { lat: 12.9116, lng: 77.6389, radius: 250, enforce: false };

test("only the outlet's current code matches", () => {
  assert.equal(qrMatches(outlet, qrCodeFor(outlet.id, outlet.qr_secret)), true);
  assert.equal(qrMatches(outlet, ` ${qrCodeFor(outlet.id, outlet.qr_secret)}\n`), true);
  assert.equal(qrMatches(outlet, qrCodeFor(outlet.id, "other")), false);
  assert.equal(qrMatches(outlet, qrCodeFor("22222222-2222-2222-2222-222222222222", outlet.qr_secret)), false);
  assert.equal(qrMatches({ id: outlet.id, qr_secret: null }, "amigozz:punch:x:y"), false);
  assert.equal(qrMatches(outlet, undefined), false);
});

test("a QR punch needs the code", () => {
  assert.throws(() => assertQrCode(outlet, undefined), /Scan the workplace QR/);
  assert.throws(() => assertQrCode(outlet, "amigozz:punch:nope"), /isn't valid/);
  assert.doesNotThrow(() => assertQrCode(outlet, qrCodeFor(outlet.id, outlet.qr_secret)));
});

test("face and QR modes need a geofence and always enforce it", () => {
  assert.throws(() => strictFence(null), /isn't set up/);
  assert.equal(strictFence(fence).enforce, true);
});

test("the mode defaults to gps", () => {
  assert.equal(modeOf({}), "gps");
  assert.equal(modeOf({ attendance_mode: "bogus" }), "gps");
  assert.equal(modeOf({ attendance_mode: "face" }), "face");
});

test("a scan or face check outside the area is refused, even when the fence is not enforced", () => {
  const outside = { fence: qrFence(fence), lat: 12.95, lng: 77.70, accuracy: 10, mocked: false };
  assert.throws(() => assertPunchAllowed(qrFence(fence), judgePunch(outside)), /outside/);
  const inside = { ...outside, lat: fence.lat, lng: fence.lng };
  assert.doesNotThrow(() => assertPunchAllowed(qrFence(fence), judgePunch(inside)));
  assert.throws(() => assertPunchAllowed(qrFence(fence), judgePunch({ fence: qrFence(fence), lat: null, lng: null })), /Location is required/);
});

test("face mode accepts only a matching face", () => {
  assert.doesNotThrow(() => assertFaceMatched({ state: "matched" }));
  for (const [state, text] of [["unenrolled", /Set up face/], ["model_changed", /set up again/], ["mismatch", /doesn't look like/], ["missing", /couldn't read/]]) {
    assert.throws(() => assertFaceMatched({ state }), text);
  }
});
