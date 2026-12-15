import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import { unified } from "unified";

export { remarkGfm };

export function walk(node, visit, parent = null, index = 0) {
  visit(node, parent, index);
  const current = parent ? parent.children[index] : node;
  if (!current.children) return;
  for (let i = 0; i < current.children.length; i++)
    walk(current.children[i], visit, current, i);
}

// The kinds of GitHub alert the renderer draws.
export const ALERTS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];
const ALERT_MARKER = new RegExp(`^\\[!(${ALERTS.join("|")})\\][ \\t]*\\n?`);

// Keep exactly the same post-parse marker detection as the original renderer.
export function alertMarker(node) {
  if (node.type !== "blockquote") return null;
  const first = node.children?.[0];
  if (first?.type !== "paragraph" || first.children?.[0]?.type !== "text") return null;
  return first.children[0].value.match(ALERT_MARKER);
}

export function remarkCfgbSyntax() {
  return (tree) => walk(tree, (node) => {
    const alert = alertMarker(node);
    if (alert) node.data = { ...node.data, cfgbAlert: alert[1] };
    if (node.type === "code" && node.lang === "mermaid")
      node.data = { ...node.data, cfgbMermaid: true };
  });
}

// GFM and the parser's native code lang/meta fields are shared with Milkdown.
// The alert marker stays in its text node, including its original position.
export function markdownSyntax() {
  return unified().use(remarkParse).use(remarkGfm).use(remarkCfgbSyntax).use(remarkStringify);
}
