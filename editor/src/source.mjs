// Split decoded text using Go's whole-line delimiters and preserve the envelope.
export function splitArticle(source, article) {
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

// What the review says about a change of line endings, which a diff of lines
// cannot show, or "" when they stay the same. A text without line breaks has
// none to change. Texts that mix both kinds can change only which lines end
// in which, and that is noted when the text is otherwise the same.
export function lineEndingsNote(before, after) {
  const endings = (text) => {
    const crlf = text.includes("\r\n");
    const lf = /(?<!\r)\n/.test(text);
    return crlf && lf ? "mixed" : crlf ? "CRLF" : lf ? "LF" : "";
  };
  const was = endings(before);
  const is = endings(after);
  if (was && is && was !== is) return `Line endings change from ${was} to ${is}.`;
  const lines = (text) => text.replaceAll("\r\n", "\n");
  return was === "mixed" && before !== after && lines(before) === lines(after)
    ? "Only line endings change: some lines switch between CRLF and LF." : "";
}
