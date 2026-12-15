import { commandsCtx } from "@milkdown/kit/core";
import { findLink, linkSchema, removeLinkCommand, setLinkCommand } from "@milkdown/kit/preset/commonmark";
import { keydownHandler } from "@milkdown/kit/prose/keymap";
import { NodeSelection, Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";
import { ACTIONS, LINK_KEYS, formatState, titled } from "./commands.mjs";
import { button, floating, rangeRect } from "./floating.mjs";

// A URL that pasting over selected text makes a link to.
const PASTED_URL = /^(?:https?:\/\/|mailto:)\S+$/;

// The link editor: the text to show when nothing is selected, and the
// address, with the site's pages as suggestions. It opens at the selection
// and sets or removes the link there.
function linkEditor(ctx, view, pages) {
  const panel = floating("link-editor", "form");
  const form = panel.element;
  form.setAttribute("aria-label", "Link");
  const list = document.createElement("datalist");
  list.id = "link-pages";
  const textLabel = document.createElement("label");
  const text = document.createElement("input");
  textLabel.append("Text", text);
  const urlLabel = document.createElement("label");
  const url = document.createElement("input");
  url.setAttribute("list", list.id);
  url.placeholder = "https://… or ../other-article/en.md";
  url.spellcheck = false;
  url.autocomplete = "off";
  urlLabel.append("Link to", url);
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "primary";
  save.textContent = "Save";
  const remove = button("Remove link", () => {
    restore();
    ctx.get(commandsCtx).call(removeLinkCommand.key);
    close();
  });
  const cancel = button("Cancel", () => close());
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(save, remove, cancel);
  form.append(textLabel, urlLabel, actions, list);
  let range;
  const restore = () => {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)));
  };
  function close() {
    panel.hide();
    view.focus();
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const href = url.value.trim();
    restore();
    const commands = ctx.get(commandsCtx);
    if (!href) commands.call(removeLinkCommand.key);
    else if (!commands.call(setLinkCommand.key, { href, text: text.value.trim() || undefined })) {
      url.setCustomValidity("This address cannot be a link.");
      url.reportValidity();
      return;
    }
    close();
  });
  url.addEventListener("input", () => url.setCustomValidity(""));
  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  return {
    panel,
    open() {
      const { state } = view;
      if (state.selection instanceof NodeSelection || state.selection.$from.parent.type.spec.code) return false;
      const link = findLink(state, linkSchema.type(ctx));
      const { from, to, empty } = state.selection;
      range = link && empty ? { from: link.from, to: link.to } : { from, to };
      list.replaceChildren(...pages().map(({ value, label }) => {
        const option = document.createElement("option");
        option.value = value;
        option.label = label;
        return option;
      }));
      textLabel.hidden = Boolean(link) || !empty;
      text.value = "";
      url.value = link?.href ?? "";
      url.setCustomValidity("");
      remove.hidden = !link;
      panel.show(() => rangeRect(view, range.from, range.to));
      (textLabel.hidden ? url : text).focus();
      return true;
    },
  };
}

// The bubble over selected text, with its formats and a link, or over the
// link at the cursor, with its address; and the link editor it opens.
export function bubble(holder, pages) {
  return $prose((ctx) => new Plugin({
    key: new PluginKey("cfgbBubble"),
    props: {
      // Pasting an address over selected text links the text.
      handlePaste(view, event) {
        const pasted = event.clipboardData?.getData("text/plain").trim() ?? "";
        if (view.state.selection.empty || event.clipboardData.files.length || !PASTED_URL.test(pasted)) return false;
        return ctx.get(commandsCtx).call(setLinkCommand.key, { href: pasted });
      },
      handleKeyDown: keydownHandler({ [LINK_KEYS]: () => holder.editLink?.() ?? false }),
    },
    view(view) {
      const editor = linkEditor(ctx, view, pages);
      holder.editLink = () => {
        panel.hide();
        return editor.open();
      };
      const panel = floating("bubble");
      panel.element.setAttribute("role", "toolbar");
      panel.element.setAttribute("aria-label", "Selected text");
      const format = (name) => button({ bold: "B", italic: "I", strike: "S", code: "</>" }[name], () => {
        ACTIONS[name].run(ctx);
        view.focus();
      }, { title: titled(ACTIONS[name].label, ACTIONS[name].keys), className: `format-${name}` });
      const update = (_view, previous) => {
        const { state } = view;
        const { selection } = state;
        // The link editor applies to the text it opened at, which an edit to
        // the page moves.
        if (previous && previous.doc !== state.doc) editor.panel.hide();
        if (!view.hasFocus() || !editor.panel.element.hidden || selection instanceof NodeSelection ||
            selection.$from.parent.type.spec.code) return panel.hide();
        const formats = formatState(ctx, state);
        const link = findLink(state, linkSchema.type(ctx));
        if (!selection.empty) {
          const buttons = ["bold", "italic", "strike", "code"].map((name) => {
            const element = format(name);
            element.setAttribute("aria-label", ACTIONS[name].label);
            element.setAttribute("aria-pressed", String(formats.marks[name]));
            return element;
          });
          const linkButton = button(link ? "Edit link" : "Link", () => holder.editLink(), { title: titled("Link", LINK_KEYS) });
          panel.element.replaceChildren(...buttons, linkButton);
          panel.show(() => rangeRect(view, view.state.selection.from, view.state.selection.to), { above: true });
        } else if (link) {
          const address = document.createElement(/^https?:\/\//.test(link.href) ? "a" : "span");
          address.className = "address";
          address.textContent = link.href;
          if (address.tagName === "A") {
            address.href = link.href;
            address.target = "_blank";
            address.rel = "noopener noreferrer";
          }
          panel.element.replaceChildren(address,
            button("Edit", () => holder.editLink()),
            button("Remove", () => {
              ctx.get(commandsCtx).call(removeLinkCommand.key);
              view.focus();
            }));
          panel.show(() => {
            const current = findLink(view.state, linkSchema.type(ctx));
            return current && rangeRect(view, current.from, current.to);
          }, { above: true });
        } else panel.hide();
      };
      // Leaving the editor hides the bubble, unless the focus moves into it.
      const blur = (event) => {
        if (!panel.element.contains(event.relatedTarget)) panel.hide();
      };
      view.dom.addEventListener("blur", blur);
      view.dom.addEventListener("focus", update);
      return {
        update,
        destroy() {
          view.dom.removeEventListener("blur", blur);
          view.dom.removeEventListener("focus", update);
          panel.destroy();
          editor.panel.destroy();
          holder.editLink = undefined;
        },
      };
    },
  }));
}
