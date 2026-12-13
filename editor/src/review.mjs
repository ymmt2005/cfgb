import { markdown } from "@codemirror/lang-markdown";
import { yaml, yamlFrontmatter } from "@codemirror/lang-yaml";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { diffArrays, diffWordsWithSpace } from "diff";

// Marks for the rendered diff, inside the sandboxed frame.
export const DIFF_CSS = `
ins { background: #dcf3e3; color: #14532d; text-decoration: underline 2px #2e8b57; text-underline-offset: 3px; }
del { background: #fbe3dd; color: #8a2a12; text-decoration: line-through; }
.cfgb-added { box-shadow: -6px 0 0 #2e8b57; background: #f0faf3; }
.cfgb-removed { box-shadow: -6px 0 0 #c2410c; background: #fdf1ee; opacity: .75; }
.cfgb-changed { box-shadow: -6px 0 0 #b7791f; }
.cfgb-skip { color: #6b7280; font: .85rem system-ui, sans-serif; text-align: center; border-block: 1px dashed #d1d5db; padding: .4rem; margin: 1rem 0; }
.cfgb-note { color: #6b7280; font: .9rem system-ui, sans-serif; }
`;

// Blocks whose words are compared in place. Others, such as images, tables,
// code and diagrams, show their old and new versions one after the other.
const WHOLE = "img, svg, picture, video, audio, iframe, table, pre, figure";
const wordwise = (a, b) => a.tagName === b.tagName && !a.matches(WHOLE) && !a.querySelector(WHOLE) &&
  !b.matches(WHOLE) && !b.querySelector(WHOLE);

const blocks = (html) => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return [...template.content.childNodes].filter((node) => node.nodeType === Node.ELEMENT_NODE ||
    (node.nodeType === Node.TEXT_NODE && node.data.trim()));
};

const outer = (node) => node.nodeType === Node.ELEMENT_NODE ? node.outerHTML : node.data;

// Mark the words of the new block that differ from the old one: <ins> around
// added text and <del> with removed text, keeping the new block's markup.
function markWords(before, after) {
  const parts = diffWordsWithSpace(before.textContent, after.textContent);
  const doc = after.ownerDocument;
  const texts = [];
  const walker = doc.createTreeWalker(after, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode);
  let index = 0;
  let offset = 0;
  for (const part of parts) {
    if (part.removed) {
      const removed = doc.createElement("del");
      removed.textContent = part.value;
      if (index >= texts.length) after.append(removed);
      else {
        if (offset > 0) {
          texts.splice(index + 1, 0, texts[index].splitText(offset));
          index++;
          offset = 0;
        }
        texts[index].before(removed);
      }
      continue;
    }
    let remaining = part.value.length;
    while (remaining > 0 && index < texts.length) {
      const available = texts[index].data.length - offset;
      if (available === 0) {
        index++;
        offset = 0;
        continue;
      }
      const take = Math.min(available, remaining);
      if (part.added) {
        let target = texts[index];
        if (offset > 0) {
          target = target.splitText(offset);
          texts.splice(++index, 0, target);
        }
        if (take < target.data.length) texts.splice(index + 1, 0, target.splitText(take));
        const added = doc.createElement("ins");
        target.before(added);
        added.append(target);
        index++;
        offset = 0;
      } else offset += take;
      remaining -= take;
    }
  }
  return after;
}

function marked(node, className) {
  if (node.nodeType === Node.ELEMENT_NODE) {
    node.classList.add(className);
    return node;
  }
  const wrapper = document.createElement("p");
  wrapper.className = className;
  wrapper.append(node);
  return wrapper;
}

// The new body's rendered HTML with the changes from the old one marked, and
// long runs of unchanged blocks folded to keep the changes in view.
export function bodyDiff(beforeHTML, afterHTML, { context = 1 } = {}) {
  const before = blocks(beforeHTML);
  const after = blocks(afterHTML);
  if (!before.length) return { html: afterHTML, changed: after.length > 0 };
  const parts = diffArrays(before.map(outer), after.map(outer));
  const rows = [];
  let b = 0;
  let a = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      for (let n = 0; n < part.count; n++) rows.push({ node: after[a + n], same: true });
      a += part.count;
      b += part.count;
      continue;
    }
    // A removal followed by an addition pairs its blocks in order.
    const removed = part.removed ? part.count : 0;
    const next = part.removed && parts[i + 1]?.added ? parts[++i] : part.added ? part : undefined;
    const added = next ? next.count : 0;
    for (let n = 0; n < Math.max(removed, added); n++) {
      const old = n < removed ? before[b + n] : undefined;
      const now = n < added ? after[a + n] : undefined;
      if (old && now && old.nodeType === Node.ELEMENT_NODE && now.nodeType === Node.ELEMENT_NODE && wordwise(old, now)) {
        rows.push({ node: marked(markWords(old, now), "cfgb-changed") });
        continue;
      }
      if (old) rows.push({ node: marked(old, "cfgb-removed") });
      if (now) rows.push({ node: marked(now, "cfgb-added") });
    }
    b += removed;
    a += added;
  }
  const changed = rows.some((row) => !row.same);
  const shown = rows.map((row, index) => row.same &&
    !rows.slice(Math.max(0, index - context), index + context + 1).some((near) => !near.same) ? null : row.node);
  const html = [];
  for (let index = 0; index < shown.length;) {
    if (shown[index]) {
      html.push(outer(shown[index++]));
      continue;
    }
    const start = index;
    while (index < shown.length && !shown[index]) index++;
    const count = index - start;
    html.push(`<p class="cfgb-skip">${count} unchanged ${count === 1 ? "block" : "blocks"}</p>`);
  }
  return { html: changed ? html.join("") : `<p class="cfgb-note">The text did not change.</p>`, changed };
}

// A read-only, highlighted view of the new text with the old text's lines
// shown where they changed.
export function sourceDiff(parent, path, before, after) {
  const language = path.endsWith(".md") ? [yamlFrontmatter({ content: markdown() })]
    : /\.ya?ml$/.test(path) ? [yaml()] : [];
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: after,
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        ...language,
        syntaxHighlighting(defaultHighlightStyle),
        unifiedMergeView({ original: before, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 6 } }),
      ],
    }),
  });
}
