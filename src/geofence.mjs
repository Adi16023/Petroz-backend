const EARTH_METERS = 6371008.8;
const rad = (deg) => (deg * Math.PI) / 180;
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

export const MIN_RADIUS = 20;
export const MAX_RADIUS = 5000;

export function validPoint(lat, lng) {
  return (
    Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(lat === 0 && lng === 0)
  );
}

export function distanceMeters(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Validates the `geo` body of PATCH /api/outlets/:id. Returns null to clear the fence. */
export function parseGeoBody(geo) {
  if (geo === null) return null;
  if (typeof geo !== "object" || Array.isArray(geo)) throw bad("Geofence is not valid.");
  const lat = Number(geo.lat);
  const lng = Number(geo.lng);
  const radius = Math.round(Number(geo.radius));
  if (!validPoint(lat, lng)) throw bad("Pick a real location for the pump.");
  if (!Number.isFinite(radius) || radius < MIN_RADIUS || radius > MAX_RADIUS) {
    throw bad(`Radius must be between ${MIN_RADIUS} and ${MAX_RADIUS} metres.`);
  }
  return { lat, lng, radius, enforce: geo.enforce === true };
}

/** The outlet row's fence, or null when none is set. */
export function fenceOf(outlet) {
  if (!outlet || outlet.geo_lat == null || outlet.geo_lng == null || !outlet.geo_radius) return null;
  return { lat: outlet.geo_lat, lng: outlet.geo_lng, radius: outlet.geo_radius, enforce: Boolean(outlet.geo_enforce) };
}

/**
 * Judges a self check-in. With no fence the legacy behaviour is kept (nothing to violate).
 * `state`: nofence | nolocation | mocked | outside | inside.
 */
export function judgePunch({ fence, lat, lng, accuracy, mocked }) {
  const hasPoint = validPoint(lat, lng);
  const spoof = Boolean(mocked);
  if (!fence) return { state: "nofence", gpsOk: hasPoint, geofenceOk: true, spoof, distance: null };
  if (!hasPoint) return { state: "nolocation", gpsOk: false, geofenceOk: false, spoof, distance: null };
  const distance = distanceMeters({ lat, lng }, fence);
  const inside = distance <= fence.radius;
  const state = spoof ? "mocked" : inside ? "inside" : "outside";
  return { state, gpsOk: true, geofenceOk: inside && !spoof, spoof, distance, accuracy: Number.isFinite(accuracy) ? accuracy : null };
}

/** Throws when the fence is enforced and the punch is not allowed. */
export function assertPunchAllowed(fence, verdict) {
  if (!fence?.enforce || verdict.geofenceOk) return;
  const away = verdict.distance == null ? "" : ` You are ${Math.round(verdict.distance)} m from the pump; the limit is ${fence.radius} m.`;
  if (verdict.state === "nolocation") throw bad("Location is required to check in. Turn on GPS and try again.", 403);
  if (verdict.state === "mocked") throw bad("A fake or mocked location was detected, so check-in is blocked.", 403);
  throw bad(`You are outside the pump's check-in area.${away}`, 403);
}
