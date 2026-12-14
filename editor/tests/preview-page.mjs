import { frameDocument, renderBody } from "../src/preview.mjs";

// Shows a page body in a frame the way the preview window does, filling the
// viewport, and returns the rendering's diagnostics.
window.showPreview = async (body, { theme, ...options }) => {
  const { html, diagnostics } = await renderBody(body, { ...options, draftAssets: new Map() });
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-same-origin";
  frame.style.cssText = "position: fixed; inset: 0; width: 100vw; height: 100vh; border: 0";
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  frame.srcdoc = frameDocument(html);
  document.body.replaceChildren(frame);
  await loaded;
  if (theme) frame.contentDocument.documentElement.dataset.theme = theme;
  await Promise.all([...frame.contentDocument.images].map((image) => image.decode().catch(() => {})));
  return diagnostics;
};
