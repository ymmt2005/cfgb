import { unified } from "@astrojs/markdown-remark";
import rehypeExpressiveCode, { createRenderer } from "rehype-expressive-code";
import { codeBlockOptions } from "./code-blocks.mjs";
import { namespaceFragment } from "./fragment-ids.mjs";
import { rehypePresentation } from "./rehype-presentation.mjs";
import { remarkCfgbOutput } from "./remark-output.mjs";
import { remarkCfgbSyntax, remarkGfm } from "./syntax.mjs";

// Astro and the browser run the same processor. In the build, Astro's
// Expressive Code integration appends its rehype plugin, with the options of
// code-blocks.mjs; renderMarkdown appends the same plugin and options.
export function markdownProcessor(remarkOutput) {
  return unified({
    gfm: false,
    remarkPlugins: [remarkGfm, remarkOutput],
    rehypePlugins: [rehypePresentation],
  });
}

export function finishMarkdown(html, kind) {
  return kind === "aside" ? namespaceFragment(html, "aside-") : html;
}

// One Expressive Code renderer serves every renderMarkdown call: creating it
// loads the highlighter. renderMarkdown's pages run no scripts, so the
// renderer leaves out the copy button's script.
let codeBlockRenderer;
function sharedCodeBlockRenderer(options) {
  if (!codeBlockRenderer) {
    codeBlockRenderer = createRenderer(options).then((renderer) => ({ ...renderer, jsModules: [] }));
    codeBlockRenderer.catch(() => { codeBlockRenderer = undefined; });
  }
  return codeBlockRenderer;
}

export async function renderMarkdown(body, { index, source, mapAsset, onDiagnostic }) {
  const processor = markdownProcessor(() => {
    const mark = remarkCfgbSyntax();
    const output = remarkCfgbOutput({
      index,
      sourcePath: () => source,
      mapAsset,
      onDiagnostic,
    });
    return (tree, file) => {
      mark(tree);
      output(tree, file);
    };
  });
  const codeBlocks = { ...codeBlockOptions(), customCreateRenderer: sharedCodeBlockRenderer };
  processor.options.rehypePlugins.push(() => rehypeExpressiveCode(codeBlocks));
  const renderer = await processor.createRenderer({ syntaxHighlight: false });
  const result = await renderer.render(body);
  return { ...result, code: finishMarkdown(result.code, index.entries[source]?.kind) };
}
