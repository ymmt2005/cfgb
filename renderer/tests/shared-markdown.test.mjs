import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown } from "../src/markdown/index.mjs";
import { markdownSyntax } from "../src/markdown/syntax.mjs";

const source = "src/content/aside/ja.md";
const index = {
  baseUrl: "https://example.invalid/blog/",
  entries: {
    [source]: { kind: "aside", media: "/media/aside/" },
    "src/content/posts/2026/guide/ja.md": { url: "/ja/posts/guide/" },
  },
  linkcards: {
    "https://example.org/": { title: "Cached card" },
  },
};

test("syntax annotations leave markers, fence metadata and original URLs intact", async () => {
  const body = [
    "> [!TIP]",
    "> Keep this.",
    "",
    "```mermaid title=workflow",
    "graph TD",
    "```",
    "",
    "![figure][ref]",
    "",
    "[ref]: ./assets/図.svg",
  ].join("\n");
  const processor = markdownSyntax();
  const tree = processor.parse(body);
  const [alert, code, paragraph, definition] = (await processor.run(tree)).children;
  assert.equal(alert.data.cfgbAlert, "TIP");
  assert.match(alert.children[0].children[0].value, /^\[!TIP\]/);
  assert.equal(code.data.cfgbMermaid, true);
  assert.equal(code.meta, "title=workflow");
  assert.equal(paragraph.children[0].type, "imageReference");
  assert.equal(definition.url, "./assets/図.svg");
});

test("the browser-capable output uses the supplied index and asset mapper", async () => {
  const diagnostics = [];
  const { code } = await renderMarkdown([
    "## 見出し",
    "",
    "**「引用符」**の",
    "",
    "> [!NOTE]",
    "> Read [the guide](../posts/2026/guide/ja.md#節).",
    "",
    "![Figure](./assets/図.svg)",
    "",
    "https://example.org/",
    "",
    "[Draft](../posts/2026/draft/ja.md)",
  ].join("\n"), {
    index, source,
    mapAsset: ({ path }) => "https://editor.invalid/" + path,
    onDiagnostic: (entry) => diagnostics.push(entry),
  });
  assert.match(code, /id="aside-見出し"/);
  assert.match(code, /\*\*「引用符」\*\*の/);
  assert.match(code, /class="alert alert-note"/);
  assert.match(code, /href="\/blog\/ja\/posts\/guide\/#/);
  assert.match(code, /src="https:\/\/editor.invalid\/src\/content\/aside\/assets\/%E5%9B%B3.svg"/);
  assert.match(code, /class="card-title">Cached card/);
  assert.deepEqual(diagnostics.map(({ url }) => url), ["../posts/2026/draft/ja.md"]);
});

test("an image alone in its paragraph is a figure captioned by its title", async () => {
  const { code } = await renderMarkdown([
    '![Alone](./assets/a.svg "The caption")',
    "",
    "![Untitled](./assets/b.svg)",
    "",
    '[![Linked](./assets/c.svg "Linked caption")](https://example.org/c)',
    "",
    'Text ![Inline](./assets/d.svg "Inline title") beside it.',
    "",
    '<p><img src="./assets/e.svg" alt="Raw" title="Raw title"></p>',
  ].join("\n"), {
    index, source,
    mapAsset: ({ path }) => "https://editor.invalid/" + path,
    onDiagnostic: () => {},
  });
  const figures = [...code.matchAll(/<figure class="image">(.*?)<\/figure>/gs)].map(([, inner]) => inner);
  assert.equal(figures.length, 3);
  assert.match(figures[0], /^<img [^>]*alt="Alone"[^>]*><figcaption>The caption<\/figcaption>$/);
  assert.doesNotMatch(figures[0], /title=/);
  assert.match(figures[1], /^<img [^>]*alt="Untitled"[^>]*>$/);
  assert.match(figures[2], /^<a href="https:\/\/example.org\/c"><img [^>]*alt="Linked"[^>]*><\/a><figcaption>Linked caption<\/figcaption>$/);
  assert.match(code, /<p>Text <img [^>]*title="Inline title"[^>]*> beside it.<\/p>/);
  assert.match(code, /<p><img src="[^"]*" alt="Raw" title="Raw title"><\/p>/);
});
