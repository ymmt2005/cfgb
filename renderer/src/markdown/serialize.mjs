import { defaultHandlers } from "mdast-util-to-markdown";
import { alertMarker } from "./syntax.mjs";

export function alertHandlers(handlers = {}) {
  return {
    ...handlers,
    blockquote(node, parent, state, info) {
      if (alertMarker(node)) {
        const first = node.children[0];
        // The marker is ordinary text in the parser. Emit it literally so
        // editing a quote does not turn it into an escaped Markdown label.
        const lead = first.children[0];
        const marker = lead.value.slice(0, lead.value.indexOf("]") + 1);
        node = {
          ...node,
          children: [{
            ...first,
            children: [
              { type: "cfgbAlertMarker", value: marker },
              { ...lead, value: lead.value.slice(marker.length) },
              ...first.children.slice(1),
            ],
          }, ...node.children.slice(1)],
        };
      }
      return (handlers.blockquote ?? defaultHandlers.blockquote)(node, parent, state, info);
    },
    cfgbAlertMarker: (node) => node.value,
  };
}
