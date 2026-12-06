import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "vite";
import { chromium } from "../../renderer/tests/browser/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const example = process.env.CFGB_EXAMPLE;
test("pinned Milkdown preserves CFGB articles and edits targeted syntax", async () => {
  const server = await createServer({ root, server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.resolvedUrls.local[0] + "tests/roundtrip.html");
    await page.waitForFunction(() => Boolean(window.roundTrip));
    if (example) {
      const content = path.join(example, "src/content/posts");
      const articles = (await readdir(content, { recursive: true })).filter((name) => name.endsWith(".md"));
      assert.ok(articles.some((name) => name.endsWith("/ja.md")));
      for (const article of articles) {
        const input = await readFile(path.join(content, article), "utf8");
        const actual = await page.evaluate((input) => window.roundTrip(input), input);
        assert.equal(actual, input, article);
      }
    }
    const input = "---\r\ntitle: Markdown\r\n---\r\n\r\n**「引用符」**の\r\n\r\n> [!NOTE]\r\n> Alert text\r\n\r\n```go title=\"main.go\" showLineNumbers=false\r\ncode text\r\n```\r\n\r\n[Reference][ref]\r\n\r\n[ref]: https://example.invalid\r\n";
    assert.equal(await page.evaluate((input) => window.roundTrip(input), input), input);
    for (const [from, to] of [["Alert text", "Edited alert"], ["code text", "edited code"]]) {
      const output = await page.evaluate(({ input, from, to }) => window.roundTrip(input, { from, to }), { input, from, to });
      assert.equal(output, input.replace(from, to));
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});


test("article workflow previews and commits edits across languages", async () => {
  const parent = "src/content/posts/2026/guide";
  const ja = parent + "/ja.md";
  const en = parent + "/en.md";
  const head = "a".repeat(40);
  const index = {
    contentRoot: "src/content",
    cfgbVersion: "older",
    baseUrl: "https://example.invalid/blog/",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
    entries: { [ja]: { url: "/ja/posts/guide/", media: "/media/2026/guide/" } },
    linkcards: {},
  };
  const saved = [];
  let currentHead = head;
  let conflict = true;
  const files = new Map([[ja, '---\r\ntitle: 記事\r\n---\r\n\r\n元の本文\r\n\r\n> [!NOTE]\r\n> 注記\r\n']]);
  const server = await createServer({
    root, server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "editor-provider-fixture",
      configureServer(vite) {
        vite.middlewares.use("/api", async (request, response) => {
          const url = new URL(request.url, "https://editor.invalid");
          let result;
          if (url.pathname === "/session") result = {
            index, head: currentHead, branch: "draft", hasDraft: currentHead !== head,
            files: [...files.keys()].map((path) => ({ path, kind: "article" })),
          };
          else if (url.pathname === "/file") result = { text: files.get(url.searchParams.get("path")) };
          else if (url.pathname === "/save") {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const data = JSON.parse(Buffer.concat(chunks));
            if (conflict) {
              conflict = false;
              currentHead = "c".repeat(40);
              files.set(ja, files.get(ja).replace("元の本文", "別の編集"));
              response.writeHead(409, { "Content-Type": "application/json" });
              response.end(JSON.stringify({ error: "The branch changed." }));
              return;
            }
            saved.push(data);
            for (const change of data.changes) files.set(change.path, change.content);
            result = { head: "b".repeat(40) };
          } else if (url.pathname === "/pull-request") result = { url: "https://github.com/example/blog/pull/1" };
          else {
            response.writeHead(404).end();
            return;
          }
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify(result));
        });
      },
    }],
  });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByRole("button", { name: "posts/2026/guide" }).click();
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("の追記");
    await page.getByRole("button", { name: "Refresh" }).click();
    const preview = page.frameLocator("#preview");
    await preview.locator(".alert-note").waitFor();
    await preview.getByText("元の本文の追記").waitFor();
    await page.getByRole("button", { name: "Markdown source" }).click();
    await page.locator("#source .cm-content").waitFor();
    await page.getByRole("button", { name: "Markdown source" }).click();
    await prose.locator("p").first().waitFor();
    await page.getByRole("button", { name: "English +" }).click();
    await page.locator("#metadata summary").click();
    await page.getByLabel("YAML frontmatter").fill("title: Guide\n");
    await prose.click();
    await page.keyboard.insertText("Translated text");
    await page.locator("#image").setInputFiles({
      name: "図.svg", mimeType: "image/svg+xml",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="green"/></svg>'),
    });
    await page.getByText("Added 図.svg to this draft.").waitFor();
    await preview.locator("img").evaluate(async (image) => {
      try { await image.decode(); }
      catch (error) { throw new Error(`${image.getAttribute("src")?.slice(0, 130)}: ${error.message}`); }
    });
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").getByText(/Translated text/).waitFor();
    assert.deepEqual(saved, []);
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText("The branch changed.").waitFor();
    assert.deepEqual(saved, []);
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Updated the draft base.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").getByText(/別の編集/).waitFor();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText("Committed to the draft branch.").waitFor();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].head, "c".repeat(40));
    assert.deepEqual(saved[0].changes.filter(({ encoding }) => encoding === "utf-8").map(({ path }) => path).sort(), [en, ja]);
    assert.equal(saved[0].changes.filter(({ encoding }) => encoding === "base64").length, 1);
    assert.match(saved[0].changes.find(({ encoding }) => encoding === "base64").path, /\/assets\/.*-図\.svg$/);
    assert.match(files.get(ja), /^---\r\ntitle: 記事\r\n---\r\n/);
    assert.match(files.get(en), /^---\ntitle: Guide\n---\n/);
    await page.getByRole("button", { name: "Open draft PR" }).click();
    await page.getByRole("link", { name: "View pull request" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
