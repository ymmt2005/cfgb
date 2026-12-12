import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "vite";
import { startLocalEditor } from "../local/server.mjs";
import { chromium } from "../../renderer/tests/browser/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const example = process.env.CFGB_EXAMPLE;
test("pinned Milkdown preserves CFGB articles and edits targeted syntax", async () => {
  const server = await createServer({ root, mode: "checkout", server: { host: "127.0.0.1", port: 0 } });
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
  const pulled = [];
  const sessions = [];
  let deleted = false;
  const draftBranch = "edit/20261213-031245-guide";
  let currentHead = head;
  let conflict = true;
  const files = new Map([[ja, '---\r\ntitle: 記事\r\n---\r\n\r\n元の本文\r\n\r\n> [!NOTE]\r\n> 注記\r\n']]);
  const server = await createServer({
    root, mode: "checkout", server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "editor-provider-fixture",
      configureServer(vite) {
        vite.middlewares.use("/api", async (request, response) => {
          const url = new URL(request.url, "https://editor.invalid");
          let result;
          if (url.pathname === "/session" && (url.searchParams.get("draft") === "edit/gone" ||
              (deleted && url.searchParams.get("draft") === draftBranch))) {
            response.writeHead(404, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "This draft branch no longer exists." }));
            return;
          }
          if (url.pathname === "/session") sessions.push(url.searchParams.get("draft"));
          if (url.pathname === "/session") result = {
            index, base: "main", head: currentHead, branch: url.searchParams.get("draft"),
            drafts: saved.length ? [draftBranch] : [],
            files: [...files.keys()].map((path) => ({ path, kind: "article" })),
          };
          else if (url.pathname === "/file") result = { text: files.get(url.searchParams.get("path")) };
          else if (url.pathname === "/save") {
            const data = await json(request);
            if (deleted && data.draft === draftBranch) {
              response.writeHead(409, { "Content-Type": "application/json" });
              response.end(JSON.stringify({ error: "The branch changed." }));
              return;
            }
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
            result = { branch: draftBranch, head: "b".repeat(40) };
          } else if (url.pathname === "/pull-request") {
            pulled.push((await json(request)).draft);
            result = { url: "https://github.com/example/blog/pull/1" };
          }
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
    assert.equal(await page.locator("#branch").textContent(), "New draft from main");
    assert.equal(await page.getByRole("button", { name: "Open draft PR" }).isDisabled(), true);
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
    const writing = page.locator("#writing-tools:not([inert])").filter({
      has: page.getByRole("button", { name: "English +", exact: true }).and(page.locator("[aria-current=true]")),
    });
    const addImage = writing.getByRole("button", { name: "Add image", exact: true });
    await addImage.waitFor();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), addImage.press("Enter")]);
    await chooser.setFiles({
      name: "図.svg", mimeType: "image/svg+xml",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="green"/></svg>'),
    });
    await page.getByText("Added 図.svg to this draft.").waitFor();
    await page.locator("#metadata summary").click();
    const yaml = page.getByLabel("YAML frontmatter");
    await yaml.fill("title: Guide");
    await prose.click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("Translated text");
    await page.getByRole("button", { name: "Refresh" }).click();
    await preview.getByText("Translated text").waitFor();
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
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route("**/api/session", async (route) => {
      received.resolve();
      await release.promise;
      await route.fulfill({ status: 503, json: { error: "Could not reload files." } });
    }, { times: 1 });
    await page.getByRole("button", { name: "Reload changed files" }).click();
    try {
      await received.promise;
      for (const target of [prose, yaml]) {
        await target.evaluate((element) => element.focus());
        assert.equal(await target.evaluate((element) => document.activeElement === element), false);
      }
    } finally {
      release.resolve();
    }
    await page.getByText("Could not reload files.").waitFor();
    await yaml.fill("title: Guide after retry");
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Updated the draft base.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").getByText(/別の編集/).waitFor();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText(`Committed to ${draftBranch}.`).waitFor();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].draft, null);
    assert.equal(saved[0].head, "c".repeat(40));
    assert.equal(await page.locator("#branch").textContent(), draftBranch);
    assert.equal(await page.locator("#drafts").inputValue(), draftBranch);
    assert.equal(new URL(page.url()).searchParams.get("draft"), draftBranch);
    assert.deepEqual(saved[0].changes.filter(({ encoding }) => encoding === "utf-8").map(({ path }) => path).sort(), [en, ja]);
    assert.equal(saved[0].changes.filter(({ encoding }) => encoding === "base64").length, 1);
    assert.match(saved[0].changes.find(({ encoding }) => encoding === "base64").path, /\/assets\/.*-図\.svg$/);
    assert.match(files.get(ja), /^---\r\ntitle: 記事\r\n---\r\n/);
    assert.match(files.get(en), /^---\ntitle: Guide after retry\n---\n/);
    await page.getByRole("button", { name: "Open draft PR" }).click();
    await page.getByRole("link", { name: "View pull request" }).waitFor();
    assert.deepEqual(pulled, [draftBranch]);
    await page.goto(server.resolvedUrls.local[0] + "?draft=edit/gone");
    await page.getByText("That draft branch no longer exists.", { exact: false }).waitFor();
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.locator("#branch").textContent(), "New draft from main");
    await Promise.all([page.waitForURL(/\?draft=/), page.locator("#drafts").selectOption(draftBranch)]);
    await page.getByText("Select a page to edit.").waitFor();
    assert.equal(await page.locator("#branch").textContent(), draftBranch);
    assert.equal(await page.getByRole("button", { name: "Open draft PR" }).isDisabled(), false);
    // A conflict on a resumed draft reloads that draft, then commits to it.
    await page.getByRole("button", { name: "posts/2026/guide", exact: true }).click();
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("を再開");
    conflict = true;
    sessions.length = 0;
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText("The branch changed.").waitFor();
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Updated the draft base.", { exact: false }).waitFor();
    assert.deepEqual(sessions, [draftBranch]);
    assert.equal(await page.locator("#drafts").inputValue(), draftBranch);
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText(`Committed to ${draftBranch}.`).waitFor();
    assert.equal(saved.length, 2);
    assert.equal(saved[1].draft, draftBranch);
    await Promise.all([page.waitForURL((url) => url.search === ""), page.locator("#drafts").selectOption("")]);
    await page.getByText("Select a page to edit.").waitFor();
    assert.equal(await page.locator("#branch").textContent(), "New draft from main");
    await Promise.all([page.waitForURL(/\?draft=/), page.locator("#drafts").selectOption(draftBranch)]);
    await page.getByText("Select a page to edit.").waitFor();
    // Staying on the page to keep unsaved edits keeps the current draft selected.
    await page.getByRole("button", { name: "posts/2026/guide", exact: true }).click();
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("を保留");
    const dismissed = new Promise((resolve) => page.once("dialog", (dialog) => resolve(dialog.dismiss())));
    await page.locator("#drafts").selectOption("");
    await dismissed;
    assert.equal(await page.locator("#drafts").inputValue(), draftBranch);
    assert.equal(new URL(page.url()).searchParams.get("draft"), draftBranch);
    // A deleted draft conflicts; reloading moves the edits to a new draft
    // without the old draft's pull request link.
    await page.getByRole("button", { name: "Open draft PR" }).click();
    await page.getByRole("link", { name: "View pull request" }).waitFor();
    deleted = true;
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText("The branch changed.").waitFor();
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Your edits start a new draft", { exact: false }).waitFor();
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.locator("#branch").textContent(), "New draft from main");
    assert.equal(await page.getByRole("link", { name: "View pull request" }).isVisible(), false);
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").getByText(/を保留/).waitFor();
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText(`Committed to ${draftBranch}.`).waitFor();
    assert.equal(saved.length, 3);
    assert.equal(saved[2].draft, null);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});

test("the built local editor saves to a checkout without provider credentials", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-local-browser-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const article = "src/content/posts/2026/guide/ja.md";
  const source = path.join(repo, article);
  const indexPath = path.join(repo, "markdown-index.json");
  const tail = [
    "",
    "[https://example.org/](https://elsewhere.invalid/)",
    "",
    "<https://example.org/>",
    "",
    '![Short](./assets/a.svg)',
    "",
    '<img alt="Long" src="./assets/a.svg.png" srcset="./assets/a.svg 1x, ./assets/a.svg.png 2x">',
    "",
  ].join("\n");
  const articleText = (body) => "---\ntitle: Guide\n---\n\n" + body + "\n" + tail;
  const assets = path.join(path.dirname(source), "assets");
  await mkdir(assets, { recursive: true });
  await writeFile(source, articleText("Local text"));
  await writeFile(path.join(assets, "a.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  await writeFile(path.join(assets, "a.svg.png"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS3sAAAAASUVORK5CYII=", "base64",
  ));
  await writeFile(indexPath, JSON.stringify({
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" } },
    entries: { [article]: { url: "/ja/posts/guide/", media: "/media/2026/guide/" } },
    linkcards: { "https://example.org/": { title: "Example card" } },
  }));
  const server = await startLocalEditor({ repo, indexPath, port: 0 });
  t.after(() => server.close());
  const unauthorized = await fetch(server.origin + "/api/save", {
    method: "POST", headers: { Origin: "https://elsewhere.invalid", "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(unauthorized.status, 403);
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    // Hold the longer URL's preview response until the shorter one is delivered.
    // Milkdown's own <img> requests do not participate in this race.
    const shortResponse = Promise.withResolvers();
    await page.route("**/api/asset?*", async (route) => {
      const asset = new URL(route.request().url()).searchParams.get("path");
      const isPreview = route.request().resourceType() === "fetch";
      if (isPreview && asset.endsWith("/a.svg.png")) await shortResponse.promise;
      await route.fulfill({ response: await route.fetch() });
      if (isPreview && asset.endsWith("/a.svg")) shortResponse.resolve();
    });
    await page.getByRole("button", { name: "posts/2026/guide" }).click();
    await page.getByText("Local checkout", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Open draft PR" }).count(), 0);
    const prose = page.locator(".ProseMirror");
    const preview = page.frameLocator("#preview");
    const long = preview.getByRole("img", { name: "Long" });
    assert.match(await long.getAttribute("src"), /^data:image\/png;base64,[\w+/=]+$/);
    assert.match(await long.getAttribute("srcset"), /^data:image\/svg\+xml;base64,[\w+/=]+ 1x, data:image\/png;base64,[\w+/=]+ 2x$/);
    await long.evaluate((image) => image.decode());
    await prose.getByText("Example card", { exact: true }).first().waitFor();
    assert.equal(await prose.getByText("Example card", { exact: true }).count(), 1);
    await page.locator(".ProseMirror").getByText("Local text").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" edited");
    await page.getByRole("button", { name: "Refresh" }).click();
    await page.frameLocator("#preview").getByText("Local text edited").waitFor();
    await writeFile(source, articleText("External edit"));
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("changed on disk", { exact: false }).waitFor();
    assert.match(await readFile(source, "utf-8"), /External edit/);
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Reloaded files from disk.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").getByText(/External edit/).waitFor();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    assert.equal(await readFile(source, "utf-8"), articleText("Local text edited"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
