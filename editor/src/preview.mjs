import articleCSS from "../../renderer/public/assets/site.css?raw";
import { transformSrcset } from "../../renderer/src/markdown/srcset.mjs";

let diagramID = 0;
export async function drawDiagrams(root) {
  const blocks = root.querySelectorAll("pre.mermaid");
  if (!blocks.length) return;
  const { render } = await import("pele");
  for (const block of blocks) {
    try {
      const { svg } = render(block.textContent, { idPrefix: `editor-diagram-${++diagramID}` });
      if (block.parentNode) block.innerHTML = svg;
    } catch {
      // Keep the authored source readable when a diagram does not parse.
    }
  }
}

// A cache of reads from the content source at one commit, by key; it is
// emptied when the commit changes. A local checkout has no commit: its files
// can change, so they are read again each time. A failed read is tried again
// next time.
export function commitCache() {
  const values = new Map();
  let cachedHead;
  return (key, head, read) => {
    if (head !== cachedHead) {
      values.clear();
      cachedHead = head;
    }
    if (!head) return read();
    if (!values.has(key)) {
      values.set(key, read());
      values.get(key).catch(() => values.delete(key));
    }
    return values.get(key);
  };
}

// The content source's images as data URLs, by request URL.
const images = commitCache();
function contentImage(url, head) {
  return images(url, head, async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const mime = response.headers.get("Content-Type")?.split(";")[0] ?? "application/octet-stream";
    return `data:${mime};base64,${new Uint8Array(await response.arrayBuffer()).toBase64()}`;
  });
}

// Render a page body to HTML with the build's Markdown processor. Images
// from the content source load from the editor's API, and draft images from
// the URLs the editor made for them. With embedImages, both become data URLs
// instead, for a frame with an opaque origin, which can load neither.
export async function renderBody(body, { index, source, head, draftAssets, embedImages = false }) {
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
    const added = draftAssets.get(path);
    if (!embedImages) return [url, added?.url ?? url];
    try {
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
  await drawDiagrams(fragment.content);
  return { html: fragment.innerHTML, diagnostics };
}

// A document for a frame showing authored HTML. Its policy runs no scripts
// and loads images by scheme (http, https, blob and data), the editor's own
// origin included. The frame's sandbox adds the rest of the isolation: the
// review's frame has an opaque origin, and the preview window's keeps the
// editor's origin so that it can update in place; neither may allow scripts.
// Image requests from the preview window's frame to the editor carry its
// cookies, but every GET of the editor's API only reads, and the frame cannot
// see what it returns.
export function frameDocument(html, css = "") {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: blob: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${articleCSS}main { padding: 1rem 1.25rem; }${css}</style><main class="prose">${html}</main>`;
}
