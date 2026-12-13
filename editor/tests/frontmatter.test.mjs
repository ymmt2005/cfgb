import assert from "node:assert/strict";
import { test } from "node:test";
import { now, readFields, setField, splitTime } from "../src/frontmatter.mjs";

const lead = "lead: >-\n  A long lead\n  on two lines.\n";

test("setting a field rewrites only that entry", () => {
  for (const [yaml, key, value, want] of [
    ["title: Old\n# kept\n" + lead, "title", "New title", "title: New title\n# kept\n" + lead],
    ["title: Old\r\nslug: s\r\n", "slug", "next", "title: Old\r\nslug: next\r\n"],
    ["title: T\n" + lead + "slug: s\n", "lead", "Short.", "title: T\nlead: Short.\nslug: s\n"],
    ["title: T\nslug: s\n", "lead", "A lead that goes on long enough that it does not fit on one line of eighty columns.",
      "title: T\nslug: s\nlead: >-\n  A lead that goes on long enough that it does not fit on one line of eighty\n  columns.\n"],
    // New fields go before the first field the form writes after them.
    ["title: T\nlead: L\n", "publishedAt", "2026-09-19T13:12:40+09:00", 'title: T\npublishedAt: "2026-09-19T13:12:40+09:00"\nlead: L\n'],
    ["title: T", "slug", "s", "title: T\nslug: s\n"],
    ["", "title", "T", "title: T\n"],
    ["title: T\nogImage: ./a.png # card\nlead: L\n", "ogImage", "", "title: T\nlead: L\n"],
    ["title: T\naliases:\n  - /a/\nlead: L\n", "aliases", ["/a/", "/b/"], 'title: T\naliases: ["/a/", "/b/"]\nlead: L\n'],
    ["title: T\naliases: [/a/]\n", "aliases", [], "title: T\n"],
    ["title: T\n", "ogImage", "", "title: T\n"],
  ]) assert.equal(setField(yaml, key, value), want, `${key} in ${JSON.stringify(yaml)}`);
});

test("text that some YAML readers take differently is quoted", () => {
  for (const [value, written] of [
    ["Protocol Buffers のスキーマを読む", "Protocol Buffers のスキーマを読む"],
    ["yes", '"yes"'], ["Null", '"Null"'], ["1.0", '"1.0"'], ["0b101", '"0b101"'],
    ["Go: a tour", '"Go: a tour"'], ["C# notes", '"C# notes"'], ["[draft]", '"[draft]"'],
    ["Trailing ", '"Trailing "'], ["a\tb", '"a\\tb"'], ["'quoted'", "\"'quoted'\""],
  ]) {
    const yaml = setField("", "title", value);
    assert.equal(yaml, `title: ${written}\n`, value);
    assert.equal(readFields(yaml).title, value);
  }
});

test("fields the form cannot show are left to the YAML editor", () => {
  const fields = readFields("title: 2026\nslug: [a]\naliases: [1, /a/]\nlead: L\nextra: kept\n");
  assert.equal(fields.title, null);
  assert.equal(fields.slug, null);
  assert.equal(fields.aliases, null);
  assert.equal(fields.lead, "L");
  assert.equal(fields.updatedAt, "");
  assert.deepEqual(fields.topics, []);
  assert.throws(() => setField("title: 2026\n", "title", "T"), /Edit title in the front matter YAML/);
  assert.equal(readFields("- a\n"), null);
  assert.equal(readFields("title: [\n"), null);
  assert.throws(() => setField("title: [\n", "slug", "s"), /Edit slug/);
  assert.equal(setField("title: T\nextra: kept\n", "slug", "s"), "title: T\nextra: kept\nslug: s\n");
});

test("times split into the pickers' local time and offset", () => {
  assert.deepEqual(splitTime("2026-09-19T13:12:40+09:00"), { local: "2026-09-19T13:12:40", offset: "+09:00" });
  assert.deepEqual(splitTime("2026-09-19T13:12Z"), { local: "2026-09-19T13:12:00", offset: "Z" });
  assert.equal(splitTime("2026-09-19T13:12:40.5+09:00"), null);
  assert.equal(splitTime("2026-09-19"), null);
  assert.match(now(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
  const date = new Date(2026, 11, 14, 9, 5, 7);
  assert.equal(new Date(now(date)).getTime(), date.getTime());
});
