// The channel between an editor tab and the preview window it opens. Each
// editor tab keeps its own name for the life of the tab, so a reloaded editor
// finds its window again. The messages:
//
// - editor → window `{ type: "editor" }`: the editor has loaded; a window
//   that is open replies with hello.
// - editor → window `{ type: "closed" }`: the editor is unloading.
// - window → editor `{ type: "hello", language }`: the window is open and
//   wants the page in `language`, or in the language being edited when "".
// - window → editor `{ type: "bye" }`: the window is closing.
// - editor → window `{ type: "preview", sequence, page, label, editing,
//   languages, notes, diagnostics, html }`: the page to show. A window shows
//   only the latest sequence from the editor that is loaded.

const prefix = "cfgb-preview-";

export const previewChannel = (name) => new BroadcastChannel(prefix + name);

// The name of the preview window that an editor tab opens.
export const previewWindowName = (name) => prefix + name;

export function editorPreviewName() {
  let name = sessionStorage.getItem("cfgb-preview");
  if (!name) {
    name = crypto.randomUUID();
    sessionStorage.setItem("cfgb-preview", name);
  }
  return name;
}
