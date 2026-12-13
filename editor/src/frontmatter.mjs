import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";

export const eolOf = (text) => text.match(/\r?\n/)?.[0] ?? "\n";

// The front matter as a YAML document, or null when it is not a mapping the
// editor can read.
export function frontMatter(yaml) {
  const doc = parseDocument(yaml);
  if (doc.errors.length || !(isMap(doc.contents) || doc.contents === null)) return null;
  return doc;
}

// A string as a double-quoted YAML scalar, which every YAML reader takes as
// the same string.
export function quoted(value) {
  const doc = new Document(value);
  return doc.toString({ lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "QUOTE_DOUBLE" }).trimEnd();
}

// Text that reads as the same string in plain YAML for this editor and for
// cfgb build: it starts with a letter and has no YAML indicators, and it is
// not a word that some readers take as a boolean or null.
const plainText = (value) => /^\p{L}[^\n\t:#[\]{},&*!|>'"%@`\\]*$/u.test(value) && !/\s$/u.test(value) &&
  !/^(?:y|n|yes|no|on|off|true|false|null)$/i.test(value);

// The settings the editor shows as a form, in the order they are written.
export const FIELDS = ["title", "slug", "publishedAt", "updatedAt", "topics", "lead", "ogImage", "aliases"];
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

function entryText(key, value, eol) {
  if (Array.isArray(value)) return `${key}: [${value.map((item) => plainText(item) && !item.includes(" ") ? item : quoted(item)).join(", ")}]`;
  // Times are quoted, as the writing guide shows them.
  if (!TIMES.has(key) && plainText(value) && (key !== "lead" || value.length <= 74)) return `${key}: ${value}`;
  // A long lead is folded onto lines, as the writing guide shows it.
  if (key === "lead") {
    const doc = new Document({ lead: value });
    doc.get("lead", true).type = "BLOCK_FOLDED";
    return doc.toString({ lineWidth: 80 }).trimEnd().replaceAll("\n", eol);
  }
  return `${key}: ${quoted(value)}`;
}

const sameData = (a, b) => JSON.stringify(Object.entries(a).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)) ===
  JSON.stringify(Object.entries(b).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0));

// Replace one field of the front matter YAML, keeping the rest of the text.
// An empty string or list removes the field. Throws when the result would not
// be the same front matter with only that field changed.
export function setField(yaml, key, value) {
  const doc = frontMatter(yaml);
  if (!doc || valueOf(doc, key) === null) throw new Error(`Edit ${key} in the front matter YAML.`);
  const remove = Array.isArray(value) ? !value.length && key !== "topics" : value === "";
  const eol = eolOf(yaml);
  const pair = pairOf(doc, key);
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
      const rest = yaml.slice(end);
      result = yaml.slice(0, start) + entryText(key, value, eol) + (/^\r?\n/.test(rest) || !ended ? "" : eol) + rest;
    }
  } else if (remove) {
    result = yaml;
  } else {
    // Insert before the first field that the form writes after this one.
    const later = FIELDS.slice(FIELDS.indexOf(key) + 1).map((other) => pairOf(doc, other)).find(Boolean);
    const at = later && /(?:^|\n)$/.test(yaml.slice(0, later.key.range[0])) ? later.key.range[0] : undefined;
    const entry = entryText(key, value, eol) + eol;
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

// The current time in the browser's time zone, in RFC 3339.
export function now(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const minutes = -date.getTimezoneOffset();
  const offset = minutes === 0 ? "Z"
    : `${minutes > 0 ? "+" : "-"}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset}`;
}
