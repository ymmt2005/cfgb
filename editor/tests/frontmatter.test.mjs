import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldChanges, now, readFields, readSettings, readSlug, setField, splitTime } from "../src/frontmatter.mjs";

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
    ["title: T\naliases:\n  - /a/\nlead: L\n", "aliases", ["/a/", "/b/"], "title: T\naliases: [/a/, /b/]\nlead: L\n"],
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

test("paths are written plain and lists keep their written items", () => {
  assert.equal(setField("", "ogImage", "./assets/card.png"), "ogImage: ./assets/card.png\n");
  assert.equal(setField("", "ogImage", "./my card.png"), "ogImage: ./my card.png\n");
  assert.equal(setField("", "ogImage", "./a#b.png"), 'ogImage: "./a#b.png"\n');
  assert.equal(setField("aliases: ['/a/', \"/b/\"]\n", "aliases", ["/a/", "/b/", "/c,d/"]),
    "aliases: ['/a/', \"/b/\", \"/c,d/\"]\n");
  // A long lead in a CRLF file is folded with CRLF line breaks.
  const long = "A lead that goes on long enough that it does not fit on one line of eighty columns.";
  assert.equal(setField("title: T\r\n", "lead", long),
    "title: T\r\nlead: >-\r\n  A lead that goes on long enough that it does not fit on one line of eighty\r\n  columns.\r\n");
});

test("leads that a folded block cannot hold are quoted, and blank lines are kept", () => {
  assert.equal(setField("title: T\n", "lead", "Typing a lead that ends with a space while it is still being written "),
    'title: T\nlead: "Typing a lead that ends with a space while it is still being written "\n');
  const control = "A lead with a control character \u0007 and enough words to need folding across lines. \nNext";
  assert.equal(setField("", "lead", control), `lead: ${JSON.stringify(control)}\n`);
  assert.equal(readFields(setField("", "lead", control)).lead, control);
  // A pasted lead with a line break is quoted, even when it is long.
  const pasted = "\tPasted paragraph that is long enough to need folding across more than one line.\nSecond line.";
  assert.equal(setField("", "lead", pasted), `lead: ${JSON.stringify(pasted)}\n`);
  assert.equal(setField("lead: >-\n  text\n\n# trailing\n", "lead", "New"), "lead: New\n\n# trailing\n");
  assert.equal(setField("aliases:\n  - /a/\n\nslug: s\n", "aliases", []), "\nslug: s\n");
});

test("quoted text is JSON, and self-referring front matter is left alone", () => {
  for (const value of ["a\u0085b", "a\u2028b", "tab\there", "\u0007"]) {
    assert.equal(setField("", "title", "x" + value + ":"), `title: ${JSON.stringify("x" + value + ":")}\n`);
    assert.equal(readFields(setField("", "title", "x" + value + ":")).title, "x" + value + ":");
  }
  assert.throws(() => setField("x: &a [*a]\ntitle: T\n", "title", "U"), /^Error: Edit title in the front matter YAML\.$/);
});

test("a comment after a lead that gets folded stays on its first line, and {} takes the first field", () => {
  const long = "A lead that is long enough to be folded by the editor, since it goes over seventy-four characters.";
  assert.equal(setField("title: T\nlead: Short # description\n", "lead", long),
    "title: T\nlead: >- # description\n  A lead that is long enough to be folded by the editor, since it goes over\n  seventy-four characters.\n");
  assert.equal(setField("title: T\nlead: Short # description\nslug: s\n", "lead", "Shorter"), "title: T\nlead: Shorter # description\nslug: s\n");
  assert.equal(setField("{}\n", "title", "T"), "title: T\n");
  assert.equal(setField("{} # empty\r\n", "title", "T"), "title: T # empty\r\n");
});

test("the review lists the settings that changed, as cfgb build reads them", () => {
  assert.deepEqual(fieldChanges("title: A\ntopics: [go]\nlead: L\n", "title: B\ntopics: [go, oss]\nlead: L\nslug: s\n"), [
    { key: "title", before: "A", after: "B" },
    { key: "topics", before: "go", after: "go, oss" },
    { key: "slug", before: undefined, after: "s" },
  ]);
  assert.deepEqual(fieldChanges("title: A\nogImage: x\n", "title: A\n"), [{ key: "ogImage", before: "x", after: undefined }]);
  assert.deepEqual(fieldChanges("", "title: T\n"), [{ key: "title", before: undefined, after: "T" }]);
  // Scalars are text: a number and its quoted form are the same setting.
  assert.deepEqual(fieldChanges("slug: 2024\n", 'slug: "2024"\n'), []);
  assert.deepEqual(fieldChanges("slug: 1e3\n", "slug: 1000\n"), [{ key: "slug", before: "1e3", after: "1000" }]);
  // Values that would look the same, or empty, are shown as JSON.
  assert.deepEqual(fieldChanges("lead: |\n  x\n", "lead: >-\n  x\n"), [{ key: "lead", before: '"x\\n"', after: '"x"' }]);
  assert.deepEqual(fieldChanges('topics: ["a, b"]\n', "topics: a, b\n"), [{ key: "topics", before: '["a, b"]', after: '"a, b"' }]);
  assert.deepEqual(fieldChanges("title: T\n", "title: T\naliases: []\n"), [{ key: "aliases", before: undefined, after: "[]" }]);
  // A plain null is empty text, as cfgb build reads it.
  assert.deepEqual(fieldChanges("lead: null\n", 'lead: "null"\n'), [{ key: "lead", before: '""', after: "null" }]);
  assert.deepEqual(fieldChanges("lead: ~\ntopics: [Null, a]\n", 'lead: ""\ntopics: ["", a]\n'), []);
  assert.deepEqual(fieldChanges("null: x\n", "null: y\n"), [{ key: "null", before: "x", after: "y" }]);
  assert.equal(fieldChanges("title: [\n", "title: T\n"), null);
  assert.equal(fieldChanges("- a\n", "title: T\n"), null);
});

test("front matter whose values refer to themselves is not compared", () => {
  assert.equal(fieldChanges("topics: &a [*a]\n", "topics: [go]\n"), null);
});

test("a comment on a block value's first line stays when the value is written again", () => {
  const long = "A lead that is long enough to be folded by the editor, since it goes over seventy-four characters.";
  const folded = setField("title: T\nlead: Short # description\n", "lead", long);
  assert.equal(setField(folded, "lead", `${long} More.`),
    "title: T\nlead: >- # description\n  A lead that is long enough to be folded by the editor, since it goes over\n  seventy-four characters. More.\n");
  assert.equal(setField(folded, "lead", "Short"), "title: T\nlead: Short # description\n");
  assert.equal(setField("lead: |- # kept\r\n  Old\r\nslug: s\r\n", "lead", "New"), "lead: New # kept\r\nslug: s\r\n");
  assert.equal(setField("topics: # tags\n  - a\n", "topics", ["a", "b"]), "topics: [a, b] # tags\n");
  assert.equal(setField("lead: # description\n  Old\n", "lead", "New"), "lead: New # description\n");
  assert.equal(setField("lead: \"Old # not a comment\n  text\"\n", "lead", "New"), "lead: New\n");
});

test("settings read as cfgb build reads them, numbers and nulls as text", () => {
  assert.deepEqual(readSettings("title: 1984\nslug: 2024\ntopics: [2026, go]\nlead: ~\nogImage: ./assets/a.png\n"),
    { title: "1984", slug: "2024", lead: "", ogImage: "./assets/a.png", topics: ["2026", "go"] });
  assert.deepEqual(readSettings("title: [a]\ntopics: x\n"), { title: "", slug: "", lead: "", ogImage: "", topics: [] });
  assert.deepEqual(readSettings("title: [\n"), { title: "", slug: "", lead: "", ogImage: "", topics: [] });
  assert.equal(readSlug("slug: 2024\n"), "2024");
  // Aliases resolve as cfgb build resolves them.
  assert.deepEqual(readSettings("title: &t Example\nlead: *t\ntopics: [&g go, *g]\nslug: &s 2024\nogImage: *s\n"),
    { title: "Example", slug: "2024", lead: "Example", ogImage: "2024", topics: ["go", "go"] });
  const laughs = ["a: &a [x, x]", ...Array.from({ length: 12 }, (_, i) => `${"b".repeat(i + 1)}: &${"b".repeat(i + 1)} [${Array(8).fill(i ? "*" + "b".repeat(i) : "*a").join(", ")}]`), "title: T"].join("\n");
  assert.deepEqual(readSettings(laughs), { title: "", slug: "", lead: "", ogImage: "", topics: [] });
});
