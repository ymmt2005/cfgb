export function validPath(path) {
  return typeof path === "string" && path.split("/").every((part) =>
    part && part !== "." && part !== ".." && !part.includes("\0") && !part.includes("\\"));
}

// What the editor serves at path: the site image is served as an asset, and
// other paths as contentPath gives them.
export function servedKind(path, index) {
  return validPath(path) && path === index.image ? "asset" : contentPath(path, index);
}

// What a repository path is in the content: "topics", "asset", "article" or
// "prose", or null.
export function contentPath(path, index) {
  return contentFile(path, index)?.kind ?? null;
}

// The content file at path: its kind as contentPath gives it and, for an
// article or prose page, its language, an article's group (year/key) and a
// prose page's kind (home, about or aside).
export function contentFile(path, index) {
  if (!validPath(path)) return null;
  if (validPath(index.topicsFile) && path === index.topicsFile) return { kind: "topics" };
  const prefix = index.contentRoot && index.contentRoot !== "." ? index.contentRoot + "/" : "";
  if (!path.startsWith(prefix)) return null;
  const relative = path.slice(prefix.length);
  const [section, second, third, ...rest] = relative.split("/");
  const post = section === "posts" && /^\d{4}$/.test(second) && third && rest.length;
  const prose = section === "home" || section === "aside" ? relative.split("/").slice(1)
    : section === "pages" && second === "about" ? relative.split("/").slice(2) : [];
  const tail = post ? rest : prose;
  if (!tail.length) return null;
  if (tail[0] === "assets" && tail.length > 1) return { kind: "asset" };
  const locale = tail.length === 1 && tail[0].endsWith(".md") ? tail[0].slice(0, -3) : undefined;
  if (locale === undefined || !Object.hasOwn(index.locales, locale)) return null;
  return post ? { kind: "article", locale, group: `${second}/${third}` }
    : { kind: "prose", locale, prose: section === "pages" ? "about" : section };
}

const mime = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"],
  ["webp", "image/webp"], ["avif", "image/avif"], ["svg", "image/svg+xml"],
]);

export function assetResponse(path, bytes) {
  return new Response(bytes, {
    headers: {
      "Content-Type": mime.get(path.split(".").at(-1).toLowerCase()) ?? "application/octet-stream",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

export function readText(bytes) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function writeText(text) {
  // Keep a leading authored U+FEFF distinct from the file's optional BOM.
  return text.startsWith("\uFEFF") ? "\uFEFF" + text : text;
}
