import assert from "node:assert/strict";
import test from "node:test";
import { counts, matches, selectedTopics } from "../src/lib/topic-filter.mjs";

test("the address selects known topics once each, in order", () => {
  const params = new URLSearchParams("topic=b&topic=unknown&topic=a&topic=b&other=x");
  assert.deepEqual(selectedTopics(params, new Set(["a", "b"])), ["b", "a"]);
  assert.deepEqual(selectedTopics(new URLSearchParams(""), new Set(["a"])), []);
});

test("an article matches when it has every selected topic", () => {
  assert.equal(matches(["a", "b"], []), true);
  assert.equal(matches(["a", "b"], ["a"]), true);
  assert.equal(matches(["a", "b"], ["a", "b"]), true);
  assert.equal(matches(["a"], ["a", "b"]), false);
});

test("each topic counts the articles that would remain if it were pressed too", () => {
  const articles = [["a"], ["a", "b"], ["b", "c"], ["a", "b", "c"]];
  assert.deepEqual([...counts(articles, [], ["a", "b", "c"])], [["a", 3], ["b", 3], ["c", 2]]);
  assert.deepEqual([...counts(articles, ["a"], ["a", "b", "c"])], [["a", 3], ["b", 2], ["c", 1]]);
  assert.deepEqual([...counts(articles, ["a", "c"], ["a", "b", "c"])], [["a", 1], ["b", 1], ["c", 1]]);
});
