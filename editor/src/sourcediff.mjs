import { markdown } from "@codemirror/lang-markdown";
import { yaml, yamlFrontmatter } from "@codemirror/lang-yaml";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

// A read-only, highlighted view of the new text with the old text's lines
// shown where they changed.
export function sourceDiff(parent, path, before, after) {
  const language = path.endsWith(".md") ? [yamlFrontmatter({ content: markdown() })]
    : /\.ya?ml$/.test(path) ? [yaml()] : [];
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: after,
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        ...language,
        syntaxHighlighting(defaultHighlightStyle),
        EditorView.theme({
          "&.cm-merge-b .cm-changedLine": { background: "#e6f5eb" },
          "&.cm-merge-b .cm-changedText": { background: "#c6ead2" },
          ".cm-deletedChunk": { background: "#fcece8" },
        }),
        unifiedMergeView({ original: before, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 6 } }),
      ],
    }),
  });
}
