import { isMap, parseDocument } from "yaml";
import { eolOf, quoted, readFields, setField, specialWord } from "./frontmatter.mjs";

export const EDIT_TOPICS_YAML = "Edit the topics in the front matter YAML.";

// Plain words, which every YAML reader takes as the same string. cfgb build's
// decoder differs from this editor's on numbers such as 0b101 or 1_000 and on
// other special forms, so anything else is double-quoted.
const plainWord = (value) => /^\p{L}[\p{L}\p{N}_-]*$/u.test(value) && !specialWord(value);

// A string as a YAML scalar that is safe in flow and block context.
function scalar(value) {
  return plainWord(value) ? value : quoted(value);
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

// The article's topics from its front matter YAML, or null when they cannot be
// read as a list of names.
export function articleTopics(yaml) {
  return readFields(yaml)?.topics ?? null;
}

// Replace only the topics entry of the front matter YAML with a flow list.
// Comments inside the entry are not kept. Topics already in the list keep
// their written form, so the build reads them as before.
export function setArticleTopics(yaml, topics) {
  try {
    return setField(yaml, "topics", topics);
  } catch (error) {
    throw new Error(EDIT_TOPICS_YAML, { cause: error });
  }
}
