import assert from "node:assert/strict";
import { test } from "node:test";
import { assertPunchAllowed, distanceMeters, fenceOf, judgePunch, parseGeoBody } from "./geofence.mjs";

const fence = { lat: 17.385, lng: 78.4867, radius: 100, enforce: true };

test("measures distance in metres", () => {
  const d = distanceMeters({ lat: 17.385, lng: 78.4867 }, { lat: 17.386, lng: 78.4867 });
  assert.ok(d > 105 && d < 117);
});

test("judges inside, outside, missing and mocked locations", () => {
  assert.equal(judgePunch({ fence, lat: 17.3855, lng: 78.4867 }).geofenceOk, true);
  const out = judgePunch({ fence, lat: 17.39, lng: 78.4867 });
  assert.equal(out.state, "outside");
  assert.equal(out.geofenceOk, false);
  assert.equal(judgePunch({ fence }).state, "nolocation");
  const fake = judgePunch({ fence, lat: 17.385, lng: 78.4867, mocked: true });
  assert.equal(fake.geofenceOk, false);
  assert.equal(fake.spoof, true);
});

test("keeps legacy behaviour when no fence is set", () => {
  const v = judgePunch({ fence: null });
  assert.equal(v.geofenceOk, true);
  assert.equal(v.gpsOk, false);
  assert.equal(judgePunch({ fence: null, lat: 17.3, lng: 78.4 }).gpsOk, true);
});

test("blocks only when the fence is enforced", () => {
  const out = judgePunch({ fence, lat: 17.39, lng: 78.4867 });
  assert.throws(() => assertPunchAllowed(fence, out), /outside the pump/);
  assert.doesNotThrow(() => assertPunchAllowed({ ...fence, enforce: false }, out));
  assert.doesNotThrow(() => assertPunchAllowed(fence, judgePunch({ fence, lat: 17.3855, lng: 78.4867 })));
  assert.throws(() => assertPunchAllowed(fence, judgePunch({ fence })), /Location is required/);
  assert.throws(() => assertPunchAllowed(fence, judgePunch({ fence, lat: 17.385, lng: 78.4867, mocked: true })), /mocked/);
});

test("validates the settings body", () => {
  assert.deepEqual(parseGeoBody({ lat: 17.385, lng: 78.4867, radius: 150.4, enforce: true }), { lat: 17.385, lng: 78.4867, radius: 150, enforce: true });
  assert.equal(parseGeoBody(null), null);
  assert.throws(() => parseGeoBody({ lat: 0, lng: 0, radius: 100 }), /real location/);
  assert.throws(() => parseGeoBody({ lat: 17, lng: 78, radius: 5 }), /Radius/);
  assert.throws(() => parseGeoBody({ lat: 17, lng: 78, radius: 99999 }), /Radius/);
});

test("reads the fence off an outlet row", () => {
  assert.equal(fenceOf({ geo_lat: null }), null);
  assert.deepEqual(fenceOf({ geo_lat: 17.3, geo_lng: 78.4, geo_radius: 100, geo_enforce: true }), { lat: 17.3, lng: 78.4, radius: 100, enforce: true });
});
