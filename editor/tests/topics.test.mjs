import assert from "node:assert/strict";
import { test } from "node:test";
import { addTopic, articleTopics, readTopics, setArticleTopics } from "../src/topics.mjs";

test("setting article topics rewrites only the topics entry", () => {
  const lead = "lead: >-\n  A long lead\n  on two lines.\n";
  for (const [yaml, want] of [
    ["title: T\ntopics: [go]\n" + lead, "title: T\ntopics: [go, \"a, b\"]\n" + lead],
    ["title: T\ntopics:\n- go\n# kept\n" + lead, "title: T\ntopics: [go, \"a, b\"]\n# kept\n" + lead],
    ["title: T\ntopics:\n  - go\n", "title: T\ntopics: [go, \"a, b\"]\n"],
    ["title: T\ntopics:\n" + lead, "title: T\ntopics: [go, \"a, b\"]\n" + lead],
    ["title: T\r\ntopics: [go]\r\nlead: L\r\n", "title: T\r\ntopics: [go, \"a, b\"]\r\nlead: L\r\n"],
    ["title: T\n" + lead, "title: T\n" + lead + "topics: [go, \"a, b\"]\n"],
    ["title: T", "title: T\ntopics: [go, \"a, b\"]\n"],
    ["", "topics: [go, \"a, b\"]\n"],
  ]) {
    assert.equal(setArticleTopics(yaml, ["go", "a, b"]), want, yaml);
    assert.deepEqual(articleTopics(want), ["go", "a, b"]);
  }
  assert.equal(setArticleTopics("title: T\ntopics: [go]\n", []), "title: T\ntopics: []\n");
  // Only plain words stay unquoted: cfgb build reads YAML differently from
  // the editor's library on numbers, tabs and other special forms.
  assert.equal(setArticleTopics("", ["0b101", "1_000", "yes", "<<", "a\tb", "...x", "0o17", "Go言語", "k-8_s"]),
    'topics: ["0b101", "1_000", "yes", "<<", "a\\tb", "...x", "0o17", Go言語, k-8_s]\n');
  // Topics already listed keep their written form; block-only forms are quoted.
  assert.equal(setArticleTopics("topics:\n- 1_000\n- 'q'\n- a, b\n", ["1_000", "q", "a, b", "go"]),
    "topics: [1_000, 'q', \"a, b\", go]\n");
});

test("topics that are not a list of names are left to the YAML editor", () => {
  for (const yaml of ["topics: go\n", "topics: [[go]]\n", "topics: [1]\n", "- a\n", "title: [\n"]) {
    assert.equal(articleTopics(yaml), null, yaml);
    assert.throws(() => setArticleTopics(yaml, ["go"]), /Edit the topics/);
  }
});

test("adding a topic appends it to the topics file", () => {
  assert.equal(addTopic("# names\ngo:\n  ja: Go\n", "notes", { ja: "ノート", en: "Notes: misc", ko: "" }),
    "# names\ngo:\n  ja: Go\nnotes:\n  ja: ノート\n  en: \"Notes: misc\"\n");
  assert.equal(addTopic("go: {ja: Go}", "notes", {}), "go: {ja: Go}\nnotes: {}\n");
  assert.equal(addTopic("go:\r\n  ja: Go\r\n", "a b", { ja: "A" }), "go:\r\n  ja: Go\r\n\"a b\":\r\n  ja: A\r\n");
  assert.equal(addTopic("", "notes", { en: "Notes" }), "notes:\n  en: Notes\n");
  // A file with only comments or an empty mapping can take its first topic.
  assert.equal(addTopic("# Topics\n", "notes", { en: "Notes" }), "# Topics\nnotes:\n  en: Notes\n");
  assert.equal(addTopic("{}\n", "notes", { en: "Notes" }), "notes:\n  en: Notes\n");
  assert.equal(addTopic("go: {}\n", "<<", { ja: "1_000" }), 'go: {}\n"<<":\n  ja: "1_000"\n');
  assert.deepEqual(readTopics(addTopic("go: {ja: Go}\n", "x:y", { ja: "X" })), new Map([["go", { ja: "Go" }], ["x:y", { ja: "X" }]]));
  assert.throws(() => addTopic("go: {ja: Go}\n", "go", {}), /already exists/);
  // Appending to a flow mapping would break the file.
  assert.throws(() => addTopic("{go: {ja: Go}}\n", "notes", {}), /cannot add/);
  assert.throws(() => addTopic("- go\n", "notes", {}), /cannot read/);
});

test("topic names are read as the strings the build uses", () => {
  assert.deepEqual(readTopics("y2024: {ja: 2024, en: true}\nx: {ja: ~}\n"),
    new Map([["y2024", { ja: "2024", en: "true" }], ["x", {}]]));
  assert.deepEqual(readTopics("# none yet\n"), new Map());
  // A file the editor's library refuses to expand is unreadable here.
  assert.equal(readTopics("base: &x {ja: A}\n" + Array.from({ length: 101 }, (_, i) => `k${i}: *x\n`).join("")), null);
});
