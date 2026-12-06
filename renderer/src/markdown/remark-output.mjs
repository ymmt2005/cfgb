import { transformAttributes } from "./html-attributes.mjs";
import { cardKey, contentUrls } from "./site-index.mjs";
import { transformSrcset } from "./srcset.mjs";
import { alertMarker, walk } from "./syntax.mjs";

export function remarkCfgbOutput({ index: indexData, sourcePath, mapAsset, prepareImage, onDiagnostic }) {
  const urls = contentUrls(indexData, mapAsset, onDiagnostic);
  return (tree, file) => {
    const source = sourcePath(file);
    const rewrite = (url, resolve) => {
      try {
        return resolve(url, source);
      } catch (error) {
        if (!onDiagnostic) throw error;
        onDiagnostic({ source, url, message: error.message });
        return url;
      }
    };
    const definitions = new Map();
    walk(tree, (node) => {
      if (node.type === "definition" && node.identifier) {
        const identifier = referenceIdentifier(node.identifier);
        if (!definitions.has(identifier))
          definitions.set(identifier, { url: node.url, title: node.title });
      }
    });
    // 1. Expand references before any URL or block consumer sees them.
    walk(tree, (node, parent, index) => {
      if (
        (node.type === "imageReference" || node.type === "linkReference") &&
        parent
      ) {
        const definition = definitions.get(
          referenceIdentifier(node.identifier),
        );
        if (definition) {
          const image = node.type === "imageReference";
          node = parent.children[index] = {
            type: image ? "image" : "link",
            url: definition.url,
            ...(node.position ? { position: node.position } : {}),
            title: definition.title,
            ...(image ? { alt: node.alt } : { children: node.children }),
            ...(node.data ? { data: node.data } : {}),
          };
        }
      }
    });
    // 2. Normalize URLs once, with separate image-import and public-link paths.
    walk(tree, (node) => {
      if (node.type === "image" && node.url) {
        // Enforce the same file-reference contract even without image staging.
        const publicUrl = rewrite(node.url, urls.media);
        const prepared = prepareImage?.(node.url, file);
        if (prepared) node.url = prepared.url;
        else if (!prepareImage || !node.url.startsWith("./assets/")) node.url = publicUrl;
      } else if (node.type === "link" && node.url) {
        node.url = rewrite(node.url, urls.link);
      } else if (node.type === "html" && typeof node.value === "string") {
        node.value = transformAttributes(node.value, (attr) => {
          if (attr.name === "src") return rewrite(attr.value, urls.media);
          if (attr.name === "srcset" || attr.name === "imagesrcset")
            return transformSrcset(attr.value, (url) =>
              rewrite(url, urls.media),
            );
          if (attr.name === "href") return rewrite(attr.value, urls.link);
        });
      }
    });
    // 3. Block transforms see resolved children (including reference links).
    walk(tree, (node, parent, index) => {
      if (node.data?.cfgbMermaid && parent) {
        parent.children[index] = html(mermaidBlock(node.value || ""));
        return;
      }
      if (node.data?.cfgbAlert && parent) {
        markAlert(node);
        return;
      }
      if (node.type === "paragraph" && parent) {
        const card = cardBlock(node, indexData.linkcards);
        if (card) parent.children[index] = html(card);
        return;
      }
    });
  };
}

function referenceIdentifier(value) {
  return String(value || "")
    .replace(/[\t\n\r ]+/g, " ")
    .trim()
    .toLowerCase()
    .toUpperCase();
}

function html(value) {
  return { type: "html", value };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function mermaidBlock(source) {
  const text = escapeHtml(source.replace(/\n$/, ""));
  return `<div class="diagram-block"><pre class="mermaid">${text}</pre></div>`;
}

function markAlert(node) {
  const match = alertMarker(node);
  if (!match) return;
  const first = node.children[0];
  const lead = first.children[0];
  lead.value = lead.value.slice(match[0].length);
  if (!lead.value) first.children.shift();
  if (first.children.length === 0) node.children.shift();
  const kind = match[1].toLowerCase();
  const label = match[1][0] + match[1].slice(1).toLowerCase();
  node.children.unshift({
    type: "paragraph",
    children: [{ type: "text", value: label }],
    data: { hProperties: { className: ["alert-label"] } },
  });
  node.data = {
    ...(node.data || {}),
    hName: "div",
    hProperties: { className: ["alert", `alert-${kind}`] },
  };
}

function textOf(node) {
  if (node.type === "text" || node.type === "inlineCode")
    return node.value || "";
  if (!node.children) return "";
  return node.children.map(textOf).join("");
}

function cardBlock(node, cards) {
  const meaningful = (node.children || []).filter(
    (child) => !(child.type === "text" && !child.value.trim()),
  );
  if (meaningful.length !== 1 || meaningful[0].type !== "link") return "";
  const link = meaningful[0];
  const label = textOf(link).trim();
  if (!/^https?:\/\//.test(link.url)) return "";
  if (label !== link.url && label !== link.url.replace(/\/$/, "")) return "";
  const key = cardKey(link.url);
  const card = Object.hasOwn(cards, key) ? cards[key] : undefined;
  if (!card) return "";
  return `<a class="card" href="${escapeHtml(link.url)}"><span class="card-site">${escapeHtml(card.siteName || "")}</span><span class="card-title">${escapeHtml(card.title || link.url)}</span><span class="card-desc">${escapeHtml(card.description || "")}</span></a>`;
}
