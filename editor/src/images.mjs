import { imageSchema } from "@milkdown/kit/preset/commonmark";
import { NodeSelection, Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { $prose, $view } from "@milkdown/kit/utils";
import { button, floating } from "./floating.mjs";

// Whether a paragraph holds only an image: the renderer makes it a centered
// figure, captioned by the image's title.
export function figureImage(paragraph) {
  const meaningful = (parent) => parent.children.filter((node) => !node.isText || node.text.trim());
  const children = meaningful(paragraph);
  return children.length === 1 && children[0].type.name === "image";
}

// An image with its caption, which shows when its paragraph is a figure.
export const imageView = (assetURL) => $view(imageSchema.node, () => (node) => {
  const dom = document.createElement("span");
  dom.className = "image-node";
  const image = document.createElement("img");
  const caption = document.createElement("span");
  caption.className = "caption";
  dom.append(image, caption);
  const draw = (value) => {
    const src = assetURL(value.attrs.src);
    if (image.getAttribute("src") !== src) image.src = src;
    image.alt = value.attrs.alt ?? "";
    caption.textContent = value.attrs.title ?? "";
  };
  draw(node);
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      draw(next);
      return true;
    },
    selectNode() { dom.classList.add("selected"); },
    deselectNode() { dom.classList.remove("selected"); },
  };
});

// Image formats whose pixels the editor can scale: not vector images, and not
// GIFs, which would lose their animation.
const SCALABLE = new Set(["image/png", "image/jpeg", "image/webp"]);

// The image scaled to a width in pixels, keeping its proportions and format.
export async function resizeImage(blob, width) {
  if (!SCALABLE.has(blob.type)) throw new Error("Only PNG, JPEG and WebP images can be resized.");
  const bitmap = await createImageBitmap(blob);
  try {
    const height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const resized = await canvas.convertToBlob({ type: blob.type, quality: 0.92 });
    if (resized.type !== blob.type) throw new Error(`This browser cannot write ${blob.type} images.`);
    return resized;
  } finally {
    bitmap.close();
  }
}

function field(labelText, input) {
  const label = document.createElement("label");
  label.append(labelText, input);
  return label;
}

// The panel under a selected image: its alt text and caption, its size and
// resizing, and replacing or removing it. hooks.resize and hooks.replace give
// the image's new src and a message saying what changed, or undefined when
// nothing did; hooks.report shows a message.
export function imagePanel(hooks) {
  return $prose(() => new Plugin({
    key: new PluginKey("cfgbImagePanel"),
    view(view) {
      const panel = floating("image-panel");
      panel.element.setAttribute("role", "group");
      panel.element.setAttribute("aria-label", "Image");
      const alt = document.createElement("input");
      alt.placeholder = "What the image shows, for readers who cannot see it";
      const title = document.createElement("input");
      title.placeholder = "Shown under the image";
      const width = document.createElement("input");
      width.type = "number";
      width.min = "1";
      width.step = "1";
      const size = document.createElement("span");
      size.className = "size";
      const resize = button("Resize", () => void act((node) => hooks.resize(node.attrs.src, Number(width.value))));
      const replace = button("Replace…", () => void act((node) => hooks.replace(node.attrs.src)));
      const remove = button("Remove", () => {
        const found = selected();
        if (!found) return;
        view.dispatch(view.state.tr.delete(found.pos, found.pos + found.node.nodeSize));
        view.focus();
      });
      const captionHint = document.createElement("p");
      captionHint.className = "hint";
      captionHint.textContent = "The caption shows under an image alone in its paragraph.";
      const sizeRow = document.createElement("div");
      sizeRow.className = "row";
      sizeRow.append(field("Width", width), size, resize);
      const actions = document.createElement("div");
      actions.className = "row";
      actions.append(replace, remove);
      panel.element.append(field("Alt text", alt), field("Caption", title), captionHint, sizeRow, actions);

      const selected = () => {
        const { selection } = view.state;
        return selection instanceof NodeSelection && selection.node.type.name === "image"
          ? { pos: selection.from, node: selection.node } : undefined;
      };
      // The image node that the panel's own changes made of another.
      const successors = new WeakMap();
      const setAttrs = (pos, attrs) => {
        const node = view.state.doc.nodeAt(pos);
        if (node?.type.name !== "image") return;
        const tr = view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
        successors.set(node, tr.doc.nodeAt(pos));
        view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)));
      };
      const latest = (image) => {
        while (successors.has(image)) image = successors.get(image);
        return image;
      };
      // The position of an image node in the page, or of what the panel made
      // of it. Edits elsewhere keep the node itself, while they move it.
      const position = (image) => {
        image = latest(image);
        let found;
        view.state.doc.descendants((node, pos) => {
          if (node === image) found = pos;
          return found === undefined;
        });
        return found;
      };
      // Keep the alt text and caption typed into the panel. The panel's
      // buttons leave the focus in a field, which then reports no change.
      const commit = () => {
        const found = selected();
        if (!found) return;
        const attrs = Object.fromEntries([["alt", alt], ["title", title]]
          .filter(([name, input]) => input.value !== (found.node.attrs[name] ?? ""))
          .map(([name, input]) => [name, input.value]));
        if (Object.keys(attrs).length) setAttrs(found.pos, attrs);
      };
      // Give the selected image the src that a change of its file results in,
      // wherever the page's edits meanwhile moved it.
      // One change of a file at a time: Resize and Replace wait for the one
      // under way, whose result would otherwise replace a later one's.
      const act = async (change) => {
        commit();
        const found = selected();
        if (!found || resize.disabled) return;
        resize.disabled = replace.disabled = true;
        try {
          const result = await change(found.node);
          if (!result) return;
          if (view.isDestroyed) throw new Error("Another page opened before the image's new file was ready.");
          const pos = position(found.node);
          if (pos === undefined) throw new Error("The image changed in the page before its new file was ready.");
          setAttrs(pos, { src: result.src });
          hooks.report(result.message);
        }
        catch (error) { hooks.report(error.message); }
        finally { resize.disabled = replace.disabled = false; }
      };
      for (const input of [alt, title]) input.addEventListener("change", commit);
      width.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        resize.click();
      });
      panel.element.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        view.focus();
      });
      let shownFor;
      const update = () => {
        const found = selected();
        if (!found) {
          shownFor = undefined;
          return panel.hide();
        }
        const image = view.nodeDOM(found.pos)?.querySelector?.("img");
        const draw = () => {
          const natural = image?.naturalWidth;
          size.textContent = natural ? `of ${natural} × ${image.naturalHeight} px` : "";
          width.max = natural ? String(natural) : "";
          // Another image's panel starts at its width; the same image keeps
          // the width typed for it.
          if (natural && (!shownFor || latest(shownFor) !== found.node || !width.value)) width.value = String(natural);
          shownFor = found.node;
        };
        // A field being typed in keeps its text until it commits it.
        const same = shownFor && latest(shownFor) === found.node;
        for (const [input, name] of [[alt, "alt"], [title, "title"]])
          if (!same || document.activeElement !== input) input.value = found.node.attrs[name] ?? "";
        draw();
        // A resized image keeps its node until its new file loads.
        image?.addEventListener("load", draw, { once: true });
        panel.show(() => {
          const dom = view.nodeDOM(selected()?.pos ?? -1);
          return dom?.getBoundingClientRect?.();
        });
      };
      return { update, destroy: () => panel.destroy() };
    },
  }));
}
