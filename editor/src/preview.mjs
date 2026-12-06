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

export async function renderPreview(frame, body, { index, source, head, draftAssets }) {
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
  // Resolve private images from the authenticated editor before inserting the
  // HTML into an iframe with an opaque origin.
  const replacements = new Map(await Promise.all([...localImages].map(async ([url, path]) => {
    try {
      const added = draftAssets.get(path);
      let source;
      if (added) source = `data:${added.mime};base64,${added.content}`;
      else {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const mime = response.headers.get("Content-Type")?.split(";")[0] ?? "application/octet-stream";
        source = `data:${mime};base64,${new Uint8Array(await response.arrayBuffer()).toBase64()}`;
      }
      return [url, source];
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
  // The sandbox isolates authored HTML, including scripts and navigations,
  // from the editor and its authenticated API.
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: blob: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>${articleCSS}</style><main class="prose">${fragment.innerHTML}</main>`;
  return diagnostics;
}
