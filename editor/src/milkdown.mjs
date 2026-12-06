import {
  Editor, defaultValueCtx, preserveSourceCtx, remarkPluginsCtx,
  remarkStringifyOptionsCtx, rootCtx,
} from "@milkdown/kit/core";
import { codeBlockSchema, commonmark, blockquoteSchema, imageSchema, paragraphSchema } from "@milkdown/kit/preset/commonmark";
import { gfm, remarkGFMPlugin } from "@milkdown/kit/preset/gfm";
import { history } from "@milkdown/kit/plugin/history";
import { $view, getMarkdown } from "@milkdown/kit/utils";
import { remarkCfgbSyntax, remarkGfm } from "../../renderer/src/markdown/syntax.mjs";
import { alertHandlers } from "../../renderer/src/markdown/serialize.mjs";
import { cardForLink } from "../../renderer/src/markdown/site-index.mjs";
import { drawDiagrams } from "./preview.mjs";

const codeWithMeta = codeBlockSchema.extendSchema((original) => (ctx) => {
  const schema = original(ctx);
  return {
    ...schema,
    attrs: { ...schema.attrs, meta: { default: "", validate: "string" } },
    parseMarkdown: {
      ...schema.parseMarkdown,
      runner(state, node, type) {
        state.openNode(type, { language: node.lang ?? "", meta: node.meta ?? "" });
        if (node.value) state.addText(node.value);
        state.closeNode();
      },
    },
    toMarkdown: {
      ...schema.toMarkdown,
      runner(state, node) {
        state.addNode("code", undefined, node.textContent, {
          lang: node.attrs.language,
          meta: node.attrs.meta || undefined,
        });
      },
    },
  };
});

const alertQuote = blockquoteSchema.extendSchema((original) => (ctx) => {
  const schema = original(ctx);
  return {
    ...schema,
    attrs: { ...schema.attrs, alert: { default: "", validate: "string" } },
    parseMarkdown: {
      ...schema.parseMarkdown,
      runner(state, node, type) {
        state.openNode(type, { alert: node.data?.cfgbAlert ?? "" }).next(node.children).closeNode();
      },
    },
    toDOM(node) {
      if (!node.attrs.alert) return schema.toDOM(node);
      const label = node.attrs.alert.toLowerCase();
      return ["blockquote", { class: `alert alert-${label}` }, 0];
    },
  };
});

const imageView = (assetURL) => $view(imageSchema.node, () => (node) => {
  const dom = document.createElement("img");
  dom.src = assetURL(node.attrs.src);
  dom.alt = node.attrs.alt ?? "";
  if (node.attrs.title) dom.title = node.attrs.title;
  return { dom };
});

function paragraphCard(paragraph, cards) {
  const linkMark = (node) => node.marks.find((mark) => mark.type.name === "link");
  const meaningful = (node) => !node.isText || node.text.trim() || linkMark(node);
  const start = paragraph.children.findIndex(meaningful);
  if (start < 0) return;
  const end = paragraph.children.findLastIndex(meaningful);
  const link = linkMark(paragraph.child(start));
  if (!link) return;
  const children = paragraph.children.slice(start, end + 1);
  if (!children.every((child) => link.isInSet(child.marks))) return;
  return cardForLink(cards, link.attrs.href, children.map((child) => child.textContent).join(""));
}

const cardView = (cards) => $view(paragraphSchema.node, () => (node) => {
  const dom = document.createElement("div");
  const paragraph = document.createElement("p");
  const card = document.createElement("div");
  card.className = "card";
  card.contentEditable = "false";
  dom.append(paragraph, card);
  const update = (value) => {
    const metadata = paragraphCard(value, cards);
    card.hidden = !metadata;
    card.textContent = metadata ? [metadata.siteName, metadata.title, metadata.description].filter(Boolean).join(" · ") : "";
  };
  update(node);
  return {
    dom, contentDOM: paragraph,
    update(next) {
      if (next.type !== node.type) return false;
      update(next);
      return true;
    },
    ignoreMutation(record) { return card.contains(record.target); },
  };
});

const codeView = $view(codeWithMeta.node, () => (node) => {
  const dom = document.createElement("div");
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  pre.append(code);
  dom.append(pre);
  if (node.attrs.meta) {
    const title = document.createElement("div");
    title.contentEditable = "false";
    title.className = "code-meta";
    title.textContent = node.attrs.meta.match(/(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/)?.slice(1).find(Boolean) ?? node.attrs.meta;
    dom.prepend(title);
  }
  let diagram;
  const update = (value) => {
    if (!diagram) return;
    const source = document.createElement("pre");
    source.className = "mermaid";
    source.textContent = value.textContent;
    diagram.replaceChildren(source);
    void drawDiagrams(diagram);
  };
  if (node.attrs.language === "mermaid") {
    diagram = document.createElement("div");
    diagram.contentEditable = "false";
    diagram.className = "diagram-block";
    dom.append(diagram);
    update(node);
  }
  return {
    dom,
    contentDOM: code,
    update(next) {
      if (next.type !== node.type || next.attrs.language !== node.attrs.language || next.attrs.meta !== node.attrs.meta)
        return false;
      update(next);
      return true;
    },
    ignoreMutation(record) {
      return Boolean(diagram?.contains(record.target));
    },
  };
});

export async function openMilkdown(root, markdown, assetURL = (url) => url, cards = {}) {
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, markdown);
      ctx.set(preserveSourceCtx, true);
      ctx.update(remarkPluginsCtx, (plugins) => [
        { plugin: remarkGfm },
        { plugin: remarkCfgbSyntax },
        ...plugins,
      ]);
      ctx.update(remarkStringifyOptionsCtx, (options) => ({
        ...options,
        handlers: alertHandlers(options.handlers),
      }));
    })
    .use(commonmark.filter((plugin) => ![
      ...codeBlockSchema, ...blockquoteSchema,
    ].includes(plugin)))
    .use(gfm.filter((plugin) => !remarkGFMPlugin.includes(plugin)))
    .use(codeWithMeta)
    .use(alertQuote)
    .use(codeView)
    .use(imageView(assetURL))
    .use(cardView(cards))
    .use(history)
    .create();
  return {
    markdown: () => editor.action(getMarkdown()),
    editor,
    close: () => editor.destroy(),
  };
}
