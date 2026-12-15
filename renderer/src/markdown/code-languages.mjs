import { bundledLanguagesInfo } from "shiki/langs";

// The languages code blocks are highlighted in, as Expressive Code takes them
// from Shiki, and mermaid, which is drawn as a diagram. Each has its ID, its
// name and the other IDs it answers to.
export function codeLanguages() {
  return [
    { id: "mermaid", name: "Mermaid diagram", aliases: [] },
    ...bundledLanguagesInfo
      .filter(({ id }) => id !== "mermaid")
      .map(({ id, name, aliases = [] }) => ({ id, name, aliases })),
  ];
}
