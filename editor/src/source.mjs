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
  if (!parts.opening) return parts.body;
  const eol = parts.opening.endsWith("\r\n") ? "\r\n" : "\n";
  const finishLine = (text) => text.endsWith("\n") ? text : text + (text.endsWith("\r") ? "\n" : eol);
  const yaml = parts.yaml ? finishLine(parts.yaml) : "";
  const closing = parts.body ? finishLine(parts.closing) : parts.closing;
  return parts.opening + yaml + closing + parts.body;
}
