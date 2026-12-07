import { openMilkdown } from "../src/milkdown.mjs";
import { editorViewCtx } from "@milkdown/kit/core";
import { joinArticle, splitArticle } from "../src/source.mjs";
import { readText } from "../src/content.mjs";

window.roundTrip = async (text, edit) => {
  const parts = splitArticle(readText(new TextEncoder().encode(text)), true);
  const editor = await openMilkdown(document.getElementById("editor"), parts.body, () => "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
  try {
    if (edit) editor.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      let found = false;
      view.state.doc.descendants((node, pos) => {
        if (found || !node.isText || !node.text.includes(edit.from)) return;
        const start = pos + node.text.indexOf(edit.from);
        view.dispatch(view.state.tr.insertText(edit.to, start, start + edit.from.length));
        found = true;
      });
      if (!found) throw new Error(`Missing text to edit: ${edit.from}`);
    });
    return joinArticle({ ...parts, body: editor.markdown() });
  } finally {
    await editor.close();
  }
};
