import { diffArrays, diffWordsWithSpace } from "diff";

// Marks for the rendered diff, inside the sandboxed frame. Block backgrounds
// are translucent so that the page's text stays readable in its dark theme.
export const DIFF_CSS = `
ins.cfgb-ins { background: #dcf3e3; color: #14532d; text-decoration: underline 2px #2e8b57; text-underline-offset: 3px; }
del.cfgb-del { background: #fbe3dd; color: #8a2a12; text-decoration: line-through; }
.cfgb-added { box-shadow: -6px 0 0 #2e8b57; background: rgb(46 139 87 / 10%); }
.cfgb-removed { box-shadow: -6px 0 0 #c2410c; background: rgb(194 65 12 / 10%); opacity: .75; }
.cfgb-source { white-space: pre-wrap; font: .85rem ui-monospace, monospace; }
.cfgb-changed { box-shadow: -6px 0 0 #b7791f; }
.cfgb-skip { color: #6b7280; font: .85rem system-ui, sans-serif; text-align: center; border-block: 1px dashed #d1d5db; padding: .4rem; margin: 1rem 0; }
.cfgb-note { color: #6b7280; font: .9rem system-ui, sans-serif; }
`;

// Blocks whose words are compared in place. Others, such as images, tables,
// code, diagrams and raw HTML whose text is not shown as text, show their old
// and new versions one after the other.
const WHOLE = "img, svg, picture, video, audio, iframe, table, pre, figure, style, script, template, textarea, noscript";
const wordwise = (a, b) => a.tagName === b.tagName && !a.matches(WHOLE) && !a.querySelector(WHOLE) &&
  !b.matches(WHOLE) && !b.querySelector(WHOLE);

// The top-level elements and text of the HTML, each with the white space
// after it, which is a visible space between inline elements.
const blocks = (html) => {
  const template = document.createElement("template");
  template.innerHTML = html;
  const list = [];
  for (const node of template.content.childNodes) {
    if (node.nodeType === Node.ELEMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.data.trim())) {
      list.push({ node, space: "" });
    } else if (node.nodeType === Node.TEXT_NODE && list.length) list.at(-1).space += node.data;
  }
  return list;
};

// A block as HTML; text outside elements is escaped as the page shows it.
const outer = (node) => {
  if (node.nodeType === Node.ELEMENT_NODE) return node.outerHTML;
  const wrapper = document.createElement("template");
  wrapper.content.append(node.cloneNode());
  return wrapper.innerHTML;
};

// Mark the words of the new block that differ from the old one: <ins> around
// added text and <del> with removed text, keeping the new block's markup.
// Their class tells them from the page's own <ins> and <del>, such as
// Markdown's ~~strikethrough~~.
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
      removed.className = "cfgb-del";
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
        added.className = "cfgb-ins";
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
  // Scripts and templates are not shown, and a removed style sheet would still
  // style the page; show their source instead.
  const hidden = className === "cfgb-removed" ? "style, script, template" : "script, template";
  if (className !== "cfgb-changed" && node.nodeType === Node.ELEMENT_NODE) {
    for (const style of node.matches(hidden) ? [node] : node.querySelectorAll(hidden)) {
      const source = document.createElement("pre");
      source.className = "cfgb-source";
      source.textContent = style.outerHTML;
      if (style === node) node = source;
      else style.replaceWith(source);
    }
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    node.classList.add(className);
    return node;
  }
  const wrapper = document.createElement("p");
  wrapper.className = className;
  wrapper.append(node);
  return wrapper;
}

// A rendered block as the review compares it, without what differs between
// two renderings of the same text: the prefixes of the versions' diagram IDs,
// and the code-block styles, which lead whichever code block comes first.
export function reviewedBlock(block) {
  return block.replaceAll("review-old-diagram-", "review-new-diagram-")
    .replace(/^<div class="expressive-code"><style>[^]*?<\/style>/, '<div class="expressive-code">');
}

// The new body's rendered HTML with the changes from the old one marked, and
// long runs of unchanged blocks folded to keep the changes in view. Blocks
// are compared as HTML after same, which can remove differences that are not
// changes.
export function bodyDiff(beforeHTML, afterHTML, same = (html) => html) {
  const before = blocks(beforeHTML);
  const after = blocks(afterHTML);
  const parts = diffArrays(before.map(({ node }) => same(outer(node))), after.map(({ node }) => same(outer(node))));
  const rows = [];
  let b = 0;
  let a = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      for (let n = 0; n < part.count; n++) rows.push({ ...after[a + n], same: true, was: before[b + n].space });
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
      if (old && now && old.node.nodeType === Node.ELEMENT_NODE && now.node.nodeType === Node.ELEMENT_NODE &&
        wordwise(old.node, now.node)) {
        rows.push({ node: marked(markWords(old.node, now.node), "cfgb-changed"), space: now.space });
        continue;
      }
      if (old) rows.push({ node: marked(old.node, "cfgb-removed"), space: old.space });
      if (now) rows.push({ node: marked(now.node, "cfgb-added"), space: now.space });
    }
    b += removed;
    a += added;
  }
  if (rows.every((row) => row.same)) {
    return rows.some((row) => !row.was !== !row.space)
      ? `<p class="cfgb-note">Only the space between blocks changed; see the source diff.</p>`
      : `<p class="cfgb-note">The text did not change.</p>`;
  }
  // An unchanged block next to a change is shown with it.
  const shown = rows.map((row, index) => row.same &&
    !rows.slice(Math.max(0, index - 1), index + 2).some((near) => !near.same) ? null : row);
  const html = [];
  for (let index = 0; index < shown.length;) {
    if (shown[index]) {
      const { node, space } = shown[index++];
      html.push(outer(node) + space);
      continue;
    }
    const start = index;
    while (index < shown.length && !shown[index]) index++;
    const count = index - start;
    html.push(`<p class="cfgb-skip">${count} unchanged ${count === 1 ? "block" : "blocks"}</p>`);
    // Folded style sheets still style the page.
    for (const { node } of rows.slice(start, index)) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      for (const style of node.matches("style") ? [node] : node.querySelectorAll("style")) html.push(style.outerHTML);
    }
  }
  return html.join("");
}
