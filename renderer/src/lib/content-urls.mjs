import path from "node:path";
import { assetPath, encodePath } from "../markdown/paths.mjs";
import { contentUrls as indexedUrls, createSiteIndex } from "../markdown/site-index.mjs";

export function localAsset(url, source) {
  const asset = assetPath(url, source);
  if (asset === null) return null;
  return {
    filename: path.resolve(path.dirname(source), "assets", asset),
    encodedPath: encodePath(asset),
  };
}

// Adapter for callers that use staged source paths.
export function contentUrls(corpus) {
  return indexedUrls(createSiteIndex(corpus, (file) => path.resolve(file)), publishedAsset);
}

export function publishedAsset({ route, source }) {
  if (!route) throw new Error(`Missing source metadata for ${source}`);
  return route;
}
