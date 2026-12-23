import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_THRESHOLD, judgeFace, parseEmbedding, similarity, threshold } from "./face.mjs";

const vec = (seed, n = 128) => Array.from({ length: n }, (_, i) => Math.sin(seed * (i + 1)));
const length = (v) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

test("scales a vector to length 1 and rejects bad ones", () => {
  assert.ok(Math.abs(length(parseEmbedding(vec(1))) - 1) < 1e-9);
  assert.throws(() => parseEmbedding(null), /required/);
  assert.throws(() => parseEmbedding([1, 2, 3]), /numbers/);
  assert.throws(() => parseEmbedding(Array(128).fill(0)), /empty/);
  assert.throws(() => parseEmbedding([...vec(1, 127), "x"]), /not valid/);
  assert.throws(() => parseEmbedding([...vec(1, 127), NaN]), /not valid/);
});

test("the same face scores 1 and different faces score lower", () => {
  const a = parseEmbedding(vec(1));
  assert.ok(Math.abs(similarity(a, parseEmbedding(vec(1))) - 1) < 1e-9);
  assert.ok(similarity(a, parseEmbedding(vec(7.3))) < 0.5);
  assert.equal(similarity(a, a.slice(1)), -1);
});

test("judges a punch against the enrolled face", () => {
  const template = { embedding: parseEmbedding(vec(1)), model: "m1" };
  assert.deepEqual(judgeFace({ template: null, vector: vec(1) }), { state: "unenrolled", ok: null, score: null });
  assert.deepEqual(judgeFace({ template, vector: vec(1), model: "m2" }), { state: "model_changed", ok: null, score: null });
  assert.equal(judgeFace({ template, vector: vec(1), model: "m1" }).state, "matched");
  assert.equal(judgeFace({ template, vector: vec(1) }).state, "matched");
  const noisy = vec(1).map((x, i) => x + 0.05 * Math.cos(i));
  assert.equal(judgeFace({ template, vector: noisy }).ok, true);
  assert.equal(judgeFace({ template, vector: vec(7.3) }).state, "mismatch");
  assert.deepEqual(judgeFace({ template, vector: undefined }), { state: "missing", ok: false, score: null });
  assert.equal(judgeFace({ template, vector: [1, 2] }).state, "missing");
});

test("the threshold can be set from the environment but only to a sensible value", () => {
  assert.equal(threshold({}), DEFAULT_THRESHOLD);
  assert.equal(threshold({ FACE_MATCH_THRESHOLD: "0.45" }), 0.45);
  assert.equal(threshold({ FACE_MATCH_THRESHOLD: "5" }), DEFAULT_THRESHOLD);
  assert.equal(threshold({ FACE_MATCH_THRESHOLD: "abc" }), DEFAULT_THRESHOLD);
});
