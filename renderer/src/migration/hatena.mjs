// Hatena migration transforms shared with `cfgb import hatena plan`.
//
// Markdown is parsed with the renderer's own syntax, and every change is an
// edit of the original source range, so untouched Markdown keeps its bytes.
// Hatena notation is not Markdown: it is located in the source text of
// paragraphs, headings and table cells, outside code, raw HTML and explicit
// links. Heading IDs come from the renderer itself.
import { parseFragment } from "parse5";
import { renderMarkdown } from "../markdown/index.mjs";
import { escapeHtml, transformAttributes, walkElements } from "../markdown/html-attributes.mjs";
import { transformSrcset } from "../markdown/srcset.mjs";
import { markdownSyntax, walk } from "../markdown/syntax.mjs";

const HATENA_PARTS = "hatenablog-parts.com";

// convertEntry turns one source entry into proposed Markdown. HTML entries
// stay raw HTML; only their embed scripts change. findings describe what was
// converted and what still needs a human decision.
export function convertEntry({ type, body, formatted }) {
  const embeds = formattedEmbeds(formatted ?? "");
  // An iframe the author wrote is part of the body, not an embed to match.
  const authored = new Set();
  walkRawHtml(body, type, (node) => {
    const src = node.tagName === "iframe" && node.attrs.find((a) => a.name === "src")?.value;
    if (src) authored.add(absoluteSrc(src));
  });
  embeds.uncited = embeds.uncited.filter((iframe) => !authored.has(iframe.src));
  const findings = [];
  if (type === "text/html") {
    findings.push(finding("review", "html-source", "HTML entry kept as raw HTML; check its rendering"));
    const markdown = replaceScripts(body, embeds, findings);
    for (const name of unknownNotation(markdown)) findings.push(finding("review", "hatena-notation", `unconverted Hatena notation ${name}`));
    return { markdown, findings };
  }
  if (type !== "text/x-markdown") {
    findings.push(finding("review", "unsupported-syntax", `${type} entry kept unchanged; convert it by hand`));
    return { markdown: body, findings };
  }
  return { markdown: convertMarkdown(body, embeds, findings), findings };
}

function finding(level, code, message) {
  return { level, code, message };
}

// LITERAL_ELEMENTS keep their contents as written: text in code-like
// elements is literal, and a link cannot contain another link.
const LITERAL_ELEMENTS = new Set(["a", "code", "kbd", "pre", "samp", "script", "style", "textarea"]);

function convertMarkdown(source, embeds, findings) {
  const tree = markdownSyntax().parse(source);
  const edits = [];
  // Converted footnotes take numbers that the entry's own footnotes do not use.
  const footnotes = [];
  const usedFootnotes = new Set();
  walk(tree, (node) => {
    if (node.type === "footnoteDefinition" || node.type === "footnoteReference") usedFootnotes.add(node.identifier);
  });
  let footnoteNumber = 0;
  const nextFootnote = () => {
    do footnoteNumber++;
    while (usedFootnotes.has(String(footnoteNumber)));
    return String(footnoteNumber);
  };
  walk(tree, (node) => {
    if (node.type === "html") {
      const value = source.slice(node.position.start.offset, node.position.end.offset);
      const replaced = replaceFotolifeInHtml(replaceScripts(value, embeds, findings), embeds, findings);
      if (replaced !== value) edits.push({ start: node.position.start.offset, end: node.position.end.offset, value: replaced });
      return;
    }
    if (!["paragraph", "heading", "tableCell"].includes(node.type)) return;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    const protectedRanges = [];
    const openElements = new Map();
    walk(node, (child) => {
      if (child === node || !child.position) return;
      if (["inlineCode", "html", "image", "imageReference", "linkReference"].includes(child.type) ||
          (child.type === "link" && /^[[<!]/.test(source.slice(child.position.start.offset, child.position.end.offset))))
        protectedRanges.push([child.position.start.offset, child.position.end.offset]);
      // Inline raw HTML is a node per tag: protect what lies between the
      // tags of a literal element too.
      const tag = child.type === "html" && child.value.match(/^<(\/?)([a-z][a-z0-9-]*)/i);
      if (!tag || !LITERAL_ELEMENTS.has(tag[2].toLowerCase())) return;
      const name = tag[2].toLowerCase();
      if (!tag[1] && !/\/>$/.test(child.value)) {
        if (!openElements.has(name)) openElements.set(name, child.position.start.offset);
      } else if (tag[1] && openElements.has(name)) {
        protectedRanges.push([openElements.get(name), child.position.end.offset]);
        openElements.delete(name);
      }
    });
    const text = source.slice(start, end);
    // A notation may contain protected nodes (code in a footnote), but it
    // cannot start or end inside one.
    const inside = (offset) => protectedRanges.some(([a, b]) => offset >= a && offset < b);
    let last = -1;
    for (const match of [...notationMatches(text), ...footnoteMatches(text, (i) => inside(start + i))].sort((a, b) => a.index - b.index)) {
      const from = start + match.index;
      const to = from + match.text.length;
      if (from < last || inside(from) || inside(to - 1)) continue;
      last = to;
      let replacement;
      if (match.kind === "footnote") {
        const offset = from + 2;
        const inner = convertText(match.inner, (i) => inside(offset + i), embeds, findings);
        const label = nextFootnote();
        footnotes.push({ label, text: inner.replace(/\s*\n\s*/g, " ") });
        findings.push(finding("info", "footnote", "converted a ((footnote)) to a Markdown footnote"));
        replacement = `[^${label}]`;
      } else {
        replacement = convertNotation(match, embeds, findings);
      }
      if (replacement === undefined) continue;
      if (replacement === "" && text.trim() === match.text && node.type === "paragraph") {
        edits.push({ start, end: blockEnd(source, end), value: "" });
      } else {
        edits.push({ start: from, end: to, value: replacement });
      }
    }
  });
  let markdown = applyEdits(source, edits);
  if (footnotes.length) {
    markdown = markdown.replace(/\n*$/, "\n\n") + footnotes.map(({ label, text }) => `[^${label}]: ${text}`).join("\n") + "\n";
  }
  for (const name of unknownNotation(markdown)) findings.push(finding("review", "hatena-notation", `unconverted Hatena notation ${name}`));
  return markdown;
}

// convertText converts the notation in text outside protected offsets, such as
// the inside of a footnote.
function convertText(text, isProtected, embeds, findings) {
  const edits = [];
  let last = -1;
  for (const match of notationMatches(text)) {
    const end = match.index + match.text.length;
    if (match.index < last || isProtected(match.index) || isProtected(end - 1)) continue;
    last = end;
    const replacement = convertNotation(match, embeds, findings);
    if (replacement !== undefined) edits.push({ start: match.index, end, value: replacement });
  }
  return applyEdits(text, edits);
}

// blockEnd extends a removed paragraph over the blank line that follows it.
function blockEnd(source, end) {
  const rest = source.slice(end).match(/^[ \t]*\r?\n(?:[ \t]*\r?\n)?/);
  return end + (rest ? rest[0].length : 0);
}

const FOTOLIFE_SOURCE = String.raw`\[f:id:(?<user>[^:\]\s]+):(?<id>\d{14})[a-z]?(?::(?:plain|image|movie)[^\]]*)?\]`;
const FOTOLIFE = new RegExp(FOTOLIFE_SOURCE, "g");

// HTTP notation options other than :title and :embed (with :cite) have no
// conversion; such a notation is reported, not read as a bare URL.
const NOTATION = new RegExp(
  [
    String.raw`(?<contents>\[:contents\])`,
    String.raw`\[(?<url>https?:\/\/[^\s\]]+?):(?<kind>embed|title)(?::cite)?(?:=(?<label>[^\]]*))?\]`,
    String.raw`(?<options>\[https?:\/\/[^\s\]]+?(?::(?:title|embed|cite|bookmark|image|barcode|detail|movie)(?:=[^\]:]*)?)+\])`,
    String.raw`\[(?<bare>https?:\/\/[^\s\]]+)\]`,
    FOTOLIFE_SOURCE,
  ].join("|"),
  "gs",
);

function notationMatches(text) {
  return [...text.matchAll(NOTATION)].map((m) => ({ index: m.index, text: m[0], ...m.groups }));
}

// footnoteMatches finds ((footnotes)) whose delimiters are outside code.
function footnoteMatches(text, isProtected) {
  const matches = [];
  let open = text.indexOf("((");
  while (open >= 0) {
    if (isProtected(open)) {
      open = text.indexOf("((", open + 1);
      continue;
    }
    let close = text.indexOf("))", open + 2);
    while (close >= 0 && isProtected(close)) close = text.indexOf("))", close + 1);
    if (close < 0) break;
    if (close > open + 2) {
      matches.push({ index: open, kind: "footnote", text: text.slice(open, close + 2), inner: text.slice(open + 2, close) });
    }
    open = text.indexOf("((", close + 2);
  }
  return matches;
}

function convertNotation({ text, contents, url, kind, label, options, bare, user, id }, embeds, findings) {
  if (contents) {
    findings.push(finding("info", "contents", "removed [:contents]; the layout renders a table of contents"));
    return "";
  }
  if (options) {
    findings.push(finding("review", "hatena-notation", `unconverted Hatena notation ${options}`));
    return undefined;
  }
  if (url && kind === "title") {
    const title = label ?? embeds.titles.get(url) ?? url;
    findings.push(finding("info", "title-link", `converted [${url}:title] to a link`));
    return `[${escapeLabel(title)}](${destination(url)})`;
  }
  if (url && kind === "embed") return convertEmbed(url, embeds, findings);
  if (bare) return `<${bare}>`;
  if (id) {
    const src = embeds.fotolife.get(fotolifeKey(user, id));
    if (!src) {
      findings.push(finding("review", "fotolife", `no rendered image for [f:id:${user}:${id}]`));
      return undefined;
    }
    findings.push(finding("info", "fotolife", `converted Fotolife image ${id}`));
    return `![](${destination(src)})`;
  }
  return undefined;
}

function convertEmbed(url, embeds, findings) {
  const embed = embeds.byUrl.get(url) ?? takeUncited(embeds, url);
  if (embed?.kind === "iframe") {
    findings.push(finding("review", "iframe", `kept the ${new URL(embed.src).host} iframe for ${url}`));
    return embed.html;
  }
  if (embed?.kind === "tweet") {
    findings.push(finding("info", "tweet", `kept the text of ${url} without the Twitter script`));
    return embed.html;
  }
  findings.push(finding("info", "embed-link", `converted [${url}:embed] to a link`));
  const title = embed?.title || embeds.titles.get(url);
  return title ? `[${escapeLabel(title)}](${destination(url)})` : `<${url}>`;
}

// takeUncited matches an embed whose rendering has no <cite> to the first
// unmatched iframe of the same site, in document order.
function takeUncited(embeds, url) {
  const site = siteOf(hostOf(url));
  const i = embeds.uncited.findIndex((iframe) => site && siteOf(hostOf(iframe.src)) === site);
  return i < 0 ? undefined : embeds.uncited.splice(i, 1)[0];
}

// siteOf is the last two labels of a host name.
function siteOf(host) {
  return host.split(".").slice(-2).join(".");
}

// escapeLabel makes text literal link text: Markdown punctuation and HTML
// syntax are escaped, and whitespace becomes single spaces.
function escapeLabel(text) {
  return text.replace(/[\\[\]*_`<>&~|]/g, (c) => `\\${c}`).replace(/\s+/g, " ").trim();
}

function destination(url) {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url;
}

function unknownNotation(markdown) {
  const names = new Set();
  for (const m of markdown.matchAll(/\[(?:(asin|isbn|google|wikipedia|keyword|map|tex|youtube|niconico|twitter|instagram|uke|search|amazon)):[^\]\n]*\]|\[f:id:[^\]\n]*\]/g))
    names.add(m[0].length > 60 ? `${m[0].slice(0, 57)}...` : m[0]);
  return names;
}

// formattedEmbeds reads Hatena's rendering of an entry: link titles, Fotolife
// image URLs, the HTML of each embed keyed by its source URL, and the iframes
// that have no <cite> naming their source URL.
export function formattedEmbeds(formatted) {
  const titles = new Map();
  const fotolife = new Map();
  const byUrl = new Map();
  const uncited = [];
  const fragment = parseFragment(formatted, { sourceCodeLocationInfo: true });
  const slice = (node) => formatted.slice(node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset);
  walkElements(fragment, (node) => {
    const attr = (name) => node.attrs?.find((a) => a.name === name)?.value;
    if (node.tagName === "a" && attr("href") && !titles.has(attr("href"))) {
      const text = textContent(node).trim();
      if (text) titles.set(attr("href"), text);
    }
    if (node.tagName === "img") {
      // Fotolife paths are /fotolife/<initial>/<user>/<date>/<id>.<ext>; a
      // timestamp id is only unique per user.
      const m = (attr("src") ?? "").match(/\/fotolife\/[^/]+\/([^/]+)\/\d{8}\/(\d{14})\.[a-z]+(?:$|\?)/i);
      const key = m && fotolifeKey(m[1], m[2]);
      if (key && !fotolife.has(key)) fotolife.set(key, absoluteSrc(attr("src")));
    }
    if (node.tagName === "iframe" && attr("src")) {
      const src = absoluteSrc(attr("src"));
      const host = hostOf(src);
      if (host === HATENA_PARTS) {
        const target = new URL(src).searchParams.get("url");
        if (target) byUrl.set(target, { kind: "card", title: attr("title") ?? "" });
        return;
      }
      const iframe = { kind: "iframe", src, rawSrc: attr("src"), html: transformAttributes(slice(node), (a) => (a.name === "src" ? src : undefined)) };
      const cite = citationAfter(node);
      if (cite) byUrl.set(cite, iframe);
      else uncited.push(iframe);
    }
    if (node.tagName === "blockquote" && /\btwitter-tweet\b/.test(attr("class") ?? "")) {
      let status;
      walkElements(node, (child) => {
        const href = child.attrs?.find((a) => a.name === "href")?.value;
        if (child.tagName === "a" && /\/status(?:es)?\/\d+/.test(href ?? "")) status = href;
      });
      if (status) {
        const html = slice(node);
        byUrl.set(status, { kind: "tweet", html });
        byUrl.set(status.replace(/\?.*$/, ""), { kind: "tweet", html });
      }
    }
  });
  return { titles, fotolife, byUrl, uncited };
}

// fotolifeKey identifies a Fotolife image; Hatena IDs ignore case.
function fotolifeKey(user, id) {
  return `${user.toLowerCase()}:${id}`;
}

function citationAfter(node) {
  const siblings = node.parentNode?.childNodes ?? [];
  for (let i = siblings.indexOf(node) + 1; i < siblings.length; i++) {
    const next = siblings[i];
    if (next.nodeName === "#text" && !next.value.trim()) continue;
    if (next.tagName !== "cite") return undefined;
    let href;
    walkElements(next, (child) => {
      if (!href && child.tagName === "a") href = child.attrs.find((a) => a.name === "href")?.value;
    });
    return href;
  }
  return undefined;
}

function absoluteSrc(src) {
  return src.startsWith("//") ? `https:${src}` : src;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function textContent(node) {
  if (node.nodeName === "#text") return node.value;
  return (node.childNodes ?? []).map(textContent).join("");
}

// replaceFotolifeInHtml converts Fotolife notation in the text of raw HTML,
// such as the <figure> Hatena writes around captioned images, to an img
// element. Comments, attribute values and the text of literal elements are
// kept as written.
function replaceFotolifeInHtml(html, embeds, findings) {
  if (!html.includes("[f:id:")) return html;
  const edits = [];
  const visit = (node, literal) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeName === "#text") {
        if (literal || !child.sourceCodeLocation) continue;
        const { startOffset, endOffset } = child.sourceCodeLocation;
        for (const m of html.slice(startOffset, endOffset).matchAll(FOTOLIFE)) {
          const { user, id } = m.groups;
          const src = embeds.fotolife.get(fotolifeKey(user, id));
          if (!src) {
            findings.push(finding("review", "fotolife", `no rendered image for [f:id:${user}:${id}]`));
            continue;
          }
          findings.push(finding("info", "fotolife", `converted Fotolife image ${id}`));
          const start = startOffset + m.index;
          edits.push({ start, end: start + m[0].length, value: `<img src="${escapeHtml(src)}" alt="">` });
        }
      } else if (child.childNodes) {
        visit(child, literal || LITERAL_ELEMENTS.has(child.tagName));
      }
    }
  };
  visit(parseFragment(html, { sourceCodeLocationInfo: true }), false);
  return applyEdits(html, edits);
}

// replaceScripts turns script-based embeds into links: the CSP allows iframes
// but not third-party scripts. Other scripts are removed and reported.
function replaceScripts(html, embeds, findings) {
  if (!/<script/i.test(html)) return html;
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const edits = [];
  walkElements(fragment, (node) => {
    if (node.tagName !== "script" || !node.sourceCodeLocation) return;
    const src = absoluteSrc(node.attrs.find((a) => a.name === "src")?.value ?? "");
    const dataId = node.attrs.find((a) => a.name === "data-id")?.value;
    let value = "";
    const gist = src.match(/^(https:\/\/gist\.github\.com\/[^?#]+)\.js(?:[?#].*)?$/);
    if (gist) {
      value = `<a href="${escapeHtml(gist[1])}">${escapeHtml(gist[1])}</a>`;
      findings.push(finding("info", "gist", `replaced the Gist script ${src} with a link`));
    } else if (/speakerdeck\.com\/assets\/embed\.js$/.test(src) && dataId) {
      const player = `https://speakerdeck.com/player/${encodeURIComponent(dataId)}`;
      value = `<a href="${escapeHtml(player)}">${escapeHtml(player)}</a>`;
      findings.push(finding("review", "speakerdeck-script", `replaced the SpeakerDeck script with a link to ${player}`));
    } else if (/platform\.twitter\.com\/widgets\.js$/.test(src)) {
      findings.push(finding("info", "tweet", "removed the Twitter widgets script"));
    } else {
      findings.push(finding("review", "script", `removed a script${src ? ` from ${src}` : ""}`));
    }
    edits.push({ start: node.sourceCodeLocation.startOffset, end: node.sourceCodeLocation.endOffset, value });
  });
  return applyEdits(html, edits);
}

function applyEdits(source, edits) {
  edits.sort((a, b) => b.start - a.start);
  let result = source;
  let limit = Infinity;
  for (const edit of edits) {
    // Overlapping edits cannot both apply; keep the later-starting one.
    if (edit.end > limit) continue;
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
    limit = edit.start;
  }
  return result;
}

// sourceHeadings lists the ids of headings in Hatena's rendering, in order.
export function sourceHeadings(formatted) {
  const headings = [];
  walkElements(parseFragment(formatted ?? ""), (node) => {
    if (!/^h[1-6]$/.test(node.tagName)) return;
    const id = node.attrs.find((a) => a.name === "id")?.value;
    if (id) headings.push({ id, text: normalizeText(textContent(node)) });
  });
  return headings;
}

// authoredAnchors lists the ids of elements, and the names of <a> elements, in
// raw HTML: in-page link targets that are not headings.
export function authoredAnchors(markdown, type) {
  const anchors = new Set();
  walkRawHtml(markdown, type, (node) => {
    for (const attr of node.attrs ?? []) {
      if (attr.name === "id" || (attr.name === "name" && node.tagName === "a")) anchors.add(attr.value);
    }
  });
  return [...anchors];
}

// walkRawHtml visits the elements an entry's author wrote as HTML: the whole
// body of an HTML entry, or the raw HTML nodes of a Markdown entry.
function walkRawHtml(body, type, visit) {
  if (type === "text/html") walkElements(parseFragment(body), visit);
  else if (type === "text/x-markdown") {
    walk(markdownSyntax().parse(body), (node) => {
      if (node.type === "html") walkElements(parseFragment(node.value), visit);
    });
  }
}

// renderedHeadings returns the heading IDs the renderer assigns to markdown.
export async function renderedHeadings(markdown) {
  const source = "migration.md";
  const index = { entries: { [source]: { url: "/migration/", media: "/media/migration/" } }, routes: [], linkcards: {} };
  const result = await renderMarkdown(markdown, { index, source, onDiagnostic: () => {} });
  return (result.metadata?.headings ?? []).map(({ depth, slug, text }) => ({ depth, slug, text: normalizeText(text) }));
}

function normalizeText(text) {
  return text.replace(/\s+/g, " ").trim();
}

// fragmentMap pairs old heading ids with new ones by heading text, in order.
export function fragmentMap(oldHeadings, newHeadings) {
  const pending = new Map();
  for (const heading of newHeadings) {
    if (!pending.has(heading.text)) pending.set(heading.text, []);
    pending.get(heading.text).push(heading.slug);
  }
  const map = {};
  for (const heading of oldHeadings) {
    const next = pending.get(heading.text)?.shift();
    if (next !== undefined) map[heading.id] = next;
  }
  return map;
}

// rewriteEntry rewrites link and image URLs through resolve, which returns the
// replacement URL or undefined to keep a URL. Bare autolinks get the absolute
// replacement in angle brackets so they stay links; in a heading they become
// links that keep their text, so the heading keeps its ID.
export function rewriteEntry(markdown, { type, resolve }) {
  if (type === "text/html") return rewriteHtml(markdown, resolve);
  // Other source syntaxes are kept unchanged for manual conversion.
  if (type !== "text/x-markdown") return markdown;
  const tree = markdownSyntax().parse(markdown);
  // A definition that an image reference uses names an image.
  const imageDefinitions = new Set();
  walk(tree, (node) => {
    if (node.type === "imageReference") imageDefinitions.add(node.identifier);
  });
  const headings = [];
  walk(tree, (node) => {
    if (node.type === "heading" && node.position) headings.push([node.position.start.offset, node.position.end.offset]);
  });
  const autolink = (start, text, next) =>
    headings.some(([a, b]) => start >= a && start < b) ? `[${escapeLabel(text)}](${destination(next)})` : `<${next}>`;
  const edits = [];
  walk(tree, (node) => {
    if (!node.position) return;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    if (node.type === "html") {
      const value = markdown.slice(start, end);
      const next = rewriteHtml(value, resolve);
      if (next !== value) edits.push({ start, end, value: next });
      return;
    }
    if (!["link", "image", "definition"].includes(node.type) || !node.url) return;
    const kind = node.type === "image" || (node.type === "definition" && imageDefinitions.has(node.identifier)) ? "image" : "link";
    const raw = markdown.slice(start, end);
    if (node.type === "link" && !/^[[<]/.test(raw)) {
      // A GFM literal autolink: its whole source is the URL.
      const next = resolve(node.url, kind, { absolute: true });
      if (next !== undefined) edits.push({ start, end, value: autolink(start, raw, next) });
      return;
    }
    if (node.type === "link" && raw.startsWith("<")) {
      const next = resolve(node.url, kind, { absolute: true });
      if (next !== undefined) edits.push({ start, end, value: autolink(start, raw.slice(1, -1), next) });
      return;
    }
    const range = destinationRange(markdown, node);
    if (!range) return;
    const next = resolve(node.url, kind, {});
    if (next !== undefined) edits.push({ ...range, value: destination(next) });
  });
  return applyEdits(markdown, edits);
}

function rewriteHtml(html, resolve) {
  return transformAttributes(html, (attr, node) => {
    const name = attr.name.toLowerCase();
    if (name === "href" && ["a", "area", "link"].includes(node.tagName)) return resolve(attr.value, "link", {});
    if (name === "src" && ["img", "source"].includes(node.tagName)) return resolve(attr.value, "image", {});
    if (name === "srcset" || name === "imagesrcset") return transformSrcset(attr.value, (url) => resolve(url, "image", {}) ?? url);
    return undefined;
  });
}

// destinationRange finds the source range of a link, image or definition URL.
function destinationRange(source, node) {
  const start = node.position.start.offset;
  const end = node.position.end.offset;
  let i;
  if (node.type === "definition") {
    i = closingBracket(source, start, end);
    if (i < 0 || source[i + 1] !== ":") return null;
    i += 2;
  } else {
    const open = node.type === "image" ? start + 1 : start;
    // A link's label ends where its parsed text ends, whatever brackets code
    // spans or raw HTML in it contain.
    const last = node.type === "link" ? node.children.at(-1)?.position?.end.offset : undefined;
    i = last !== undefined && source[last] === "]" ? last : closingBracket(source, open, end);
    if (i < 0 || source[i + 1] !== "(") return null;
    i += 2;
  }
  while (i < end && /\s/.test(source[i])) i++;
  if (source[i] === "<") {
    const close = source.indexOf(">", i);
    return close < 0 || close > end ? null : { start: i, end: close + 1 };
  }
  let j = i;
  let depth = 0;
  while (j < end && !/\s/.test(source[j])) {
    if (source[j] === "\\") j++;
    else if (source[j] === "(") depth++;
    else if (source[j] === ")") {
      if (depth === 0) break;
      depth--;
    }
    j++;
  }
  return j > i ? { start: i, end: j } : null;
}

// closingBracket returns the index of the `]` matching the `[` at open,
// skipping code spans, which bind more tightly than brackets.
function closingBracket(source, open, end) {
  if (source[open] !== "[") return -1;
  let depth = 0;
  for (let i = open; i < end; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "`") {
      const run = source.slice(i).match(/^`+/)[0];
      const close = source.slice(i + run.length, end).search(new RegExp(`(?<!\`)${run}(?!\`)`));
      i += run.length - 1 + (close < 0 ? 0 : close + run.length);
    } else if (source[i] === "[") depth++;
    else if (source[i] === "]" && --depth === 0) return i;
  }
  return -1;
}
