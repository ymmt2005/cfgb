import { Document, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

// The text's first line break, or a newline.
export const eolOf = (text) => text.match(/\r?\n/)?.[0] ?? "\n";

// The front matter as a YAML document, or null when it is not a mapping the
// editor can read. Options, such as the schema, go to the YAML parser.
export function frontMatter(yaml, options) {
  const doc = parseDocument(yaml, options);
  if (doc.errors.length || !(isMap(doc.contents) || doc.contents === null)) return null;
  return doc;
}

// A string as a double-quoted YAML scalar on one line, which every YAML
// reader takes as the same string: JSON's escapes are YAML's.
export const quoted = (value) => JSON.stringify(value);

// Words that some YAML readers take as a boolean or null.
export const specialWord = (value) => /^(?:y|n|yes|no|on|off|true|false|null)$/i.test(value);

// Text that reads as the same string in plain YAML for this editor and for
// cfgb build: it starts with a letter or a path's ./ or /, has no YAML
// indicators, and is not a special word.
const plainText = (value) => /^(?:\p{L}|\.?\/)[^\n\t:#[\]{},&*!|>'"%@`\\]*$/u.test(value) && !/\s$/u.test(value) &&
  !specialWord(value);

// The settings the editor shows as a form, in the order they are written.
const FIELDS = ["title", "slug", "publishedAt", "updatedAt", "topics", "lead", "ogImage", "aliases"];
const LISTS = new Set(["topics", "aliases"]);
const TIMES = new Set(["publishedAt", "updatedAt"]);

function pairOf(doc, key) {
  return isMap(doc.contents) ? doc.contents.items.find((item) => isScalar(item.key) && item.key.value === key) : undefined;
}

// A field's value: a string or a list of strings, "" or [] when it is absent
// or empty, and null when the form cannot show it.
function valueOf(doc, key) {
  const node = doc.get(key, true);
  const empty = node === undefined || node === null || (isScalar(node) && node.value === null);
  if (LISTS.has(key)) {
    if (empty) return [];
    if (!isSeq(node) || !node.items.every((item) => isScalar(item) && typeof item.value === "string")) return null;
    return node.items.map((item) => item.value);
  }
  if (empty) return "";
  return isScalar(node) && typeof node.value === "string" ? node.value : null;
}

// The form's fields read from the front matter YAML, or null when the YAML is
// not a mapping the editor can read.
export function readFields(yaml) {
  const doc = frontMatter(yaml);
  if (!doc) return null;
  return Object.fromEntries(FIELDS.map((key) => [key, valueOf(doc, key)]));
}

// The written form of each item of a list entry that means the same inside a
// flow list: a quoted item or a plain word.
function writtenItems(yaml, pair) {
  const written = new Map();
  for (const item of isSeq(pair?.value) ? pair.value.items : []) {
    const source = yaml.slice(item.range[0], item.range[1]);
    if (/^(?:"[^"\n]*(?:\\.[^"\n]*)*"|'[^'\n]*(?:''[^'\n]*)*'|[\p{L}\p{N}][\p{L}\p{N}_.-]*)$/u.test(source))
      written.set(item.value, source);
  }
  return written;
}

function entryText(key, value, eol, written) {
  if (Array.isArray(value)) return `${key}: [${value.map((item) => written.get(item) ??
    (plainText(item) && !item.includes(" ") ? item : quoted(item))).join(", ")}]`;
  // Times are quoted, as the writing guide shows them.
  if (!TIMES.has(key) && plainText(value) && (key !== "lead" || value.length <= 74)) return `${key}: ${value}`;
  // A long lead of one line is folded, as the writing guide shows it. Other
  // leads, such as a pasted one with line breaks or with a space at either
  // end, are quoted on one line: cfgb build reads some folded forms of them,
  // such as a block starting with a tab or a quoted scalar over several
  // lines, differently from the YAML library.
  if (key === "lead" && !/^\s|\s$|\n/u.test(value)) {
    const doc = new Document({ lead: value });
    doc.get("lead", true).type = "BLOCK_FOLDED";
    const text = doc.toString({ lineWidth: 80 }).replace(/\n$/, "");
    if (text.startsWith("lead: >")) return text.replaceAll("\n", eol);
  }
  return `${key}: ${quoted(value)}`;
}

// Whether two mappings hold the same data. A value that refers to itself
// through an alias is never the same.
const sameData = (a, b) => {
  try {
    return entriesJSON(a) === entriesJSON(b);
  } catch {
    return false;
  }
};
const entriesJSON = (data) => JSON.stringify(Object.entries(data).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0));

// Replace one field of the front matter YAML, keeping the rest of the text.
// A list is written as a flow list, keeping the written form of the items it
// had; comments inside a list or a block value are not kept. An empty
// string, or an empty list other than topics, removes the field. Throws when
// the result would not be the same front matter with only that field changed.
export function setField(yaml, key, value) {
  const doc = frontMatter(yaml);
  if (!doc || valueOf(doc, key) === null) throw new Error(`Edit ${key} in the front matter YAML.`);
  const remove = Array.isArray(value) ? !value.length && key !== "topics" : value === "";
  const eol = eolOf(yaml);
  const pair = pairOf(doc, key);
  const written = writtenItems(yaml, pair);
  let result;
  if (pair) {
    const start = pair.key.range[0];
    let end = pair.value ? pair.value.range[1] : pair.key.range[1];
    // A block value's range ends after its last line break; keep one.
    const ended = /\r?\n$/.test(yaml.slice(start, end));
    if (remove) {
      if (!ended) end += yaml.slice(end).match(/^[^\S\r\n]*(?:#[^\r\n]*)?(?:\r?\n|$)/)[0].length;
      result = yaml.slice(0, start) + yaml.slice(end);
    } else {
      // A one-line entry keeps the line break after it in the rest. Comments
      // between the key and the value, on a block value's header line, or
      // after a one-line entry that gets longer stay on the entry's first line.
      let entry = entryText(key, value, eol, written);
      let head = pair.value ? pair.value.range[0] : end;
      if (/^BLOCK_/.test(pair.value?.type ?? "")) head += yaml.slice(head).search(/\r?\n|$/);
      const comments = [...yaml.slice(pair.key.range[1], head).matchAll(/[^\S\r\n](#[^\r\n]*)/g)].map((m) => m[1]);
      const after = !ended && entry.includes(eol) && yaml.slice(end).match(/^[^\S\r\n]*(#[^\r\n]*)/);
      if (after) {
        comments.push(after[1]);
        end += after[0].length;
      }
      if (comments.length) {
        const comment = ` ${comments.join(" ")}`;
        entry = entry.includes(eol) ? entry.replace(eol, comment + eol) : entry + comment;
      }
      result = yaml.slice(0, start) + entry + (ended ? eol : "") + yaml.slice(end);
    }
  } else if (remove) {
    result = yaml;
  } else if (isMap(doc.contents) && doc.contents.flow && !doc.contents.items.length) {
    // An empty mapping written as {} becomes the entry.
    const [start, end] = doc.contents.range;
    result = yaml.slice(0, start) + entryText(key, value, eol, written) + yaml.slice(end);
  } else {
    // Insert before the first field that the form writes after this one.
    const later = FIELDS.slice(FIELDS.indexOf(key) + 1).map((other) => pairOf(doc, other)).find(Boolean);
    const at = later && /(?:^|\n)$/.test(yaml.slice(0, later.key.range[0])) ? later.key.range[0] : undefined;
    const entry = entryText(key, value, eol, written) + eol;
    result = at === undefined ? yaml + (yaml && !/\r?\n$/.test(yaml) ? eol : "") + entry
      : yaml.slice(0, at) + entry + yaml.slice(at);
  }
  const expected = { ...(doc.toJS() ?? {}) };
  if (remove) delete expected[key];
  else expected[key] = value;
  const after = frontMatter(result)?.toJS() ?? (frontMatter(result) ? {} : null);
  if (!after || !sameData(after, expected)) throw new Error(`Edit ${key} in the front matter YAML.`);
  return result;
}

// An RFC 3339 time as its local date and time and its offset, or null when
// the form's pickers cannot show it.
export function splitTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  return match ? { local: `${match[1]}T${match[2]}:${match[3] ?? "00"}`, offset: match[4] } : null;
}

const pad = (n) => String(n).padStart(2, "0");

// The browser's time zone offset at a time, in RFC 3339.
export function offset(date) {
  const minutes = -date.getTimezoneOffset();
  return minutes === 0 ? "Z"
    : `${minutes > 0 ? "+" : "-"}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

// The current time in the browser's time zone, in RFC 3339.
export function now(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset(date)}`;
}

// A value as the review shows it: text as it is, a list of text with its
// items joined, and other values as JSON. Absent values stay undefined.
const display = (value) => value === undefined ? undefined : typeof value === "string" ? value
  : Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(", ") : JSON.stringify(value);

// The front matter with its scalars as text, as cfgb build reads the settings:
// a plain null, such as `lead: ~`, is empty text. Null when it is not YAML the
// editor can read.
function textDocument(yaml) {
  const doc = frontMatter(yaml ?? "", { schema: "failsafe" });
  if (!doc) return null;
  visit(doc, {
    Scalar(place, node) {
      if (place !== "key" && node.type === "PLAIN" && /^(?:~|null|Null|NULL)$/.test(node.source)) node.value = "";
    },
  });
  return doc;
}

// The article's settings as cfgb build reads them: text, such as "2024" for
// `slug: 2024`, and a list of text for topics; "" or [] when the front
// matter has no such setting the editor can read.
export function readSettings(yaml) {
  const doc = textDocument(yaml);
  let map = {};
  if (doc && isMap(doc.contents)) {
    // The values with their aliases resolved, as cfgb build resolves them.
    // Aliases beyond the YAML library's limit leave no setting to read.
    try {
      map = doc.toJS();
    } catch (error) {
      if (!(error instanceof ReferenceError)) throw error;
    }
  }
  const text = (key) => typeof map[key] === "string" ? map[key] : "";
  const topics = map.topics;
  return {
    title: text("title"), slug: text("slug"), lead: text("lead"), ogImage: text("ogImage"),
    topics: Array.isArray(topics) && topics.every((topic) => typeof topic === "string") ? topics : [],
  };
}

// The article's slug as cfgb build reads it, or "" when the front matter has
// no slug the editor can read.
export function readSlug(yaml) {
  return readSettings(yaml).slug;
}

// The front matter entries that differ, by key in their new order, then the
// removed ones. Null when either side is not YAML the editor can read.
// Scalars are compared as text, as cfgb build reads the settings, so
// `slug: 2024` and `slug: "2024"` are the same while `1e3` and `1000` differ;
// a plain null, such as `lead: ~`, is empty text, unlike `lead: "null"`.
// Values that would look the same in a table, or empty, are shown as JSON.
export function fieldChanges(beforeYAML, afterYAML) {
  const beforeDoc = textDocument(beforeYAML);
  const afterDoc = textDocument(afterYAML);
  if (!beforeDoc || !afterDoc) return null;
  const before = beforeDoc.toJS() ?? {};
  const after = afterDoc.toJS() ?? {};
  const keys = [...new Set([...Object.keys(after), ...Object.keys(before)])];
  let json;
  try {
    json = new Map(keys.map((key) => [key, [JSON.stringify(before[key]), JSON.stringify(after[key])]]));
  } catch {
    // An alias can make a value that refers to itself, which JSON cannot hold.
    return null;
  }
  return keys.filter((key) => json.get(key)[0] !== json.get(key)[1]).map((key) => {
    const looks = (value) => display(value)?.replace(/\s+/g, " ").trim();
    const json = looks(before[key]) === looks(after[key]);
    const shown = (value) => value === undefined ? undefined : json || !looks(value) ? JSON.stringify(value) : display(value);
    return { key, before: shown(before[key]), after: shown(after[key]) };
  });
}
