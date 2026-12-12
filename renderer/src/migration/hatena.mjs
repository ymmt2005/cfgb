// Hatena migration transforms shared with `cfgb import hatena plan`.
//
// Markdown is parsed with the renderer's own syntax, and every change is an
// edit of the original source range, so untouched Markdown keeps its bytes.
// Hatena notation is not Markdown: it is located in the source text of
// paragraphs, headings and table cells, outside code, raw HTML and explicit
// links. Heading IDs come from the renderer itself.
import { parseFragment } from "parse5";
import { renderMarkdown } from "../markdown/index.mjs";
import { transformAttributes, walkElements } from "../markdown/html-attributes.mjs";
import { transformSrcset } from "../markdown/srcset.mjs";
import { markdownSyntax, walk } from "../markdown/syntax.mjs";

const HATENA_PARTS = "hatenablog-parts.com";

// convertEntry turns one source entry into proposed Markdown. HTML entries
// stay raw HTML; only their embed scripts change. findings describe what was
// converted and what still needs a human decision.
export function convertEntry({ type, body, formatted }) {
  const embeds = formattedEmbeds(formatted ?? "");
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

function convertMarkdown(source, embeds, findings) {
  const tree = markdownSyntax().parse(source);
  const edits = [];
  const footnotes = [];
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
    walk(node, (child) => {
      if (child === node || !child.position) return;
      if (["inlineCode", "html", "image", "imageReference", "linkReference"].includes(child.type) ||
          (child.type === "link" && /^[[<!]/.test(source.slice(child.position.start.offset, child.position.end.offset))))
        protectedRanges.push([child.position.start.offset, child.position.end.offset]);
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
      const replacement = convertNotation(match, embeds, footnotes, findings);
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
    markdown = markdown.replace(/\n*$/, "\n\n") + footnotes.map((text, i) => `[^${i + 1}]: ${text}`).join("\n") + "\n";
  }
  for (const name of unknownNotation(markdown)) findings.push(finding("review", "hatena-notation", `unconverted Hatena notation ${name}`));
  return markdown;
}

// blockEnd extends a removed paragraph over the blank line that follows it.
function blockEnd(source, end) {
  const rest = source.slice(end).match(/^[ \t]*\r?\n(?:[ \t]*\r?\n)?/);
  return end + (rest ? rest[0].length : 0);
}

const NOTATION = new RegExp(
  [
    String.raw`\[:contents\]`,
    String.raw`\[(https?:\/\/[^\s\]]+?):(embed|title)(?::cite)?(?:=([^\]]*))?\]`,
    String.raw`\[(https?:\/\/[^\s\]]+)\]`,
    String.raw`\[f:id:([^:\]\s]+):(\d{14})[a-z]?(?::(?:plain|image|movie)[^\]]*)?\]`,
  ].join("|"),
  "gs",
);

function notationMatches(text) {
  return [...text.matchAll(NOTATION)].map((m) => ({ index: m.index, text: m[0], groups: m }));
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
      const raw = text.slice(open, close + 2);
      matches.push({ index: open, text: raw, groups: [raw, undefined, undefined, undefined, undefined, undefined, undefined, text.slice(open + 2, close)] });
    }
    open = text.indexOf("((", close + 2);
  }
  return matches;
}

function convertNotation({ text, groups }, embeds, footnotes, findings) {
  if (text === "[:contents]") {
    findings.push(finding("info", "contents", "removed [:contents]; the layout renders a table of contents"));
    return "";
  }
  const [, url, kind, label, bare, fotolifeUser, fotolifeId, footnote] = groups;
  if (url && kind === "title") {
    const title = label ?? embeds.titles.get(url) ?? url;
    findings.push(finding("info", "title-link", `converted [${url}:title] to a link`));
    return `[${escapeLabel(title)}](${destination(url)})`;
  }
  if (url && kind === "embed") return convertEmbed(url, embeds, findings);
  if (bare) return `<${bare}>`;
  if (fotolifeId) {
    const src = embeds.fotolife.get(fotolifeId);
    if (!src) {
      findings.push(finding("review", "fotolife", `no rendered image for [f:id:${fotolifeUser}:${fotolifeId}]`));
      return undefined;
    }
    findings.push(finding("info", "fotolife", `converted Fotolife image ${fotolifeId}`));
    return `![](${destination(src)})`;
  }
  if (footnote !== undefined) {
    footnotes.push(footnote.replace(/\s*\n\s*/g, " "));
    findings.push(finding("info", "footnote", "converted a ((footnote)) to a Markdown footnote"));
    return `[^${footnotes.length}]`;
  }
  return undefined;
}

function convertEmbed(url, embeds, findings) {
  const embed = embeds.byUrl.get(url);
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

function escapeLabel(text) {
  return text.replace(/[\\[\]]/g, (c) => `\\${c}`).replace(/\s+/g, " ").trim();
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
// image URLs and the HTML of each embed keyed by its source URL.
export function formattedEmbeds(formatted) {
  const titles = new Map();
  const fotolife = new Map();
  const byUrl = new Map();
  const fragment = parseFragment(formatted, { sourceCodeLocationInfo: true });
  const slice = (node) => formatted.slice(node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset);
  walkElements(fragment, (node) => {
    const attr = (name) => node.attrs?.find((a) => a.name === name)?.value;
    if (node.tagName === "a" && attr("href") && !titles.has(attr("href"))) {
      const text = textContent(node).trim();
      if (text) titles.set(attr("href"), text);
    }
    if (node.tagName === "img" && /\/fotolife\//.test(attr("src") ?? "")) {
      const id = attr("src").match(/\/(\d{14})\.[a-z]+(?:$|\?)/i)?.[1];
      if (id && !fotolife.has(id)) fotolife.set(id, absoluteSrc(attr("src")));
    }
    if (node.tagName === "iframe" && attr("src")) {
      const src = absoluteSrc(attr("src"));
      const host = hostOf(src);
      if (host === HATENA_PARTS) {
        const target = new URL(src).searchParams.get("url");
        if (target) byUrl.set(target, { kind: "card", title: attr("title") ?? "" });
        return;
      }
      const cite = citationAfter(node);
      if (cite) byUrl.set(cite, { kind: "iframe", src, html: transformAttributes(slice(node), (a) => (a.name === "src" ? src : undefined)) });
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
  return { titles, fotolife, byUrl };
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

// replaceFotolifeInHtml converts Fotolife notation inside raw HTML, such as
// the <figure> Hatena writes around captioned images, to an img element.
function replaceFotolifeInHtml(html, embeds, findings) {
  return html.replace(FOTOLIFE, (text, user, id) => {
    const src = embeds.fotolife.get(id);
    if (!src) {
      findings.push(finding("review", "fotolife", `no rendered image for [f:id:${user}:${id}]`));
      return text;
    }
    findings.push(finding("info", "fotolife", `converted Fotolife image ${id}`));
    return `<img src="${src.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}" alt="">`;
  });
}

const FOTOLIFE = /\[f:id:([^:\]\s]+):(\d{14})[a-z]?(?::(?:plain|image|movie)[^\]]*)?\]/g;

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
    if (/^https:\/\/gist\.github\.com\/.+\.js$/.test(src)) {
      value = `<a href="${src.replace(/\.js$/, "")}">${src.replace(/\.js$/, "")}</a>`;
      findings.push(finding("info", "gist", `replaced the Gist script ${src} with a link`));
    } else if (/speakerdeck\.com\/assets\/embed\.js$/.test(src) && dataId) {
      const player = `https://speakerdeck.com/player/${dataId}`;
      value = `<a href="${player}">${player}</a>`;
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
// replacement in angle brackets so they stay links.
export function rewriteEntry(markdown, { type, resolve }) {
  if (type === "text/html") return rewriteHtml(markdown, resolve);
  const tree = markdownSyntax().parse(markdown);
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
    const kind = node.type === "image" ? "image" : "link";
    const raw = markdown.slice(start, end);
    if (node.type === "link" && !/^[[<]/.test(raw)) {
      // A GFM literal autolink: its whole source is the URL.
      const next = resolve(node.url, kind, { absolute: true });
      if (next !== undefined) edits.push({ start, end, value: `<${next}>` });
      return;
    }
    if (node.type === "link" && raw.startsWith("<")) {
      const next = resolve(node.url, kind, { absolute: true });
      if (next !== undefined) edits.push({ start, end, value: `<${next}>` });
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
    i = closingBracket(source, open, end);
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

// closingBracket returns the index of the `]` matching the `[` at open.
function closingBracket(source, open, end) {
  if (source[open] !== "[") return -1;
  let depth = 0;
  for (let i = open; i < end; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "[") depth++;
    else if (source[i] === "]" && --depth === 0) return i;
  }
  return -1;
}
