import assert from "node:assert/strict";
import { test } from "node:test";
import { occurrences } from "../src/find.mjs";

test("case-insensitive find matches text whose lower case is longer", () => {
  // İ lower-cases to two UTF-16 units; the offsets stay those of the text.
  assert.deepEqual(occurrences("İstanbul Leaves leaves", "leaves"), [{ from: 9, to: 15 }, { from: 16, to: 22 }]);
  assert.deepEqual(occurrences("İstanbul", "i̇stanbul"), [{ from: 0, to: 8 }]);
  assert.deepEqual(occurrences("İstanbul", "İSTANBUL"), [{ from: 0, to: 8 }]);
  assert.deepEqual(occurrences("a😀B", "b"), [{ from: 3, to: 4 }]);
  // A final sigma matches Σ, as in a word written in capitals.
  assert.deepEqual(occurrences("ΟΔΟΣ οδος", "οδος"), [{ from: 0, to: 4 }, { from: 5, to: 9 }]);
  assert.deepEqual(occurrences("οδος", "ΟΔΟΣ"), [{ from: 0, to: 4 }]);
});

test("case-sensitive find matches the text as written", () => {
  assert.deepEqual(occurrences("Leaves leaves", "leaves", { caseSensitive: true }), [{ from: 7, to: 13 }]);
  assert.deepEqual(occurrences("aaaa", "aa", { caseSensitive: true }), [{ from: 0, to: 2 }, { from: 2, to: 4 }]);
});
