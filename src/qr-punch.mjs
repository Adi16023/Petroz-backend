import { randomBytes, timingSafeEqual } from "node:crypto";

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/** Everyone who may see the workplace QR code and choose how employees check in. */
export const QR_MANAGER_ROLES = ["owner", "super_admin", "manager", "admin", "hr"];

/** How employees check in and out at a workplace. Exactly one is on: gps (location only), face or qr. */
export const MODES = ["gps", "face", "qr"];
export const modeOf = (outlet) => (MODES.includes(outlet?.attendance_mode) ? outlet.attendance_mode : "gps");

export const newQrSecret = () => randomBytes(24).toString("base64url");

/** What is printed in the workplace QR code. */
export const qrCodeFor = (outletId, secret) => `amigozz:punch:${outletId}:${secret}`;

/** True when `code` is exactly this outlet's current code. */
export function qrMatches(outlet, code) {
  if (!outlet?.qr_secret || typeof code !== "string") return false;
  const want = Buffer.from(qrCodeFor(outlet.id, outlet.qr_secret));
  const got = Buffer.from(code.trim());
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The geofence a face or QR punch is judged against: it is always enforced, whatever the area's own setting. */
export const qrFence = (fence) => (fence ? { ...fence, enforce: true } : null);

/** Face and QR check-in only work against a geofence. Returns the fence to judge the punch by. */
export function strictFence(fence) {
  if (!fence) throw bad("The check-in area isn't set up yet, so check-in isn't available. Ask your admin.", 403);
  return qrFence(fence);
}

/** Throws unless `code` is this outlet's current QR code. */
export function assertQrCode(outlet, code) {
  if (code == null || code === "") throw bad("Scan the workplace QR code to do this.", 403);
  if (!qrMatches(outlet, code)) throw bad("That QR code isn't valid for this workplace. Scan the current code at your workplace.", 403);
}

/** Throws unless the face just scanned is the one the employee set up. `face` comes from judgeFace. */
export function assertFaceMatched(face) {
  if (face.state === "matched") return;
  if (face.state === "unenrolled") throw bad("Set up face verification first (Profile → Face verification).", 403);
  if (face.state === "model_changed") throw bad("Your saved face needs to be set up again.", 403);
  if (face.state === "mismatch") throw bad("That doesn't look like the face you set up. Try again in better light.", 403);
  throw bad("We couldn't read your face. Look at the camera and try again.", 403);
}
