import assert from "node:assert/strict";
import { test } from "node:test";
import { lineEndingsNote } from "../src/source.mjs";

test("the review notes changed line endings, which a diff of lines cannot show", () => {
  assert.equal(lineEndingsNote("a\r\nb\r\n", "a\nb\n"), "Line endings change from CRLF to LF.");
  assert.equal(lineEndingsNote("a\nb\n", "a\r\nb\nc\n"), "Line endings change from LF to mixed.");
  assert.equal(lineEndingsNote("a\r\n", "b\r\n"), "");
  // A text without line breaks has none to change.
  assert.equal(lineEndingsNote("", "a\n"), "");
  assert.equal(lineEndingsNote("a", "a\r\n"), "");
});
