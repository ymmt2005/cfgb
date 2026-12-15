// Panels that float beside the text, such as the selection bubble and the
// slash menu. Each follows its anchor while the page scrolls.
const shown = new Set();
addEventListener("scroll", () => { for (const panel of shown) panel.reposition(); }, true);
addEventListener("resize", () => { for (const panel of shown) panel.reposition(); });

export function floating(className, tag = "div") {
  const element = document.createElement(tag);
  element.className = "floating " + className;
  element.hidden = true;
  document.body.append(element);
  let anchor, above;
  const panel = {
    element,
    // Show the panel below the rectangle anchor() returns, or above it when
    // asked to and there is room, keeping it inside the window.
    show(rect, options = {}) {
      anchor = rect;
      above = options.above ?? false;
      element.hidden = false;
      shown.add(panel);
      panel.reposition();
    },
    reposition() {
      const rect = anchor?.();
      if (!rect) return panel.hide();
      const { width, height } = element.getBoundingClientRect();
      const gap = 8;
      let top = above ? rect.top - height - gap : rect.bottom + gap;
      if (above && top < gap) top = rect.bottom + gap;
      if (!above && top + height > innerHeight - gap && rect.top - height - gap > gap) top = rect.top - height - gap;
      // A panel with room neither below nor above an anchor in the window
      // covers the anchor; one whose anchor scrolled away goes with it.
      if (rect.bottom > 0 && rect.top < innerHeight) top = Math.min(Math.max(gap, top), Math.max(gap, innerHeight - height - gap));
      const left = Math.min(Math.max(gap, rect.left), Math.max(gap, innerWidth - width - gap));
      element.style.top = `${top}px`;
      element.style.left = `${left}px`;
    },
    hide() {
      element.hidden = true;
      shown.delete(panel);
    },
    destroy() {
      panel.hide();
      element.remove();
    },
  };
  return panel;
}

// The rectangle of a document range in the view, for anchoring a panel.
export function rangeRect(view, from, to = from) {
  const start = view.coordsAtPos(from);
  const end = view.coordsAtPos(to, -1);
  return {
    top: Math.min(start.top, end.top), bottom: Math.max(start.bottom, end.bottom),
    left: Math.min(start.left, end.left), right: Math.max(start.right, end.right),
  };
}

// A button that leaves the editor's focus and selection where they are.
export function button(label, onClick, { title, className, pressed } = {}) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  if (title) element.title = title;
  if (className) element.className = className;
  if (pressed !== undefined) element.setAttribute("aria-pressed", String(pressed));
  element.addEventListener("mousedown", (event) => event.preventDefault());
  element.addEventListener("click", onClick);
  return element;
}
