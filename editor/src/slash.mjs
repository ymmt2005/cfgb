import { editorViewCtx } from "@milkdown/kit/core";
import { BlockProvider } from "@milkdown/kit/plugin/block";
import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";
import { ACTIONS, ALERTS } from "./commands.mjs";
import { button, floating, rangeRect } from "./floating.mjs";

// What the slash menu inserts, with words it also answers to. Image runs the
// editor's image picker rather than an action.
const ITEMS = [
  ["paragraph", "text plain"],
  ["heading2", "h2 title"],
  ["heading3", "h3"],
  ["heading4", "h4"],
  ["list", "ul bullet unordered"],
  ["ordered", "ol number ordered"],
  ["task", "todo checkbox check"],
  ["quote", "blockquote citation"],
  ...ALERTS.map((kind) => [`alert${kind}`, `alert callout ${kind.toLowerCase()}`]),
  ["codeBlock", "pre source program"],
  ["diagram", "mermaid chart flowchart sequence"],
  ["table", "grid columns rows"],
  ["divider", "hr horizontal rule line separator"],
  ["image", "picture photo screenshot figure"],
];
const label = (name) => name === "image" ? "Image" : name.startsWith("alert") ? `${ACTIONS[name].label} alert` : ACTIONS[name].label;

// A slash, or the full-width slash of Japanese input, alone at the start of a
// paragraph of text only, followed by the words typed so far.
const SLASH = /^[/／](\S*)$/u;

function matches(query) {
  const words = query.toLowerCase();
  return ITEMS.filter(([name, keywords]) =>
    !words || label(name).toLowerCase().includes(words) || keywords.split(" ").some((keyword) => keyword.startsWith(words)));
}

// The slash menu: typing / in an empty paragraph lists the blocks to insert,
// narrowed by the words after it. Arrow keys choose, Enter inserts and
// Escape leaves the slash as text.
export function slashMenu(hooks) {
  const key = new PluginKey("cfgbSlash");
  return $prose((ctx) => {
    let menu;
    return new Plugin({
      key,
      props: {
        handleKeyDown(view, event) {
          if (!menu?.open || event.isComposing) return false;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            menu.move(event.key === "ArrowDown" ? 1 : -1);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            menu.choose();
            return true;
          }
          if (event.key === "Escape") {
            menu.dismiss();
            return true;
          }
          return false;
        },
      },
      view(view) {
        const panel = floating("slash-menu");
        const list = document.createElement("ul");
        list.setAttribute("role", "listbox");
        list.setAttribute("aria-label", "Insert");
        panel.element.append(list);
        let items = [], active = 0, dismissed;
        const query = () => {
          const { selection } = view.state;
          const { $from } = selection;
          const { parent } = $from;
          if (!selection.empty || parent.type.name !== "paragraph" || $from.parentOffset !== parent.content.size) return;
          if (parent.childCount !== 1 || !parent.firstChild.isText) return;
          const match = parent.textContent.match(SLASH);
          return match && { words: match[1], from: $from.start(), to: $from.pos };
        };
        const draw = () => {
          list.replaceChildren(...items.map(([name], index) => {
            const item = document.createElement("li");
            item.setAttribute("role", "option");
            item.setAttribute("aria-selected", String(index === active));
            item.append(button(label(name), () => {
              active = index;
              menu.choose();
            }, { className: "slash-item" }));
            return item;
          }));
          list.children[active]?.scrollIntoView({ block: "nearest" });
        };
        menu = {
          open: false,
          move(step) {
            active = (active + step + items.length) % items.length;
            draw();
          },
          choose() {
            const found = query();
            const [name] = items[active] ?? [];
            menu.close();
            if (!found || !name) return;
            view.dispatch(view.state.tr.delete(found.from, found.to));
            if (name === "image") hooks.addImage();
            else ACTIONS[name].run(ctx);
            view.focus();
          },
          dismiss() {
            dismissed = query()?.from;
            menu.close();
          },
          close() {
            menu.open = false;
            panel.hide();
          },
        };
        const update = () => {
          const found = query();
          if (found?.from !== dismissed) dismissed = undefined;
          if (!found || dismissed !== undefined || !view.hasFocus()) return menu.close();
          const next = matches(found.words);
          if (!next.length) return menu.close();
          if (next.map(([name]) => name).join() !== items.map(([name]) => name).join()) active = 0;
          items = next;
          menu.open = true;
          draw();
          panel.show(() => rangeRect(view, view.state.selection.from));
        };
        const blur = () => menu.close();
        view.dom.addEventListener("blur", blur);
        return {
          update,
          destroy() {
            view.dom.removeEventListener("blur", blur);
            panel.destroy();
          },
        };
      },
    });
  });
}

// The handle beside the block under the pointer: + adds a paragraph after it,
// or a list item after a list item, and opens the slash menu there, and
// dragging the handle moves the block. Milkdown's block plugin takes this as
// its plugin spec.
export function blockHandle(ctx) {
  return {
    view: () => {
      const content = document.createElement("div");
      content.className = "block-handle";
      const provider = new BlockProvider({ ctx, content, getOffset: () => 12, getPlacement: () => "left" });
      const add = button("+", () => {
        const active = provider.active;
        if (!active) return;
        const view = ctx.get(editorViewCtx);
        const { schema } = view.state;
        const { node } = active;
        const at = active.$pos.pos + node.nodeSize;
        const paragraph = schema.nodes.paragraph.create(null, schema.text("/"));
        // A new item of the same list, unchecked in a task list.
        const block = node.type === schema.nodes.list_item
          ? node.type.create({ ...node.attrs, checked: node.attrs.checked === null ? null : false }, paragraph)
          : paragraph;
        const tr = view.state.tr.insert(at, block);
        const slash = at + (block === paragraph ? 2 : 3);
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, slash)).scrollIntoView());
        view.focus();
      }, { title: "Insert a block below", className: "block-add" });
      add.setAttribute("aria-label", "Insert a block below");
      const grip = document.createElement("span");
      grip.className = "block-grip";
      grip.title = "Drag to move";
      grip.textContent = "⠿";
      content.append(add, grip);
      // The provider attaches the handle on its first update, which would
      // otherwise wait for the first edit or click.
      provider.update();
      return { update: provider.update, destroy: () => { provider.destroy(); content.remove(); } };
    },
  };
}
