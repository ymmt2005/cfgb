export function validPath(path) {
  return typeof path === "string" && path.split("/").every((part) =>
    part && part !== "." && part !== ".." && !part.includes("\0") && !part.includes("\\"));
}

export function contentPath(path, index) {
  if (!validPath(path)) return null;
  if (validPath(index.topicsFile) && path === index.topicsFile) return "topics";
  const prefix = index.contentRoot && index.contentRoot !== "." ? index.contentRoot + "/" : "";
  if (!path.startsWith(prefix)) return null;
  const relative = path.slice(prefix.length);
  const [section, second, third, ...rest] = relative.split("/");
  const post = section === "posts" && /^\d{4}$/.test(second) && third && rest.length;
  const prose = section === "home" || section === "aside" ? relative.split("/").slice(1)
    : section === "pages" && second === "about" ? relative.split("/").slice(2) : [];
  const tail = post ? rest : prose;
  if (!tail.length) return null;
  if (tail[0] === "assets" && tail.length > 1) return "asset";
  if (tail.length === 1 && tail[0].endsWith(".md") && Object.hasOwn(index.locales, tail[0].slice(0, -3)))
    return post ? "article" : "prose";
  return null;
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
