import articleCSS from "../../renderer/public/assets/site.css?raw";
import { transformSrcset } from "../../renderer/src/markdown/srcset.mjs";

// A short hash of a diagram's source.
const hash = (text) => {
  let value = 0x811c9dc5;
  for (const unit of new TextEncoder().encode(text)) value = Math.imul(value ^ unit, 0x01000193);
  return (value >>> 0).toString(36);
};

// Draw the diagrams in root. Without a prefix each gets an ID unused in this
// document. With one, a diagram's ID comes from its source, so the same
// diagram gets the same ID in every rendering with that prefix.
let diagramID = 0;
export async function drawDiagrams(root, prefix) {
  const blocks = root.querySelectorAll("pre.mermaid");
  if (!blocks.length) return;
  const { render } = await import("pele");
  const seen = new Map();
  for (const block of blocks) {
    const key = prefix && hash(block.textContent);
    if (prefix) seen.set(key, (seen.get(key) ?? 0) + 1);
    const id = prefix ? `${prefix}-${key}-${seen.get(key)}` : `editor-diagram-${++diagramID}`;
    try {
      const { svg } = render(block.textContent, { idPrefix: id });
      if (block.parentNode) block.innerHTML = svg;
    } catch {
      // Keep the authored source readable when a diagram does not parse.
    }
  }
}

// The content source's images at a commit as data URLs, by request URL. A
// local checkout has no commit: its files can change, so they are read again
// each time. A failed request is tried again next time.
const images = new Map();
let imagesHead;
function contentImage(url, head) {
  if (head !== imagesHead) {
    images.clear();
    imagesHead = head;
  }
  if (!head) images.delete(url);
  if (!images.has(url)) {
    images.set(url, (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const mime = response.headers.get("Content-Type")?.split(";")[0] ?? "application/octet-stream";
      return `data:${mime};base64,${new Uint8Array(await response.arrayBuffer()).toBase64()}`;
    })());
    images.get(url).catch(() => images.delete(url));
  }
  return images.get(url);
}

// Render a page body to HTML with the build's Markdown processor. Images
// from the content source and the draft become data URLs, since the HTML is
// shown in a sandboxed frame without the editor's origin. Diagram IDs start
// with diagramPrefix.
export async function renderBody(body, { index, source, head, draftAssets, diagramPrefix = "preview-diagram" }) {
  const { renderMarkdown } = await import("../../renderer/src/markdown/index.mjs");
  const diagnostics = [];
  const localImages = new Map();
  const result = await renderMarkdown(body, {
    index,
    source,
    mapAsset({ path }) {
      const url = "/api/asset?" + new URLSearchParams({ path, ...(head ? { head } : {}) });
      localImages.set(url, path);
      return url;
    },
    onDiagnostic: ({ message }) => diagnostics.push(message),
  });
  const fragment = document.createElement("template");
  fragment.innerHTML = result.code;
  const replacements = new Map(await Promise.all([...localImages].map(async ([url, path]) => {
    try {
      const added = draftAssets.get(path);
      return [url, added ? `data:${added.mime};base64,${added.content}` : await contentImage(url, head)];
    } catch {
      diagnostics.push(`Could not load ${path} from the content source.`);
      return [url, url];
    }
  })));
  const replace = (url) => replacements.get(url) ?? url;
  for (const element of fragment.content.querySelectorAll("[src], [srcset], [imagesrcset], [href]")) {
    for (const name of ["src", "srcset", "imagesrcset", "href"]) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      const next = name.endsWith("srcset") ? transformSrcset(value, replace) : replace(value);
      if (next !== value) element.setAttribute(name, next);
    }
  }
  await drawDiagrams(fragment.content, diagramPrefix);
  return { html: fragment.innerHTML, diagnostics };
}

// A document for a sandboxed frame, which isolates authored HTML, including
// scripts and navigations, from the editor and its authenticated API.
export function frameDocument(html, css = "") {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: blob: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${articleCSS}main { padding: 1rem 1.25rem; }${css}</style><main class="prose">${html}</main>`;
}

export async function renderPreview(frame, body, options) {
  const { html, diagnostics } = await renderBody(body, options);
  frame.srcdoc = frameDocument(html);
  return diagnostics;
}
