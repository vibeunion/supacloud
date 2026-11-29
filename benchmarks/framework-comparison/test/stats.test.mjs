import test from "node:test";
import assert from "node:assert/strict";
import { median, medianAbsoluteDeviation, percentile, shuffle } from "../stats.mjs";

test("median handles odd and even samples", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("median absolute deviation measures spread around the median", () => {
  assert.equal(medianAbsoluteDeviation([1, 2, 3, 4, 100]), 1);
});

test("percentile clamps to the last sample", () => {
  assert.equal(percentile([10, 20, 30], 0.5), 20);
  assert.equal(percentile([10, 20, 30], 1), 30);
  assert.equal(percentile([], 0.5), null);
});

test("shuffle is deterministic for a seed and preserves every item", () => {
  const input = ["a", "b", "c", "d", "e"];
  const first = shuffle(input, 42);
  const second = shuffle(input, 42);
  assert.deepEqual(first, second);
  assert.deepEqual([...first].sort(), [...input].sort());
  assert.notDeepEqual(first, input);
  assert.deepEqual(input, ["a", "b", "c", "d", "e"]);
});
