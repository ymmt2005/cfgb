import path from "node:path";
import { publishedAsset } from "../lib/content-urls.mjs";
import { loadSite } from "../lib/load-site.mjs";
import { remarkCfgbOutput } from "../markdown/remark-output.mjs";
import { remarkCfgbSyntax } from "../markdown/syntax.mjs";

export function remarkCfgb({ prepareImage } = {}) {
  const { markdownIndex, sourcePath } = loadSite();
  const mark = remarkCfgbSyntax();
  const output = remarkCfgbOutput({
    index: markdownIndex,
    sourcePath: (file) => file.path ? sourcePath(path.resolve(file.path)) : "",
    mapAsset: publishedAsset,
    // A build keeps Markdown image imports local for Astro.
    prepareImage: (url, file) => prepareImage?.(url, file.path ? path.resolve(file.path) : ""),
  });
  return (tree, file) => {
    mark(tree);
    output(tree, file);
  };
}
