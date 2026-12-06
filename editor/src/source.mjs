// Match Go's whole-line delimiter handling and preserve the raw envelope.
export function splitArticle(source, article) {
  source = source.replace(/^\uFEFF/, "");
  if (!article) return { body: source };
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const delimiter = (line) => line.replace(/\r?\n$|\r$/, "") === "---";
  if (!lines.length || !delimiter(lines[0])) return { body: source };
  const end = lines.findIndex((line, index) => index > 0 && delimiter(line));
  if (end < 0) return { body: source, incomplete: true };
  return {
    opening: lines[0],
    yaml: lines.slice(1, end).join(""),
    closing: lines[end],
    body: lines.slice(end + 1).join(""),
  };
}

export function joinArticle(parts) {
  return parts.opening ? parts.opening + parts.yaml + parts.closing + parts.body : parts.body;
}
