// The channel between an editor tab and its preview windows. Each editor tab
// keeps its own name for the life of the tab, so a reloaded editor finds the
// preview it opened.
export const previewChannel = (name) => new BroadcastChannel(`cfgb-preview-${name}`);

export function editorPreviewName() {
  let name = sessionStorage.getItem("cfgb-preview");
  if (!name) {
    name = crypto.randomUUID();
    sessionStorage.setItem("cfgb-preview", name);
  }
  return name;
}
