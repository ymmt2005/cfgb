import { unified } from "@astrojs/markdown-remark";
import { namespaceFragment } from "./fragment-ids.mjs";
import { rehypePresentation } from "./rehype-presentation.mjs";
import { remarkCfgbOutput } from "./remark-output.mjs";
import { remarkCfgbSyntax, remarkGfm } from "./syntax.mjs";

// Astro and the browser run the same processor. Astro integrations may append
// build-specific rehype plugins, such as Expressive Code.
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
  const renderer = await processor.createRenderer({ syntaxHighlight: false });
  const result = await renderer.render(body);
  return { ...result, code: finishMarkdown(result.code, index.entries[source]?.kind) };
}
