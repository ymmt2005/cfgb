import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";

// A string lower-cased character by character, with the offsets in the
// string of where each of its UTF-16 units' character starts and ends, as
// lower-casing can change a character's length. The final sigma ς, which
// lower-casing a word gives, is σ, as lower-casing Σ alone gives.
function fold(text) {
  let folded = "";
  const starts = [], ends = [];
  for (let at = 0; at < text.length;) {
    const character = String.fromCodePoint(text.codePointAt(at));
    const lower = character.toLowerCase().replace("ς", "σ");
    for (let unit = 0; unit < lower.length; unit++) {
      starts.push(at);
      ends.push(at + character.length);
    }
    folded += lower;
    at += character.length;
  }
  return { folded, starts, ends };
}

// Where a text occurs in a string, by UTF-16 offsets, as both ProseMirror
// positions and CodeMirror offsets count.
export function occurrences(text, query, { caseSensitive = false } = {}) {
  if (!query) return [];
  const found = [];
  if (caseSensitive) {
    for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) found.push({ from: at, to: at + query.length });
    return found;
  }
  const { folded, starts, ends } = fold(text);
  const needle = fold(query).folded;
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + needle.length))
    found.push({ from: starts[at], to: ends[at + needle.length - 1] });
  return found;
}

const findKey = new PluginKey("cfgbFind");

// Replace a match with text, keeping the marks of the text it replaces, such
// as a link around the whole match.
function replaceMatch(tr, { from, to }, text) {
  const marks = tr.doc.nodeAt(from)?.marks ?? [];
  if (!text) return tr.delete(from, to);
  return tr.replaceWith(from, to, tr.doc.type.schema.text(text, marks));
}

function nextMatch(found, { from, to }, direction) {
  const index = direction > 0 ? found.findIndex((match) => match.from >= to) : found.findLastIndex((match) => match.to <= from);
  return index >= 0 ? index : direction > 0 ? 0 : found.length - 1;
}

// The matches in a document, each inside one textblock. An image or a line
// break counts as one character that no text matches.
function documentMatches(doc, query, options) {
  const found = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, "￼");
    for (const { from, to } of occurrences(text, query, options)) found.push({ from: pos + 1 + from, to: pos + 1 + to });
    return false;
  });
  return found;
}

// Highlights the find bar's matches in the rich-text editor.
export const findHighlight = $prose(() => new Plugin({
  key: findKey,
  state: {
    init: () => ({ query: "", options: {}, current: -1, matches: [] }),
    apply(tr, value) {
      const meta = tr.getMeta(findKey);
      const next = meta ? { ...value, ...meta } : value;
      if (!meta && !tr.docChanged) return value;
      return { ...next, matches: documentMatches(tr.doc, next.query, next.options) };
    },
  },
  props: {
    decorations(state) {
      const { matches, current } = findKey.getState(state);
      if (!matches.length) return DecorationSet.empty;
      return DecorationSet.create(state.doc, matches.map(({ from, to }, index) =>
        Decoration.inline(from, to, { class: index === current ? "find-match find-current" : "find-match" })));
    },
  },
}));

// The find bar's view of the rich-text editor.
export function proseFinder(view) {
  const matches = () => findKey.getState(view.state).matches;
  return {
    search(query, options) {
      view.dispatch(view.state.tr.setMeta(findKey, { query, options, current: -1 }));
      return matches().length;
    },
    // The next match after the selection, or the one before it, wrapping
    // around the document.
    step(direction) {
      const found = matches();
      if (!found.length) return -1;
      const target = nextMatch(found, view.state.selection, direction);
      const { from: start, to: end } = found[target];
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start, end))
        .setMeta(findKey, { current: target }).scrollIntoView());
      return target;
    },
    // Replace the match that the find bar selected, while it is still
    // selected.
    replace(text) {
      const { current } = findKey.getState(view.state);
      const match = matches()[current];
      const { from, to } = view.state.selection;
      if (!match || match.from !== from || match.to !== to) return false;
      view.dispatch(replaceMatch(view.state.tr, match, text).setMeta(findKey, { current: -1 }));
      return true;
    },
    replaceAll(text) {
      const found = matches();
      const tr = view.state.tr;
      for (const match of [...found].reverse()) replaceMatch(tr, match, text);
      view.dispatch(tr.setMeta(findKey, { current: -1 }));
      return found.length;
    },
    // The number of matches, which the highlight keeps as the text changes.
    count: () => matches().length,
    clear() {
      view.dispatch(view.state.tr.setMeta(findKey, { query: "", current: -1 }));
    },
    focus: () => view.focus(),
  };
}

// The find bar's view of the Markdown source, which selects each match. Each
// CodeMirror view has one, which keeps the search.
const sourceFinders = new WeakMap();
export function sourceFinder(view) {
  if (!sourceFinders.has(view)) sourceFinders.set(view, newSourceFinder(view));
  return sourceFinders.get(view);
}

function newSourceFinder(view) {
  let query = "", options = {}, current = -1;
  // The text with one character for each line break, as CodeMirror counts
  // positions whatever the file's line separator.
  const matches = () => occurrences(view.state.doc.toString(), query, options);
  const select = (index) => {
    const match = matches()[index];
    current = index;
    view.dispatch({ selection: { anchor: match.from, head: match.to }, scrollIntoView: true });
    return index;
  };
  return {
    search(text, next) {
      query = text;
      options = next;
      current = -1;
      return matches().length;
    },
    step(direction) {
      const found = matches();
      if (!found.length) return -1;
      return select(nextMatch(found, view.state.selection.main, direction));
    },
    replace(text) {
      const match = matches()[current];
      const { from, to } = view.state.selection.main;
      if (!match || match.from !== from || match.to !== to) return false;
      view.dispatch({ changes: { from, to, insert: text } });
      current = -1;
      return true;
    },
    replaceAll(text) {
      const found = matches();
      view.dispatch({ changes: found.map(({ from, to }) => ({ from, to, insert: text })) });
      current = -1;
      return found.length;
    },
    count: () => matches().length,
    clear() { query = ""; current = -1; },
    focus: () => view.focus(),
  };
}

// The find bar: the text to find, how many matches there are and which is
// selected, the text to replace them with, and its buttons. finder() gives
// the view of the open editor.
export function findBar(elements, finder) {
  const { bar, find, replace, count, caseSensitive, previous, next, replaceOne, replaceAll, close } = elements;
  let total = 0, index = -1;
  const show = () => {
    count.textContent = !find.value ? "" : !total ? "No results" : index < 0 ? `${total} found` : `${index + 1} of ${total}`;
    for (const control of [previous, next, replaceOne, replaceAll]) control.disabled = !total;
  };
  const search = () => {
    total = finder()?.search(find.value, { caseSensitive: caseSensitive.checked }) ?? 0;
    index = -1;
    show();
  };
  const step = (direction) => {
    if (!total) return;
    index = finder().step(direction);
    show();
  };
  find.addEventListener("input", search);
  caseSensitive.addEventListener("change", search);
  find.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    step(event.shiftKey ? -1 : 1);
  });
  replace.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    replaceOne.click();
  });
  previous.onclick = () => step(-1);
  next.onclick = () => step(1);
  replaceOne.onclick = () => {
    if (!finder().replace(replace.value)) return step(1);
    search();
    step(1);
  };
  replaceAll.onclick = () => {
    const replaced = finder().replaceAll(replace.value);
    search();
    count.textContent = `Replaced ${replaced}`;
    // The button is disabled once nothing is left to replace.
    find.focus();
  };
  const hide = () => {
    bar.hidden = true;
    finder()?.clear();
    finder()?.focus();
  };
  close.onclick = hide;
  bar.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      hide();
    }
  });
  return {
    open(selected = "") {
      bar.hidden = false;
      if (selected && !selected.includes("\n")) find.value = selected;
      find.focus();
      find.select();
      search();
    },
    // Search again in the editor that is open now.
    refresh() {
      if (!bar.hidden) search();
    },
    // Count the matches again once the text changes, keeping the selected
    // match while it is there.
    update() {
      if (bar.hidden) return;
      const next = finder()?.count() ?? 0;
      if (next === total) return;
      total = next;
      if (index >= total) index = -1;
      show();
    },
  };
}
