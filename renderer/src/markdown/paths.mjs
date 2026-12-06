import path from "path-browserify";

export const encodePath = (name) => name.split("/").map(encodeURIComponent).join("/");

export function splitUrl(url) {
  const index = url.search(/[?#]/);
  return index < 0
    ? { pathname: url, suffix: "" }
    : { pathname: url.slice(0, index), suffix: url.slice(index) };
}

// Resolve an asset relative to its assets directory, independently of the
// caller's filesystem or URL space.
export function assetPath(url, source) {
  if (!source || !url.startsWith("./assets/")) return null;
  const { pathname, suffix } = splitUrl(url);
  if (suffix)
    throw new Error(`Local asset references must not contain a query or fragment: ${url}`);
  const parts = pathname.slice("./assets/".length).split("/").map(decodeURIComponent);
  if (parts.some((part) => /[/\\\0]/.test(part)))
    throw new Error(`Invalid local asset path: ${url}`);
  const relative = path.join(...parts).replace(/\/$/, "");
  if (relative === "." || relative === ".." || relative.startsWith("../"))
    throw new Error(`Local asset escapes its assets directory: ${url}`);
  return relative;
}

export function resolveSource(source, name) {
  return path.join(path.dirname(source), name);
}
