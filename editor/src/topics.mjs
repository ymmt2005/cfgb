import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";

export const EDIT_TOPICS_YAML = "Edit the topics in the front matter YAML.";

const eolOf = (text) => text.match(/\r?\n/)?.[0] ?? "\n";

// Plain words, which every YAML reader takes as the same string. cfgb build's
// decoder differs from this editor's on numbers such as 0b101 or 1_000 and on
// other special forms, so anything else is double-quoted.
const plainWord = (value) => /^\p{L}[\p{L}\p{N}_-]*$/u.test(value) &&
  !/^(?:y|n|yes|no|on|off|true|false|null)$/i.test(value);

// A string as a YAML scalar that is safe in flow and block context.
function scalar(value) {
  if (plainWord(value)) return value;
  const doc = new Document(value);
  return doc.toString({ lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "QUOTE_DOUBLE" }).trimEnd();
}

// Topic IDs and their names, as listed in the topics file. The value is null
// when the file is not a mapping the editor can read.
export function readTopics(text) {
  const doc = parseDocument(text);
  if (doc.errors.length || !(doc.contents === null || isMap(doc.contents))) return null;
  let value;
  try {
    value = doc.toJS();
  } catch {
    // Such as too many aliases.
    return null;
  }
  const topics = new Map();
  for (const [id, names] of Object.entries(value ?? {})) {
    // The build reads names as strings: a name written as 2024 is "2024".
    topics.set(id, Object.fromEntries(Object.entries(names && typeof names === "object" ? names : {})
      .filter(([, name]) => name !== null && typeof name !== "object").map(([lang, name]) => [lang, String(name)])));
  }
  return topics;
}

// Append a topic to the topics file, keeping the existing text. Names are
// given per language; empty names are left out.
export function addTopic(text, id, names) {
  const before = readTopics(text);
  if (before === null) throw new Error("The editor cannot read the topics file.");
  if (before.has(id)) throw new Error(`Topic ${id} already exists.`);
  const listed = Object.fromEntries(Object.entries(names).filter(([, name]) => name));
  const eol = eolOf(text);
  const lines = Object.entries(listed).map(([lang, name]) => `  ${scalar(lang)}: ${scalar(name)}${eol}`);
  const entry = scalar(id) + (lines.length ? ":" + eol + lines.join("") : ": {}" + eol);
  const doc = parseDocument(text);
  let result;
  if (isMap(doc.contents) && doc.contents.flow && !doc.contents.items.length) {
    // Replace an empty {} with the first entry.
    const [start, end] = doc.contents.range;
    result = text.slice(0, start) + entry.replace(/\r?\n$/, "") + text.slice(end);
  } else {
    result = text + (/\S/.test(text) && !/\r?\n$/.test(text) ? eol : "") + entry;
  }
  const after = readTopics(result);
  if (after === null || after.size !== before.size + 1 || JSON.stringify(after.get(id)) !== JSON.stringify(listed) ||
      [...before].some(([key, value]) => JSON.stringify(after.get(key)) !== JSON.stringify(value)))
    throw new Error("The editor cannot add to this topics file.");
  return result;
}

function frontMatter(yaml) {
  const doc = parseDocument(yaml);
  if (doc.errors.length || !(isMap(doc.contents) || doc.contents === null)) return null;
  return doc;
}

function topicsOf(doc) {
  const value = doc.get("topics", true);
  if (value === undefined || value === null || (isScalar(value) && value.value === null)) return [];
  if (!isSeq(value) || !value.items.every((item) => isScalar(item) && typeof item.value === "string")) return null;
  return value.items.map((item) => item.value);
}

// The article's topics from its front matter YAML, or null when they cannot be
// read as a list of names.
export function articleTopics(yaml) {
  const doc = frontMatter(yaml);
  return doc ? topicsOf(doc) : null;
}

// Replace only the topics entry of the front matter YAML with a flow list.
// Comments inside the entry are not kept. Topics already in the list keep
// their written form, so the build reads them as before.
export function setArticleTopics(yaml, topics) {
  const doc = frontMatter(yaml);
  if (!doc || topicsOf(doc) === null) throw new Error(EDIT_TOPICS_YAML);
  const eol = eolOf(yaml);
  const pair = isMap(doc.contents) ? doc.contents.items.find((item) => isScalar(item.key) && item.key.value === "topics") : undefined;
  const written = new Map();
  for (const item of isSeq(pair?.value) ? pair.value.items : []) {
    const source = yaml.slice(item.range[0], item.range[1]);
    // A quoted or plain-word source means the same inside a flow list.
    if (/^(?:"[^"\n]*(?:\\.[^"\n]*)*"|'[^'\n]*(?:''[^'\n]*)*'|[\p{L}\p{N}][\p{L}\p{N}_.-]*)$/u.test(source))
      written.set(item.value, source);
  }
  const entry = `topics: [${topics.map((id) => written.get(id) ?? scalar(id)).join(", ")}]`;
  let result;
  if (pair) {
    const start = pair.key.range[0];
    const end = pair.value ? pair.value.range[1] : pair.key.range[1];
    const rest = yaml.slice(end);
    // A block list's range ends after its last line break; keep one.
    result = yaml.slice(0, start) + entry + (/^\r?\n/.test(rest) || !/\r?\n$/.test(yaml.slice(start, end)) ? "" : eol) + rest;
  } else {
    result = yaml + (yaml && !/\r?\n$/.test(yaml) ? eol : "") + entry + eol;
  }
  const before = doc.toJS() ?? {};
  const after = frontMatter(result)?.toJS();
  if (!after || JSON.stringify(after.topics) !== JSON.stringify(topics) ||
      JSON.stringify({ ...before, topics: undefined }) !== JSON.stringify({ ...after, topics: undefined }))
    throw new Error(EDIT_TOPICS_YAML);
  return result;
}
