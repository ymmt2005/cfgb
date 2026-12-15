import {
  Editor, defaultValueCtx, editorViewCtx, preserveSourceCtx, remarkPluginsCtx,
  remarkStringifyOptionsCtx, rootCtx,
} from "@milkdown/kit/core";
import { codeBlockSchema, commonmark, blockquoteSchema, paragraphSchema } from "@milkdown/kit/preset/commonmark";
import { gfm, remarkGFMPlugin } from "@milkdown/kit/preset/gfm";
import { block } from "@milkdown/kit/plugin/block";
import { history } from "@milkdown/kit/plugin/history";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { $prose, $view, getMarkdown } from "@milkdown/kit/utils";
import { codeLanguages } from "../../renderer/src/markdown/code-languages.mjs";
import { remarkCfgbSyntax, remarkGfm } from "../../renderer/src/markdown/syntax.mjs";
import { alertHandlers } from "../../renderer/src/markdown/serialize.mjs";
import { cardForLink } from "../../renderer/src/markdown/site-index.mjs";
import { bubble } from "./bubble.mjs";
import { formatState } from "./commands.mjs";
import { findHighlight, proseFinder } from "./find.mjs";
import { figureImage, imagePanel, imageView } from "./images.mjs";
import { drawDiagrams } from "./preview.mjs";
import { blockHandle, slashMenu } from "./slash.mjs";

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
    paragraph.classList.toggle("figure", figureImage(value));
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

// The languages a code block can take, suggested to the language field of
// every code block.
let languageList;
function languages() {
  if (languageList?.isConnected) return languageList.id;
  languageList = document.createElement("datalist");
  languageList.id = "code-languages";
  languageList.append(...codeLanguages().map(({ id, name }) => {
    const option = document.createElement("option");
    option.value = id;
    option.label = name;
    return option;
  }));
  document.body.append(languageList);
  return languageList.id;
}

// A code block with a field for its language above it, and the title from
// its fence's metadata. A Mermaid block shows its diagram below it.
const codeView = $view(codeWithMeta.node, () => (node, view, getPos) => {
  const dom = document.createElement("div");
  dom.className = "code-node";
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  pre.append(code);
  const header = document.createElement("div");
  header.contentEditable = "false";
  header.className = "code-header";
  const language = document.createElement("input");
  language.className = "code-language";
  language.setAttribute("list", languages());
  language.setAttribute("aria-label", "Code language");
  language.placeholder = "Language";
  language.spellcheck = false;
  language.autocomplete = "off";
  language.value = node.attrs.language ?? "";
  header.append(language);
  const setLanguage = () => {
    const value = language.value.trim();
    const pos = getPos();
    if (pos === undefined || value === node.attrs.language) return;
    view.dispatch(view.state.tr.setNodeAttribute(pos, "language", value));
  };
  language.addEventListener("change", setLanguage);
  language.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" || event.key === "Escape") {
      event.preventDefault();
      if (event.key === "Enter") setLanguage();
      else language.value = node.attrs.language ?? "";
      view.focus();
    }
  });
  if (node.attrs.meta) {
    const title = document.createElement("span");
    title.className = "code-meta";
    title.textContent = node.attrs.meta.match(/(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/)?.slice(1).find(Boolean) ?? node.attrs.meta;
    header.append(title);
  }
  dom.append(header, pre);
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
      node = next;
      update(next);
      return true;
    },
    stopEvent(event) { return header.contains(event.target); },
    ignoreMutation(record) {
      return header.contains(record.target) || Boolean(diagram?.contains(record.target));
    },
  };
});

// Tells the toolbar the formatting at the selection after every change.
const formatReport = (onFormat) => $prose((ctx) => new Plugin({
  key: new PluginKey("cfgbFormat"),
  view: (view) => {
    const report = () => onFormat(formatState(ctx, view.state));
    report();
    return { update: report };
  },
}));

// The rich-text editor. Options: assetURL maps an image's src to the URL it
// loads from; cards are the link cards; pages() suggests link addresses;
// onFormat hears the formatting at the selection; and image holds the
// editor's image actions: addImage, resize, replace and report.
export async function openMilkdown(root, markdown, assetURL = (url) => url, cards = {}, options = {}) {
  const { pages = () => [], onFormat = () => {}, image = {} } = options;
  const holder = {};
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(block.key, blockHandle(ctx));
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
    .use(block)
    .use(bubble(holder, pages))
    .use(slashMenu({ addImage: () => image.addImage?.() }))
    .use(findHighlight)
    .use(imagePanel({
      resize: (src, width) => image.resize(src, width),
      replace: (src) => image.replace(src),
      report: (error) => image.report(error),
    }))
    .use(formatReport(onFormat))
    .create();
  const view = () => editor.action((ctx) => ctx.get(editorViewCtx));
  return {
    markdown: () => editor.action(getMarkdown()),
    editor,
    editLink: () => holder.editLink?.(),
    finder: () => proseFinder(view()),
    selectedText: () => {
      const { state } = view();
      return state.doc.textBetween(state.selection.from, state.selection.to, "\n");
    },
    // The page's text, with its blocks and inline images apart.
    text: () => {
      const { doc } = view().state;
      return doc.textBetween(0, doc.content.size, "\n", " ");
    },
    // Add an image where the cursor is, or where it was dropped: in place of
    // an empty paragraph, or in a paragraph of its own after the cursor's.
    insertImage(src, at) {
      const current = view();
      const { state } = current;
      const { schema } = state;
      const $pos = state.doc.resolve(at ?? state.selection.from);
      const image = schema.nodes.image.create({ src });
      const paragraph = schema.nodes.paragraph.create(null, image);
      const tr = state.tr;
      const container = $pos.depth > 0 && $pos.node($pos.depth - 1);
      const index = $pos.depth > 0 && $pos.indexAfter($pos.depth - 1);
      if ($pos.parent.type.name === "paragraph" && !$pos.parent.content.size) tr.replaceWith($pos.before(), $pos.after(), paragraph);
      else if (container && container.canReplaceWith(index, index, schema.nodes.paragraph)) tr.insert($pos.after(), paragraph);
      else tr.replaceSelectionWith(image);
      current.dispatch(tr.scrollIntoView());
      current.focus();
    },
    posAt: (x, y) => view().posAtCoords({ left: x, top: y })?.pos,
    close: () => editor.destroy(),
  };
}
