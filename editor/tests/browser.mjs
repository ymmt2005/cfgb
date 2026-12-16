import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "vite";
import { delta, events } from "./sse.mjs";
import { startLocalEditor } from "../local/server.mjs";
import { chromium } from "../../renderer/tests/browser/node_modules/playwright/index.mjs";

// A cfgb that prints the given site settings for editor-settings, as cfgb
// does from cfgb.yaml.
async function fakeCfgb(repo, settings) {
  const file = path.join(repo, "fake-cfgb");
  const output = JSON.stringify(JSON.stringify(settings) + "\n");
  await writeFile(file, `#!/usr/bin/env node
if (process.argv.slice(2).join(" ") !== "editor-settings") process.exit(2);
process.stdout.write(${output});
`, { mode: 0o755 });
  return file;
}

const root = fileURLToPath(new URL("../", import.meta.url));

// A page whose clock starts in 2026, the year of the fixtures' articles: the
// page list opens only the current year's.
async function editorPage(target, options) {
  const page = await target.newPage(options);
  await page.clock.install({ time: new Date("2026-12-15T09:00:00Z") });
  return page;
}
const example = process.env.CFGB_EXAMPLE;
test("pinned Milkdown preserves CFGB articles and edits targeted syntax", async () => {
  const server = await createServer({ root, mode: "checkout", server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
    const page = await editorPage(browser);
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
            files: [...files.keys()].filter((path) => path.endsWith(".md")).map((path) => ({ path, kind: "article" })),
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
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByRole("button", { name: /^guide/ }).click();
    assert.equal(await page.locator("#branch").textContent(), "New draft from main");
    assert.equal(await page.getByRole("button", { name: "Open draft PR" }).isDisabled(), true);
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("の追記");
    // The preview window follows the page and the language being edited.
    const [previewPage] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Preview", exact: true }).click()]);
    previewPage.on("pageerror", (error) => errors.push(error));
    // A window of its own, which browsers show without a toolbar, not a tab.
    assert.equal(await previewPage.evaluate(() => window.toolbar.visible), false);
    const preview = previewPage.frameLocator("#preview");
    await preview.locator(".alert-note").waitFor();
    await preview.getByText("元の本文の追記").waitFor();
    assert.equal(await previewPage.title(), "Preview · guide");
    // Later edits replace the content in place, keeping the reader's place.
    const frameDocument = () => previewPage.locator("#preview").evaluateHandle((frame) => frame.contentDocument.documentElement);
    await (await frameDocument()).evaluate((root) => { root.dataset.kept = "yes"; });
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("と更新");
    await preview.getByText("元の本文の追記と更新").waitFor();
    assert.equal(await (await frameDocument()).evaluate((root) => root.dataset.kept), "yes");
    // Width and theme apply to the preview only.
    await previewPage.getByRole("button", { name: "Phone" }).click();
    assert.equal(await previewPage.locator("#preview").evaluate((frame) => frame.getBoundingClientRect().width), 390);
    await previewPage.getByLabel("Theme").selectOption("dark");
    assert.equal(await (await frameDocument()).evaluate((root) => root.dataset.theme), "dark");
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
    const yaml = page.getByLabel("Front matter YAML");
    await yaml.fill("title: Guide");
    await prose.click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("Translated text");
    await preview.getByText("Translated text").waitFor();
    await preview.locator("img").evaluate(async (image) => {
      try { await image.decode(); }
      catch (error) { throw new Error(`${image.getAttribute("src")?.slice(0, 130)}: ${error.message}`); }
    });
    // The window can show another language of the page.
    await previewPage.getByLabel("Language").selectOption({ label: "日本語" });
    await preview.getByText("元の本文の追記と更新").waitFor();
    await previewPage.getByLabel("Language").selectOption("");
    await preview.getByText("Translated text").waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    const newImage = page.getByRole("dialog").locator(".change").filter({ hasText: "New image" }).getByRole("img", { name: "図.svg" });
    await newImage.evaluate((image) => image.decode());
    await page.getByRole("tab", { name: "Source" }).click();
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
    await page.getByRole("button", { name: /^guide/ }).click();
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
    await page.getByRole("button", { name: /^guide/ }).click();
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
    await page.getByRole("tab", { name: "Source" }).click();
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
  // The images come next to the edited text, so the review shows them.
  const images = [
    '![Short](./assets/a.svg)',
    "",
    '<img alt="Long" src="./assets/a.svg.png" srcset="./assets/a.svg 1x, ./assets/a.svg.png 2x">',
    "",
  ].join("\n");
  const tail = [
    "",
    "[https://example.org/](https://elsewhere.invalid/)",
    "",
    "<https://example.org/>",
    "",
    "```go",
    "func main() {}",
    "```",
    "",
  ].join("\n");
  const articleText = (body) => "---\ntitle: Guide\n---\n\n" + images + body + "\n" + tail;
  const assets = path.join(path.dirname(source), "assets");
  await mkdir(assets, { recursive: true });
  await writeFile(source, articleText("Local text"));
  await writeFile(path.join(assets, "a.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  await writeFile(path.join(assets, "a.svg.png"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS3sAAAAASUVORK5CYII=", "base64",
  ));
  // cfgb gives the site settings; the editor reads the pages' URLs and the
  // link cards from the checkout.
  await mkdir(path.join(repo, "brand"));
  await writeFile(path.join(repo, "brand/mark.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, title: "Example Blog", image: "brand/mark.svg", contentRoot: "src/content", baseUrl: "https://example.invalid",
    linkcardsDir: "src/data/linkcards", locales: { ja: { label: "日本語" } },
  });
  await mkdir(path.join(repo, "src/data/linkcards"), { recursive: true });
  await writeFile(path.join(repo, "src/data/linkcards/example.json"),
    JSON.stringify({ url: "https://example.org/", title: "Example card" }));
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  // A page written after the editor started has its URL in the next session.
  const later = "src/content/posts/2026/later/ja.md";
  await mkdir(path.join(repo, path.dirname(later)), { recursive: true });
  await writeFile(path.join(repo, later), "---\nslug: later-post\n---\n");
  const { index } = await (await fetch(server.origin + "/api/session")).json();
  assert.deepEqual(index.entries[later], { url: "/ja/posts/later-post/", media: "/media/2026/later/" });
  assert.equal(index.linkcards["https://example.org/"].title, "Example card");
  // The site image is served, as an asset only.
  const mark = "?" + new URLSearchParams({ path: "brand/mark.svg" });
  assert.equal((await fetch(server.origin + "/api/asset" + mark)).headers.get("Content-Type"), "image/svg+xml");
  assert.equal((await fetch(server.origin + "/api/file" + mark)).status, 404);
  const unauthorized = await fetch(server.origin + "/api/save", {
    method: "POST", headers: { Origin: "https://elsewhere.invalid", "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(unauthorized.status, 403);
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    // Hold the longer URL's response for the review's embedded images until
    // the shorter one is delivered. Image elements' own requests do not
    // participate in this race.
    const shortResponse = Promise.withResolvers();
    await page.route("**/api/asset?*", async (route) => {
      const asset = new URL(route.request().url()).searchParams.get("path");
      const embedded = route.request().resourceType() === "fetch";
      if (embedded && asset.endsWith("/a.svg.png")) await shortResponse.promise;
      await route.fulfill({ response: await route.fetch() });
      if (embedded && asset.endsWith("/a.svg")) shortResponse.resolve();
    });
    await page.getByRole("button", { name: /^guide/ }).click();
    await page.getByText("Local checkout", { exact: true }).waitFor();
    // The header and the tab show the blog's name and, once loaded, its image.
    assert.equal(await page.locator("#site-title").innerText(), "Example Blog");
    assert.equal(await page.title(), "Example Blog · CFGB Editor");
    await page.locator("#site-icon").waitFor();
    assert.equal(await page.locator('link[rel="icon"]').getAttribute("href"), "/api/asset" + mark);
    const [previewPage] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Preview", exact: true }).click()]);
    previewPage.on("pageerror", (error) => errors.push(error));
    assert.equal(await page.getByRole("button", { name: "Open draft PR" }).count(), 0);
    const prose = page.locator(".ProseMirror");
    const preview = previewPage.frameLocator("#preview");
    // The preview window loads images from the editor's API.
    const asset = (name) => "/api/asset?" + new URLSearchParams({ path: `src/content/posts/2026/guide/assets/${name}` });
    const long = preview.getByRole("img", { name: "Long" });
    assert.equal(await long.getAttribute("src"), asset("a.svg.png"));
    assert.equal(await long.getAttribute("srcset"), `${asset("a.svg")} 1x, ${asset("a.svg.png")} 2x`);
    await long.evaluate((image) => image.decode());
    // Code is highlighted as in the build, under the editor's CSP.
    await preview.locator(".expressive-code .ec-line span", { hasText: "func" }).waitFor();
    await prose.getByText("Example card", { exact: true }).first().waitFor();
    assert.equal(await prose.getByText("Example card", { exact: true }).count(), 1);
    await page.locator(".ProseMirror").getByText("Local text").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" edited");
    await preview.getByText("Local text edited").waitFor();
    // The review's frame, with an opaque origin, embeds them.
    await page.getByRole("button", { name: "Review changes" }).click();
    const reviewed = page.getByRole("dialog").locator(".change iframe").contentFrame().getByRole("img", { name: "Long" });
    assert.match(await reviewed.getAttribute("src"), /^data:image\/png;base64,[\w+/=]+$/);
    assert.match(await reviewed.getAttribute("srcset"), /^data:image\/svg\+xml;base64,[\w+/=]+ 1x, data:image\/png;base64,[\w+/=]+ 2x$/);
    await reviewed.evaluate((image) => image.decode());
    await page.keyboard.press("Escape");
    await writeFile(source, articleText("External edit"));
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("changed on disk", { exact: false }).waitFor();
    assert.match(await readFile(source, "utf-8"), /External edit/);
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Reloaded files from disk.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("tab", { name: "Source" }).click();
    await page.getByRole("dialog").getByText(/External edit/).waitFor();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    assert.equal(await readFile(source, "utf-8"), articleText("Local text edited"));
    // After saving, the window shows the saved image instead of the draft's.
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Add image", exact: true }).click()]);
    await chooser.setFiles({ name: "added.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"/>') });
    const added = preview.locator('img[src^="blob:"]');
    await added.waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    await preview.locator('img[src^="/api/asset?"][src*="added.svg"]').waitFor();
    assert.equal(await added.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the topic picker edits article topics and adds new topics to the topics file", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-topics-browser-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const article = "src/content/posts/2026/guide/ja.md";
  const topicsFile = "src/data/topics.yaml";
  const articleText = (topics) => "---\ntitle: Guide\n" + topics + "lead: >-\n  A lead that\n  spans lines.\n---\n\nBody\n";
  // The build reads the names 2024 and true as strings.
  const topicsText = "# Topic names\ngo:\n  ja: Go言語\n  en: Go\nprotobuf:\n  ja: プロトコルバッファ\ny2024:\n  ja: 2024\nflag:\n  ja: true\n";
  await mkdir(path.join(repo, "src/content/posts/2026/guide"), { recursive: true });
  await mkdir(path.join(repo, "src/data"), { recursive: true });
  await writeFile(path.join(repo, article), articleText("topics:\n- go\n"));
  await writeFile(path.join(repo, topicsFile), topicsText);
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", topicsFile, baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    const guide = page.getByRole("button", { name: /^guide/ });
    await guide.waitFor();
    // The topics file is not a page.
    assert.equal(await page.locator("#pages button").count(), 1);
    await guide.click();
    const topics = page.getByRole("group", { name: "Topics" });
    const chips = topics.getByRole("listitem");
    await chips.filter({ hasText: "Go言語" }).waitFor();
    const yaml = page.getByLabel("Front matter YAML");
    const menu = topics.getByLabel("Add topic");
    assert.deepEqual(await menu.locator("option").allTextContents(),
      ["Choose…", "2024 (y2024)", "true (flag)", "プロトコルバッファ (protobuf)"]);

    // Moving through the menu with the keyboard adds nothing; Add does.
    await menu.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.match(await yaml.inputValue(), /^title: Guide\ntopics:\n- go\nlead:/);
    await menu.selectOption("protobuf");
    await topics.getByRole("button", { name: "Add", exact: true }).click();
    await chips.filter({ hasText: "プロトコルバッファ" }).waitFor();
    assert.match(await yaml.inputValue(), /^title: Guide\ntopics: \[go, protobuf\]\nlead: >-\n/);
    await topics.getByRole("button", { name: "Remove Go言語" }).click();
    await chips.filter({ hasText: "Go言語" }).waitFor({ state: "detached" });
    assert.deepEqual(await chips.allTextContents(), ["プロトコルバッファ×"]);

    // An existing ID is refused inside the dialog; a new topic is added to the article.
    const dialog = page.getByRole("dialog", { name: "New topic" });
    const newTopic = async (id, names = {}) => {
      await topics.getByRole("button", { name: "New topic" }).click();
      await dialog.getByLabel("ID").fill(id);
      for (const [label, name] of Object.entries(names)) await dialog.getByLabel(label).fill(name);
      await dialog.getByRole("button", { name: "Add topic" }).click();
    };
    await newTopic("go");
    await dialog.getByRole("alert").getByText("Topic go already exists.").waitFor();
    await dialog.getByLabel("ID").fill("notes");
    await dialog.getByLabel("日本語").fill("ノート");
    await dialog.getByLabel("English").fill("Notes: misc");
    await dialog.getByRole("button", { name: "Add topic" }).click();
    await page.getByText("Added topic notes to this draft.").waitFor();
    assert.equal(await dialog.isVisible(), false);
    assert.deepEqual(await chips.allTextContents(), ["プロトコルバッファ×", "ノート×"]);
    assert.equal(await menu.locator("option", { hasText: "ノート" }).count(), 0);
    // A new topic the article no longer uses is not saved.
    await newTopic("draft", { English: "Draft" });
    await topics.getByRole("button", { name: "Remove draft" }).click();
    await chips.filter({ hasText: "draft" }).waitFor({ state: "detached" });

    // A topic missing from the file is flagged; creating it does not repeat it.
    await page.locator("#metadata summary").click();
    await yaml.fill((await yaml.inputValue()).replace("[protobuf, notes]", "[protobuf, notes, nosuch]"));
    await chips.filter({ hasText: "nosuch (not in the topics file)" }).waitFor();
    await newTopic("nosuch");
    await page.getByText("Added topic nosuch to this draft.").waitFor();
    assert.equal(await page.locator(".unlisted").count(), 0);
    assert.match(await yaml.inputValue(), /\ntopics: \[protobuf, notes, nosuch\]\n/);
    // Unreadable topics disable the picker.
    const edited = await yaml.inputValue();
    await yaml.fill(edited.replace("[protobuf, notes, nosuch]", "nope"));
    await topics.getByText("Edit the topics in the front matter YAML.").waitFor();
    assert.equal(await topics.getByRole("button", { name: "New topic" }).isDisabled(), true);
    await yaml.fill(edited);
    await chips.filter({ hasText: "ノート" }).waitFor();

    // Another edit to the topics file conflicts; after reloading, the new
    // topics are added to the changed file.
    const added = "rust:\n  ja: Rust\n";
    await writeFile(path.join(repo, topicsFile), topicsText + added);
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("changed on disk", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await page.getByText("Reloaded files from disk.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    await review.locator(".cm-changedLine").filter({ hasText: /^notes:$/ }).waitFor();
    await review.getByRole("table", { name: "Changed settings" }).getByRole("row", { name: "topics" })
      .getByRole("cell", { name: "protobuf, notes, nosuch" }).waitFor();
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    assert.equal(await readFile(path.join(repo, article), "utf-8"), articleText("topics: [protobuf, notes, nosuch]\n"));
    assert.equal(await readFile(path.join(repo, topicsFile), "utf-8"),
      topicsText + added + "notes:\n  ja: ノート\n  en: \"Notes: misc\"\nnosuch: {}\n");

    // The saved topics are listed after the editor reloads.
    await page.reload();
    await page.getByRole("button", { name: /^guide/ }).click();
    await chips.filter({ hasText: "ノート" }).waitFor();
    assert.equal(await page.locator(".unlisted").count(), 0);

    // Creating a listed-but-missing topic on an unchanged article saves only
    // the topics file.
    await writeFile(path.join(repo, article), articleText("topics: [protobuf, later]\n"));
    await page.reload();
    await page.getByRole("button", { name: /^guide/ }).click();
    await chips.filter({ hasText: "later (not in the topics file)" }).waitFor();
    await newTopic("later", { English: "Later" });
    await page.getByText("Added topic later to this draft.").waitFor();
    // The unsaved new topic keeps the browser asking before leaving.
    const asked = new Promise((resolve) => page.once("dialog", (dialog) => resolve(dialog.dismiss().then(() => dialog.type()))));
    const reloaded = page.waitForEvent("load").then(() => "reloaded without asking");
    void page.evaluate(() => location.reload()).catch(() => {});
    assert.equal(await Promise.race([asked, reloaded]), "beforeunload");
    await chips.filter({ hasText: "Later" }).waitFor();
    await page.getByRole("button", { name: "Review changes" }).click();
    await review.locator(".cm-changedLine").filter({ hasText: /^later:$/ }).waitFor();
    assert.equal(await review.locator(".change").count(), 1);
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    assert.equal(await readFile(path.join(repo, topicsFile), "utf-8"),
      topicsText + added + "notes:\n  ja: ノート\n  en: \"Notes: misc\"\nnosuch: {}\nlater:\n  en: Later\n");
    assert.equal(await readFile(path.join(repo, article), "utf-8"), articleText("topics: [protobuf, later]\n"));

    // A symlinked topics file leaves the editor working, with the picker read-only.
    await rm(path.join(repo, topicsFile));
    await writeFile(path.join(repo, "src/data/shared.yaml"), topicsText);
    await symlink("shared.yaml", path.join(repo, topicsFile));
    await page.reload();
    await page.getByRole("button", { name: /^guide/ }).click();
    await topics.getByText("The editor cannot change the topics file", { exact: false }).waitFor();
    assert.deepEqual(await chips.allTextContents(), ["protobuf×", "later×"]);
    assert.equal(await topics.getByRole("button", { name: "New topic" }).isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the settings form and the title and lead rewrite only their front matter fields", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-fields-browser-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const article = "src/content/posts/2026/guide/ja.md";
  await mkdir(path.join(repo, "src/content/posts/2026/guide"), { recursive: true });
  await writeFile(path.join(repo, article), [
    "---", "title: Guide # shown in lists", "slug: guide", "# When it first appeared", 'publishedAt: "2026-09-19T13:12:40+09:00"',
    "lead: >-", "  A lead that", "  spans lines.", "---", "", "Body text", "", "Second paragraph", "",
  ].join("\n"));
  await mkdir(path.join(repo, "src/content/posts/2025/old"), { recursive: true });
  await writeFile(path.join(repo, "src/content/posts/2025/old/en.md"), "---\ntitle: Old\n---\n\nOld text\n");
  await mkdir(path.join(repo, "src/content/home"), { recursive: true });
  await writeFile(path.join(repo, "src/content/home/ja.md"), "Home text\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    // A zone with daylight saving time, so that a date's offset can differ
    // from today's.
    const page = await editorPage(browser, { timezoneId: "America/New_York" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    // Articles by year, newest first, then the site's pages, with their languages.
    const pages = page.getByRole("navigation", { name: "Pages" });
    await pages.getByRole("button", { name: /^Home/ }).waitFor();
    assert.deepEqual(await pages.locator("summary, h2").allTextContents(), ["2026", "2025", "Site pages"]);
    assert.deepEqual(await page.locator("#pages button").evaluateAll((buttons) => buttons.map((button) =>
      [button.firstChild.textContent, button.querySelector(".languages").textContent])), [["guide", "ja"], ["old", "en"], ["Home", "ja"]]);
    await page.getByPlaceholder("Filter pages").fill("home");
    assert.deepEqual(await pages.locator("h2").allTextContents(), ["Site pages"]);
    await page.getByPlaceholder("Filter pages").fill("");

    // A page without front matter has no settings; every toolbar button
    // formats its text.
    await pages.getByRole("button", { name: /^Home/ }).click();
    await page.getByText("This page has no settings.").waitFor();
    assert.equal(await page.locator("#heading").isHidden(), true);
    const prose = page.locator(".ProseMirror");
    const formatting = page.getByRole("toolbar", { name: "Formatting" });
    for (const button of await formatting.locator("[data-format]:not([data-format=undo], [data-format=redo])").all()) {
      // A new paragraph after the first, which stays a plain paragraph.
      await prose.getByText("Home text").click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.insertText("Formatted");
      await page.keyboard.press("Shift+Home");
      const before = await prose.innerHTML();
      await button.click();
      await page.waitForFunction((html) => document.querySelector(".ProseMirror").innerHTML !== html, before, { timeout: 5000 })
        .catch(async (error) => { throw new Error(`${await button.textContent()} changed nothing: ${await prose.innerHTML()}`, { cause: error }); });
    }
    // Undo takes back the last format, and Redo makes it again.
    const last = await prose.innerHTML();
    await formatting.getByRole("button", { name: "Undo" }).click();
    await page.waitForFunction((html) => document.querySelector(".ProseMirror").innerHTML !== html, last);
    await formatting.getByRole("button", { name: "Redo" }).click();
    await page.waitForFunction((html) => document.querySelector(".ProseMirror").innerHTML === html, last);

    await page.getByRole("button", { name: /^guide/ }).click();
    await page.getByRole("button", { name: "Markdown source" }).click();
    await page.getByText("The settings are in the front matter at the top of the Markdown source.").waitFor();
    await page.getByRole("button", { name: "Markdown source" }).click();
    const title = page.getByRole("textbox", { name: "Title" });
    const lead = page.getByRole("textbox", { name: "Lead" });
    const yaml = page.getByLabel("Front matter YAML");
    assert.equal(await title.textContent(), "Guide");
    // The title is the article's heading, edited in place: it has no box
    // that could scroll, whatever the font.
    assert.deepEqual(await title.evaluate((element) => [element.tagName, getComputedStyle(element).overflowY]), ["H1", "visible"]);
    await title.focus();
    assert.notEqual(await title.evaluate((element) => getComputedStyle(element).outlineStyle), "none", "the focused title shows where typing goes");
    assert.equal(await lead.inputValue(), "A lead that spans lines.");
    assert.equal(await page.locator("#address").textContent(), "/ja/posts/guide/");
    assert.equal(await page.getByLabel("Published date and time").inputValue(), "2026-09-19T13:12:40");
    assert.equal(await page.getByLabel("Published time zone offset").inputValue(), "+09:00");

    // Emptying a field while retyping keeps its entry in place, with its comment.
    await title.fill("");
    assert.match(await yaml.inputValue(), /^title: Guide # shown in lists\n/);
    await title.fill("ガイドの読み方");
    // A picker in the middle of an edit leaves the time as it was.
    const published = page.getByLabel("Published date and time");
    await published.click({ position: { x: 12, y: 12 } });
    await page.keyboard.type("0");
    assert.equal(await published.evaluate((input) => input.validity.badInput), true);
    assert.match(await yaml.inputValue(), /\npublishedAt: "2026-09-19T13:12:40\+09:00"\n/);
    await page.keyboard.type("9");
    assert.match(await yaml.inputValue(), /\npublishedAt: "2026-09-19T13:12:40\+09:00"\n/);
    // An offset the pickers cannot show is not written.
    await page.getByLabel("Published time zone offset").fill("+0900");
    await page.getByLabel("Published time zone offset").dispatchEvent("change");
    await page.getByText("Write the time zone offset as +09:00 or Z.").waitFor();
    assert.match(await yaml.inputValue(), /\npublishedAt: "2026-09-19T13:12:40\+09:00"\n/);
    await page.getByLabel("URL slug").fill("reading-guide");
    assert.equal(await page.locator("#address").textContent(), "/ja/posts/reading-guide/");
    await lead.fill("短いリード。");
    assert.match(await page.locator("#lead-count").textContent(), /^6 characters/);
    // Without an offset, a time takes the browser's on that date.
    const zone = page.getByLabel("Published time zone offset");
    for (const [date, expected] of [["2026-01-15", "-05:00"], ["2026-09-20", "-04:00"]]) {
      await zone.fill("+09:00");
      await zone.dispatchEvent("change");
      await page.getByLabel("Published date and time").fill(`${date}T08:00`);
      assert.match(await yaml.inputValue(), new RegExp(`\npublishedAt: "${date}T08:00:00\\+09:00"\n`));
      await zone.fill("");
      await zone.dispatchEvent("change");
      assert.match(await yaml.inputValue(), new RegExp(`\npublishedAt: "${date}T08:00:00${expected}"\n`));
    }
    await zone.fill("+09:00");
    await zone.dispatchEvent("change");
    await page.getByRole("group", { name: "Updated" }).getByRole("button", { name: "Now" }).click();
    const updated = (await yaml.inputValue()).match(/\nupdatedAt: "([^"]+)"\n/)[1];
    assert.match(updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
    // Passing through a field leaves its entry alone.
    const social = page.getByLabel("Social image");
    await page.locator("#metadata").evaluate((details) => { details.open = true; });
    const beforeEmpty = await yaml.inputValue();
    await yaml.fill(beforeEmpty + 'ogImage: ""\n');
    await social.focus();
    await social.press("Tab");
    assert.match(await yaml.inputValue(), /\nogImage: ""\n/);
    await yaml.fill(beforeEmpty);
    // A field typed in and left empty removes its entry.
    await social.fill("./assets/old.png");
    assert.match(await yaml.inputValue(), /\nogImage: \.\/assets\/old\.png\n/);
    await social.fill("");
    await social.press("Tab");
    assert.doesNotMatch(await yaml.inputValue(), /ogImage/);
    await social.fill("./assets/card.png");
    // Enter confirms text composed with an input method, and is kept out of
    // the title otherwise.
    const enter = (isComposing) => title.evaluate((field, isComposing) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", isComposing, cancelable: true, bubbles: true });
      field.dispatchEvent(event);
      return event.defaultPrevented;
    }, isComposing);
    assert.equal(await enter(true), false);
    assert.equal(await enter(false), true);
    // A time the pickers cannot show disables them.
    const written = await yaml.inputValue();
    await page.locator("#metadata").evaluate((details) => { details.open = true; });
    await yaml.fill(written.replace(/\nupdatedAt: [^\n]+\n/, "\nupdatedAt: 2026-09-19\n"));
    await page.getByText("Edit updatedAt in the front matter YAML.").waitFor();
    assert.equal(await page.getByLabel("Updated date and time").isDisabled(), true);
    await yaml.fill(written);
    assert.equal(await page.getByLabel("Updated date and time").isDisabled(), false);
    const aliases = page.getByRole("group", { name: "Old URLs" });
    await aliases.getByLabel("Old URL to redirect here").fill("/ja/posts/old-guide/");
    await aliases.getByRole("button", { name: "Add" }).click();
    await aliases.getByRole("listitem").filter({ hasText: "/ja/posts/old-guide/" }).waitFor();

    await page.locator(".ProseMirror p").first().click();
    await page.getByRole("button", { name: "Quote" }).click();
    await page.locator(".ProseMirror p").filter({ hasText: "Second paragraph" }).click();
    await page.keyboard.press("Home");
    for (let n = 0; n < "Second".length; n++) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.insertText("Next");

    // A field the form cannot show is left to the YAML editor.
    const edited = await yaml.inputValue();
    await yaml.fill(edited.replace("slug: reading-guide", "slug: [a]"));
    await page.getByText("Edit slug in the front matter YAML.").waitFor();
    assert.equal(await page.getByLabel("URL slug").isDisabled(), true);
    await yaml.fill(edited);
    assert.equal(await page.getByLabel("URL slug").isDisabled(), false);

    // The review shows the changed settings and the page with its changes marked.
    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    const settings = review.getByRole("table", { name: "Changed settings" });
    await settings.waitFor();
    assert.deepEqual(await settings.getByRole("columnheader").allTextContents(), ["Setting", "Before", "After"]);
    assert.equal(await settings.getByRole("cell", { name: "Guide", exact: true }).evaluate((cell) =>
      cell.closest("table").tHead.rows[0].cells[cell.cellIndex].textContent), "Before");
    assert.deepEqual(await settings.getByRole("row", { name: "title" }).getByRole("cell").allTextContents(), ["Guide", "ガイドの読み方"]);
    assert.deepEqual(await settings.getByRole("row", { name: "updatedAt" }).getByRole("cell").allTextContents(), ["(not set)", updated]);
    const rendered = page.frameLocator(".change iframe");
    await rendered.locator("blockquote.cfgb-added").filter({ hasText: "Body text" }).waitFor();
    await rendered.locator("p.cfgb-removed").filter({ hasText: "Body text" }).waitFor();
    assert.equal(await rendered.locator("p.cfgb-changed del").textContent(), "Second");
    assert.equal(await rendered.locator("p.cfgb-changed ins").textContent(), "Next");
    await review.getByRole("tab", { name: "Source" }).click();
    await review.locator(".cm-deletedLine").filter({ hasText: "Second paragraph" }).waitFor();
    await review.locator(".cm-changedLine").filter({ hasText: "Next paragraph" }).waitFor();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saved to the local checkout.").waitFor();
    assert.equal(await readFile(path.join(repo, article), "utf-8"), [
      "---", "title: ガイドの読み方 # shown in lists", "slug: reading-guide", "# When it first appeared",
      'publishedAt: "2026-09-20T08:00:00+09:00"', `updatedAt: "${updated}"`, "lead: 短いリード。",
      "ogImage: ./assets/card.png", "aliases: [/ja/posts/old-guide/]", "---", "", "> Body text", "", "Next paragraph", "",
    ].join("\n"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the rendered review marks words, whole blocks and folds unchanged runs", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    // Serve the module and its one dependency, without the editor around it.
    await page.route("http://cfgb.test/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/") {
        return route.fulfill({ contentType: "text/html", body: '<!doctype html><script type="importmap">{"imports":{"diff":"/node_modules/diff/libesm/index.js"}}</script>' });
      }
      return route.fulfill({ contentType: "text/javascript", body: await readFile(path.join(root, pathname)) });
    });
    await page.goto("http://cfgb.test/");
    const diff = (before, after) => page.evaluate(async ([before, after]) =>
      (await import("/src/bodydiff.mjs")).bodyDiff(before, after), [before, after]);

    // Words change in place, inside inline markup and at the end of a block.
    assert.equal(await diff("<p>Hello <strong>bold</strong> world</p>", "<p>Hello <strong>very bold</strong> world</p>"),
      '<p class="cfgb-changed">Hello <strong><ins class="cfgb-ins">very </ins>bold</strong> world</p>');
    assert.equal(await diff("<p>one two three</p>", "<p>one two</p>"),
      '<p class="cfgb-changed">one two<del class="cfgb-del"> three</del></p>');
    // The page's own <del>, such as ~~strikethrough~~, is not marked as removed.
    assert.equal(await diff("<p><del>old</del> a</p>", "<p><del>old</del> b</p>"),
      '<p class="cfgb-changed"><del>old</del> <del class="cfgb-del">a</del><ins class="cfgb-ins">b</ins></p>');
    assert.deepEqual(await page.evaluate(async () => {
      const style = document.createElement("style");
      style.textContent = (await import("/src/bodydiff.mjs")).DIFF_CSS;
      const paragraph = document.createElement("p");
      paragraph.innerHTML = '<del>own</del><del class="cfgb-del">removed</del><ins>own</ins><ins class="cfgb-ins">added</ins>';
      document.body.append(style, paragraph);
      const colors = [...paragraph.children].map((element) => getComputedStyle(element).color);
      paragraph.remove();
      style.remove();
      return colors;
    }), ["rgb(0, 0, 0)", "rgb(138, 42, 18)", "rgb(0, 0, 0)", "rgb(20, 83, 45)"]);
    // Images, tables and code show their old and new versions.
    assert.equal(await diff("<pre><code>a</code></pre>", "<pre><code>b</code></pre>"),
      '<pre class="cfgb-removed"><code>a</code></pre><pre class="cfgb-added"><code>b</code></pre>');
    // A code block added above the first one leaves that one unchanged, though
    // the code-block styles move to the new first block.
    const code = (text, style = "") => `<div class="expressive-code">${style}<figure class="frame"><pre><code>${text}</code></pre></figure></div>`;
    const styles = "<style>.expressive-code{}</style>";
    assert.equal(await page.evaluate(async ([before, after]) => {
      const { bodyDiff, reviewedBlock } = await import("/src/bodydiff.mjs");
      return bodyDiff(before, after, reviewedBlock);
    }, [code("a", styles), code("b", styles) + code("a")]),
    `<div class="expressive-code cfgb-added">${styles}<figure class="frame"><pre><code>b</code></pre></figure></div>${code("a")}`);
    // A removed style sheet shows its source rather than styling the page.
    assert.equal(await diff("<style>p { color: red }</style><p>x</p>", "<p>x</p>"),
      '<pre class="cfgb-source cfgb-removed">&lt;style&gt;p { color: red }&lt;/style&gt;</pre><p>x</p>');
    // Scripts and templates, which the page does not show, show their source.
    assert.equal(await diff("<p>x</p>", "<p>x</p><script>go()</script>"),
      '<p>x</p><pre class="cfgb-source cfgb-added">&lt;script&gt;go()&lt;/script&gt;</pre>');
    assert.equal(await diff("<div><template><p>t</p></template></div><p>x</p>", "<p>x</p>"),
      '<div class="cfgb-removed"><pre class="cfgb-source">&lt;template&gt;&lt;p&gt;t&lt;/p&gt;&lt;/template&gt;</pre></div><p>x</p>');
    // Unchanged blocks next to a change are shown, longer runs folded; folded
    // style sheets still style the page.
    const paragraphs = (last) => ["a", "b", "c", "d", last].map((text) => `<p>${text}</p>`).join("");
    assert.equal(await diff(paragraphs("e"), paragraphs("f")),
      '<p class="cfgb-skip">3 unchanged blocks</p><p>d</p><p class="cfgb-changed"><del class="cfgb-del">e</del><ins class="cfgb-ins">f</ins></p>');
    const styled = (last) => "<style>p { color: red }</style>" + paragraphs(last);
    assert.equal(await diff(styled("e"), styled("f")),
      '<p class="cfgb-skip">4 unchanged blocks</p><style>p { color: red }</style><p>d</p><p class="cfgb-changed"><del class="cfgb-del">e</del><ins class="cfgb-ins">f</ins></p>');
    // Differences the caller says are not changes are ignored.
    assert.equal(await page.evaluate(async () => (await import("/src/bodydiff.mjs"))
      .bodyDiff('<svg id="old-1"></svg>', '<svg id="new-1"></svg>', (html) => html.replace("old-", "new-"))),
    '<p class="cfgb-note">The text did not change.</p>');
    // The space after a block is kept, and a change of it alone is noted.
    assert.equal(await diff("<span>one</span> <span>two</span>", "<span>one</span> <span>three</span>"),
      '<span>one</span> <span class="cfgb-changed"><del class="cfgb-del">two</del><ins class="cfgb-ins">three</ins></span>');
    assert.equal(await diff("<div></div><span>one</span> <span>two</span>", "<div></div><span>one</span><span>two</span>"),
      '<p class="cfgb-note">Only the space between blocks changed; see the source diff.</p>');
    // Text outside elements stays text.
    assert.equal(await diff("<div>box</div>\nUse &lt;br&gt;<p>a</p>", "<div>box</div>\nUse &lt;br&gt;<p>b</p>"),
      '<p class="cfgb-skip">1 unchanged block</p>\nUse &lt;br&gt;<p class="cfgb-changed"><del class="cfgb-del">a</del><ins class="cfgb-ins">b</ins></p>');
    // A new page is all added; no change says so.
    assert.equal(await diff("", "<p>new</p>"), '<p class="cfgb-added">new</p>');
    assert.equal(await diff("<p>x</p>", "<p>x</p>"), '<p class="cfgb-note">The text did not change.</p>');
    assert.equal(await diff("", ""), '<p class="cfgb-note">The text did not change.</p>');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the review notes what the rendered view cannot show", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-review-notes-browser-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const article = "src/content/posts/2026/guide/en.md";
  await mkdir(path.join(repo, path.dirname(article)), { recursive: true });
  await writeFile(path.join(repo, article), "---\ntitle: Guide\n---\n\nBody\n\n![Missing](./assets/missing.png)\n\n```mermaid\nflowchart LR\n  accTitle: Steps\n  A --> B\n```\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" }, ja: { label: "日本語" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^guide/ }).click();
    await page.locator("#metadata summary").click();
    await page.getByLabel("Front matter YAML").fill("title: Guide # shown in lists");
    // A new translation with only the body written has no front matter note.
    await page.getByRole("button", { name: "日本語 +" }).click();
    await page.locator(".ProseMirror").click();
    await page.keyboard.insertText("本文");
    await page.getByRole("button", { name: "Review changes" }).click();
    const changes = page.getByRole("dialog").locator(".change");
    await changes.filter({ hasText: "en.md" }).getByText("The front matter changed in its formatting or comments; see the source diff.").waitFor();
    // Both renderings draw the unchanged diagram alike.
    await changes.filter({ hasText: "en.md" }).locator("iframe").contentFrame().getByText("The text did not change.").waitFor();
    // An image the review could not load is reported rather than left to
    // look removed or added.
    const missing = await changes.filter({ hasText: "en.md" }).locator(".note").filter({ hasText: "missing.png" }).textContent();
    assert.equal(missing, "Could not load src/content/posts/2026/guide/assets/missing.png from the content source.");
    assert.equal(await changes.filter({ hasText: "ja.md" }).locator(".note").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the preview window follows the editor across a reload", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-preview-browser-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const [file, text] of [["home/en.md", "Home text"], ["home/ja.md", "ホーム"], ["pages/about/en.md", "About text"]]) {
    await mkdir(path.dirname(path.join(repo, "src/content", file)), { recursive: true });
    await writeFile(path.join(repo, "src/content", file), text + "\n");
  }
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" }, ja: { label: "日本語" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    // Pages in one context share session storage copies and channels.
    const context = await browser.newContext();
    const page = await editorPage(context);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    const [previewPage] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Preview", exact: true }).click()]);
    previewPage.on("pageerror", (error) => errors.push(error));
    await previewPage.getByText("Select a page in the editor.").waitFor();
    const pages = page.getByRole("navigation", { name: "Pages" });
    await pages.getByRole("button", { name: /^Home/ }).click();
    const preview = previewPage.frameLocator("#preview");
    await preview.getByText("Home text").waitFor();
    // A language the next page lacks gives way to the one edited.
    await previewPage.getByLabel("Language").selectOption({ label: "日本語" });
    await preview.getByText("ホーム").waitFor();
    await pages.getByRole("button", { name: /^About/ }).click();
    await preview.getByText("About text").waitFor();
    await pages.getByRole("button", { name: /^Home/ }).click();
    await preview.getByText("Home text").waitFor();
    assert.equal(await previewPage.getByLabel("Language").inputValue(), "");

    // A duplicated tab starts with a copy of this tab's session storage; its
    // preview is its own, and this tab keeps its window.
    const name = await page.evaluate(() => sessionStorage.getItem("cfgb-preview"));
    const duplicate = await editorPage(context);
    await duplicate.addInitScript((name) => sessionStorage.setItem("cfgb-preview", name), name);
    duplicate.on("pageerror", (error) => errors.push(error));
    await duplicate.goto(server.origin);
    const [duplicatePreview] = await Promise.all([duplicate.waitForEvent("popup"), duplicate.getByRole("button", { name: "Preview", exact: true }).click()]);
    duplicatePreview.on("pageerror", (error) => errors.push(error));
    await duplicate.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /^About/ }).click();
    await duplicatePreview.frameLocator("#preview").getByText("About text").waitFor();
    await page.bringToFront();
    await pages.getByRole("button", { name: /^About/ }).click();
    await preview.getByText("About text").waitFor();
    await pages.getByRole("button", { name: /^Home/ }).click();
    await preview.getByText("Home text").waitFor();
    // The duplicate's window still shows the duplicate's page.
    await duplicate.bringToFront();
    await duplicate.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /^About/ }).waitFor();
    assert.equal(await duplicatePreview.title(), "Preview · About");
    assert.notEqual(await duplicate.evaluate(() => sessionStorage.getItem("cfgb-preview")), name);
    await duplicate.close();

    // Reloading changed files while the window asks for a page keeps what
    // the reload read: the preview records no edits of its own.
    await page.locator(".ProseMirror").getByText("Home text").waitFor();
    await pages.getByRole("button", { name: /^About/ }).click();
    await page.locator(".ProseMirror").getByText("About text").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" mine");
    await writeFile(path.join(repo, "src/content/home/en.md"), "Home external\n");
    await writeFile(path.join(repo, "src/content/pages/about/en.md"), "About external\n");
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("changed on disk", { exact: false }).waitFor();
    await page.keyboard.press("Escape");
    await pages.getByRole("button", { name: /^Home/ }).click();
    await preview.getByText("Home text").waitFor();
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route("**/api/file?*home%2Fen.md*", async (route) => {
      held.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });
    await page.getByRole("button", { name: "Reload changed files" }).click();
    await held.promise;
    const asked = page.evaluate((name) => new Promise((resolve) => {
      const channel = new BroadcastChannel("cfgb-preview-" + name);
      channel.onmessage = ({ data }) => { if (data.type === "hello") { channel.close(); resolve(); } };
    }), name);
    await previewPage.evaluate(() => { document.getElementById("language").dispatchEvent(new Event("change")); });
    // The editor's channel, opened first, has the hello before this one.
    await asked;
    release.resolve();
    await page.getByText("Reloaded files from disk.", { exact: false }).waitFor();
    assert.equal((await page.locator(".ProseMirror").textContent()).trim(), "Home external");

    await page.reload();
    await previewPage.getByText("Select a page in the editor.").waitFor();
    await pages.getByRole("button", { name: /^About/ }).click();
    await preview.getByText("About external").waitFor();
    assert.equal(await previewPage.title(), "Preview · About");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the local editor reports why it has no site settings", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-settings-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await assert.rejects(startLocalEditor({ repo, cfgb: path.join(repo, "missing"), port: 0 }),
    /missing not found\. Install cfgb or pass --cfgb PATH\./);
  const failing = path.join(repo, "failing-cfgb");
  await writeFile(failing, "#!/usr/bin/env node\nprocess.stderr.write('cfgb.yaml not found\\n');\nprocess.exit(2);\n", { mode: 0o755 });
  await assert.rejects(startLocalEditor({ repo, cfgb: failing, port: 0 }),
    /cfgb editor-settings failed: cfgb\.yaml not found/);
  const cfgb = await fakeCfgb(repo, { schemaVersion: 2 });
  await assert.rejects(startLocalEditor({ repo, cfgb, port: 0 }), /cannot read; use the CFGB release of this editor/);
});

test("the page list folds years, shows articles newest first and the site pages last", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-page-order-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const pages = [
    "posts/2025/2025-12-01-winter", "posts/2026/2026-03-24-spring", "posts/2026/2026-09-19-autumn",
    "posts/2026/2026-06-18-summer", "posts/2025/2025-01-05-new-year", "home", "pages/about", "aside",
  ];
  for (const page of pages) {
    await mkdir(path.join(repo, "src/content", page), { recursive: true });
    await writeFile(path.join(repo, "src/content", page, "ja.md"), page.startsWith("posts/") ? "---\ntitle: T\n---\n" : "Text\n");
  }
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid", locales: { ja: { label: "日本語" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^Home/ }).waitFor();
    // Each year folds, without its year in its articles' names; only the
    // current year is open.
    const list = () => page.locator("#pages").evaluate((element) => [...element.children].flatMap((child) =>
      child.tagName === "H2" ? ["# " + child.textContent]
        : child.tagName === "DETAILS" ? [`${child.open ? "▾" : "▸"} ${child.querySelector("summary").textContent}`,
          ...[...child.querySelectorAll("button")].map((button) => button.firstChild.textContent)]
          : [child.firstChild.textContent]));
    assert.deepEqual(await list(), [
      "▾ 2026", "09-19-autumn", "06-18-summer", "03-24-spring",
      "▸ 2025", "12-01-winter", "01-05-new-year",
      "# Site pages", "About", "Home", "Side column",
    ]);
    assert.equal(await page.getByRole("button", { name: /^12-01-winter/ }).isVisible(), false);
    // A year opened stays open as the list is drawn again.
    await page.getByText("2025", { exact: true }).click();
    await page.getByRole("button", { name: /^12-01-winter/ }).click();
    await page.getByRole("button", { name: /^12-01-winter/ }).and(page.locator("[aria-current]")).waitFor();
    assert.equal(await page.locator("#pages details").nth(1).evaluate((year) => year.open), true);
    // The keyboard folds it again.
    await page.locator("#pages summary", { hasText: "2025" }).focus();
    await page.keyboard.press("Enter");
    // Filtering opens every year with a match, by the article's whole name,
    // and the years fold as before when the filter is cleared.
    await page.getByPlaceholder("Filter pages").fill("2025-01");
    await page.getByRole("button", { name: /^01-05-new-year/ }).waitFor();
    assert.deepEqual(await list(), ["▾ 2025", "01-05-new-year"]);
    await page.getByPlaceholder("Filter pages").fill("");
    await page.getByRole("button", { name: /^Home/ }).waitFor();
    assert.deepEqual((await list()).filter((item) => /^[▾▸]/.test(item)), ["▾ 2026", "▸ 2025"]);
  } finally {
    await browser.close();
  }
});

test("an image deleted from the page after adding it is neither reviewed nor saved", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-unused-image-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const directory = path.join(repo, "src/content/posts/2026/2026-09-19-autumn");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "en.md"), "---\ntitle: Autumn\n---\nText\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.getByText("Text").waitFor();
    const paste = (name, width) => prose.evaluate((target, { name, width }) => {
      const data = new DataTransfer();
      data.items.add(new File([`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="1"/>`], name, { type: "image/svg+xml" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, { name, width });
    await paste("deleted.svg", 2);
    await page.getByText("Added deleted.svg to this draft.").waitFor();
    await prose.locator("img[src^=\"blob:\"]").click();
    await page.keyboard.press("Backspace");
    await prose.locator("img[src^=\"blob:\"]").waitFor({ state: "detached" });
    // The page escapes the parentheses of the name once it is edited.
    await paste("kept (1).svg", 3);
    await page.getByText("Added kept (1).svg to this draft.").waitFor();
    await prose.getByText("Text").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" edited");

    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    const images = review.locator(".change").filter({ hasText: "New image" });
    await images.first().waitFor();
    assert.deepEqual((await images.locator("h3 code").allTextContents()).map((name) => name.replace(/^.*\/[\w-]{36}-/, "")), ["kept (1).svg"]);
    assert.equal(await review.locator("#review-summary").textContent(), "1 language, 1 image");
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await review.waitFor({ state: "hidden" });
    const saved = await readdir(path.join(directory, "assets"));
    assert.deepEqual(saved.map((name) => name.slice(37)), ["kept (1).svg"]);
    const markdown = await readFile(path.join(directory, "en.md"), "utf8");
    assert.match(markdown, /Text edited\n+!\[\]\(<?\.\/assets\/[^\n]+\)\n$/);
    assert.ok(markdown.includes(saved[0].slice(0, 36)), markdown);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the rich-text editor links, inserts blocks, finds and replaces, and captions and resizes images", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-rich-text-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const posts = path.join(repo, "src/content/posts/2026");
  const article = path.join(posts, "2026-09-19-autumn/en.md");
  await mkdir(path.dirname(article), { recursive: true });
  await mkdir(path.join(posts, "2026-09-20-winter"), { recursive: true });
  await writeFile(article, "---\ntitle: Autumn\n---\nLeaves fall in autumn. Leaves are red.\n\n```go\nfmt.Println(\"hi\")\n```\n\nThe end.\n");
  await writeFile(path.join(posts, "2026-09-20-winter/en.md"), "---\ntitle: Winter\nslug: winter\n---\nSnow.\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.getByText("The end.").waitFor();
    // Words of the text and the code, each block apart.
    await page.getByText("10 words").waitFor();

    // The handle beside a block inserts a block below it.
    const end = await prose.getByText("The end.").boundingBox();
    await page.mouse.move(end.x + 40, end.y + end.height / 2, { steps: 5 });
    const insert = page.getByRole("button", { name: "Insert a block below" });
    await page.waitForFunction(({ top, bottom }) => {
      const handle = document.querySelector(".block-handle[data-show=true]")?.getBoundingClientRect();
      return handle && handle.top < bottom && handle.bottom > top;
    }, { top: end.y, bottom: end.y + end.height });
    await insert.click();
    await page.keyboard.type("div");
    await page.keyboard.press("Enter");
    await prose.locator("hr").waitFor();

    // Ctrl+K links the selected word, suggesting the site's other articles.
    // Select a text in the editor, as the reader would by dragging over it.
    const select = async (text) => {
      const box = await prose.evaluate((root, text) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const at = walker.currentNode.data.indexOf(text);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(walker.currentNode, at);
          range.setEnd(walker.currentNode, at + text.length);
          const { left, right, top, height } = range.getBoundingClientRect();
          return { left, right, y: top + height / 2 };
        }
        throw new Error(`No text ${text}`);
      }, text);
      // Press inside the first character and release inside the last one,
      // each before and past its middle.
      await page.mouse.move(box.left + 1, box.y);
      await page.mouse.down();
      await page.mouse.move(box.right - 1, box.y, { steps: 5 });
      await page.mouse.up();
    };
    await select("Leaves");
    const bubble = page.getByRole("toolbar", { name: "Selected text" });
    await bubble.getByRole("button", { name: "Bold" }).waitFor();
    await page.keyboard.press("Control+k");
    const linkForm = page.getByRole("form", { name: "Link" });
    const address = linkForm.getByLabel("Link to");
    await address.waitFor();
    assert.deepEqual(await page.locator("#link-pages option").evaluateAll((options) => options.map(({ value, label }) => [value, label])),
      [["../2026-09-20-winter/en.md", "/en/posts/winter/"]]);
    await address.fill("../2026-09-20-winter/en.md");
    await address.press("Enter");
    await prose.getByRole("link", { name: "Leaves" }).waitFor();
    // At the link, the bubble shows its address.
    await prose.getByRole("link", { name: "Leaves" }).click();
    await bubble.getByText("../2026-09-20-winter/en.md").waitFor();
    // Pasting an address over selected text links it.
    await select("red");
    // The editor reads the selection before the paste.
    await bubble.getByRole("button", { name: "Link" }).waitFor();
    await prose.evaluate((target) => {
      const data = new DataTransfer();
      data.setData("text/plain", "https://example.org/red");
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await prose.getByRole("link", { name: "red" }).waitFor();

    // A code block's language is a field above it.
    const language = prose.getByRole("combobox", { name: "Code language" });
    assert.equal(await language.inputValue(), "go");
    assert.equal(await page.locator("#code-languages option[value=python]").count(), 1);
    await language.fill("python");
    await language.press("Enter");
    // The block is drawn again with its new language.
    await page.waitForFunction(() => document.querySelector(".code-language").value === "python" &&
      document.activeElement === document.querySelector(".ProseMirror"));

    // The slash menu inserts a block in an empty paragraph.
    await prose.getByText("The end.").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" Run ");
    await page.keyboard.type("`make`");
    await prose.locator("code", { hasText: "make" }).waitFor();
    await page.keyboard.press("Enter");
    await page.keyboard.type("/warn");
    const menu = page.getByRole("listbox", { name: "Insert" });
    assert.deepEqual(await menu.getByRole("option").allTextContents(), ["Warning alert"]);
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("Careful.");
    await prose.locator("blockquote.alert-warning", { hasText: "Careful." }).waitFor();
    await prose.getByText("The end.").click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.type("/tab");
    await page.keyboard.press("Enter");
    const tableTools = page.getByRole("toolbar", { name: "Table" });
    await tableTools.waitFor();
    await page.keyboard.insertText("Name");
    await tableTools.getByRole("button", { name: "Column right" }).click();
    await tableTools.getByRole("button", { name: "Align center" }).click();
    await page.keyboard.press("Tab");
    await page.keyboard.insertText("Value");

    // Find and replace highlights every match and replaces them.
    await page.keyboard.press("Control+f");
    const find = page.getByRole("search", { name: "Find and replace" });
    await find.getByLabel("Find", { exact: true }).fill("leaves");
    await find.getByText("2 found").waitFor();
    assert.equal(await prose.locator(".find-match").count(), 2);
    await find.getByLabel("Find", { exact: true }).press("Enter");
    await find.getByText("1 of 2").waitFor();
    await find.getByLabel("Replace with").fill("Trees");
    await find.getByRole("button", { name: "Replace all" }).click();
    await find.getByText("Replaced 2").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await find.isVisible(), false);
    assert.equal(await prose.locator(".find-match").count(), 0);

    // A pasted image goes after the cursor's paragraph. Its panel sets its
    // alt text and caption and resizes it. The page escapes the parentheses
    // in the name of the image's file.
    await prose.getByText("fall in autumn").click();
    await prose.evaluate(async (target) => {
      const canvas = new OffscreenCanvas(40, 20);
      canvas.getContext("2d").fillRect(0, 0, 40, 20);
      const data = new DataTransfer();
      data.items.add(new File([await canvas.convertToBlob({ type: "image/png" })], "photo (1).png", { type: "image/png" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    const image = prose.locator("img[src^='blob:']");
    await image.click();
    const panel = page.getByRole("group", { name: "Image" });
    await panel.getByText("of 40 × 20 px").waitFor();
    await panel.getByLabel("Alt text").fill("A dark box");
    await panel.getByLabel("Alt text").press("Tab");
    await panel.getByLabel("Caption").fill("The box");
    await panel.getByLabel("Caption").press("Tab");
    await prose.locator("p.figure .caption", { hasText: "The box" }).waitFor();
    await panel.getByLabel("Width").fill("20");
    await panel.getByRole("button", { name: "Resize" }).click();
    await panel.getByText("of 20 × 10 px").waitFor();
    await page.getByText("Resized photo (1).png to 20 pixels wide.").waitFor();

    // The Markdown source counts the same text, and has its own find.
    const length = await page.locator("#body-count").textContent();
    await page.getByRole("button", { name: "Markdown source" }).click();
    const source = page.locator(".cm-content");
    await source.waitFor();
    assert.equal(await page.locator("#body-count").textContent(), length);
    await source.click();
    await page.keyboard.press("Control+f");
    await find.getByLabel("Find", { exact: true }).fill("Trees");
    await find.getByText("2 found").waitFor();
    await find.getByLabel("Find", { exact: true }).press("Enter");
    await find.getByText("1 of 2").waitFor();
    await find.getByLabel("Replace with").fill("Woods");
    await find.getByRole("button", { name: "Replace all" }).click();
    await find.getByText("Replaced 2").waitFor();
    await page.keyboard.press("Escape");
    // An image added with the cursor in the front matter goes at the end.
    await source.press("Control+Home");
    await source.evaluate((target) => {
      const data = new DataTransfer();
      data.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], "dot.svg", { type: "image/svg+xml" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.getByText("Added dot.svg to this draft.").waitFor();

    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    assert.equal(await review.locator("#review-summary").textContent(), "1 language, 2 images");
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await review.waitFor({ state: "hidden" });
    const files = await readdir(path.join(path.dirname(article), "assets"));
    const saved = files.find((name) => name.endsWith("photo (1).png"));
    const dot = files.find((name) => name.endsWith("dot.svg"));
    assert.equal(files.length, 2);
    assert.match(saved, /^[\w-]{36}-photo \(1\)\.png$/);
    const png = await readFile(path.join(path.dirname(article), "assets", saved));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [20, 10]);
    assert.equal(await readFile(article, "utf8"), [
      "---", "title: Autumn", "---",
      "[Woods](../2026-09-20-winter/en.md) fall in autumn. Woods are [red](https://example.org/red).",
      "",
      `![A dark box](./assets/${saved.replaceAll(" ", "%20").replace(/[()]/g, "\\$&")} "The box")`,
      "",
      "```python", 'fmt.Println("hi")', "```",
      "",
      "| Name | Value |    |    |", "| :--: | :---- | :- | :- |", "|      |       |    |    |", "|      |       |    |    |",
      "",
      "The end. Run `make`",
      "",
      "> [!WARNING]", ">", "> Careful.",
      "",
      "***",
      "",
      `![](<./assets/${dot}>)`,
      "",
    ].join("\n"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

// A PNG image of a size, filled with black.
function png(width, height) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  const rows = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("the rich-text editor leaves the rest of the page as it is when adding blocks and images", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-rich-text-places-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const posts = path.join(repo, "src/content/posts/2026");
  const article = path.join(posts, "2026-09-19-autumn/en.md");
  await mkdir(path.join(path.dirname(article), "assets"), { recursive: true });
  await writeFile(path.join(path.dirname(article), "assets/a.png"), png(8, 4));
  await writeFile(path.join(path.dirname(article), "assets/b.png"), png(6, 4));
  await writeFile(path.join(path.dirname(article), "assets/tall.png"), png(300, 3000));
  await writeFile(article, [
    "---", "title: Autumn", "---",
    "Intro.", "", "![A](./assets/a.png)", "", "![B](./assets/b.png)", "",
    "Keep these words here.", "",
    "- first", "- second", "",
    "| Name |", "| ---- |", "| Cell |", "",
    "```", "alpha", "", "beta", "```", "",
    "![Tall](./assets/tall.png)", "",
    "## Head", "After head.", "",
  ].join("\n"));
  // Pages that a relative Markdown link does not reach.
  await mkdir(path.join(repo, "src/content/home"), { recursive: true });
  await writeFile(path.join(repo, "src/content/home/en.md"), "Home.\n");
  await mkdir(path.join(repo, "src/content/pages/about"), { recursive: true });
  await writeFile(path.join(repo, "src/content/pages/about/en.md"), "About.\n");
  // Folder names with characters that a link's URL escapes.
  for (const [folder, slug] of [["2026-09-20-50%off", "sale"], ["2026-09-21-c#notes", "notes"]]) {
    await mkdir(path.join(posts, folder), { recursive: true });
    await writeFile(path.join(posts, folder, "en.md"), `---\ntitle: Other\nslug: ${slug}\n---\nText.\n`);
  }
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.getByText("Keep these words here.").waitFor();
    const menu = page.getByRole("listbox", { name: "Insert" });

    // Link suggestions are the articles, escaping the characters that end a
    // URL's path.
    await prose.getByText("Intro.").click();
    await page.keyboard.press("Control+k");
    const linkForm = page.getByRole("form", { name: "Link" });
    await linkForm.waitFor();
    assert.deepEqual(await page.locator("#link-pages option").evaluateAll((options) => options.map(({ value }) => value)),
      ["../2026-09-20-50%25off/en.md", "../2026-09-21-c%23notes/en.md"]);
    await page.keyboard.press("Escape");
    await linkForm.waitFor({ state: "hidden" });
    // An edit to the page closes the link editor, whose text it moves.
    await page.keyboard.press("Control+k");
    await linkForm.waitFor();
    await prose.getByText("Intro.").click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("x");
    await linkForm.waitFor({ state: "hidden" });
    await page.keyboard.press("Backspace");

    // A slash after an image in its paragraph is text, not the slash menu.
    const imageA = prose.locator("img[alt=A]");
    await imageA.click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("/");
    assert.equal(await menu.isVisible(), false);
    await page.keyboard.press("Backspace");
    assert.equal(await prose.locator(".image-node img").count(), 3);

    // + beside a list item adds an item below it.
    const first = await prose.getByText("first").boundingBox();
    await page.mouse.move(first.x + 20, first.y + first.height / 2, { steps: 5 });
    await page.waitForFunction(({ top, bottom }) => {
      const handle = document.querySelector(".block-handle[data-show=true]")?.getBoundingClientRect();
      return handle && handle.top < bottom && handle.bottom > top;
    }, { top: first.y, bottom: first.y + first.height });
    await page.getByRole("button", { name: "Insert a block below" }).click();
    await menu.waitFor();
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText("middle");
    assert.deepEqual(await prose.locator("ul > li").allTextContents(), ["first", "middle", "second"]);

    // An image dropped on a table cell goes into the cell, leaving the
    // selected text elsewhere.
    await prose.getByText("Keep these words here.").click();
    await prose.evaluate((root) => {
      const text = [...root.querySelectorAll("p")].find((p) => p.textContent.startsWith("Keep")).firstChild;
      getSelection().setBaseAndExtent(text, 5, text, 16);
    });
    await prose.locator("td", { hasText: "Cell" }).scrollIntoViewIfNeeded();
    const cell = await prose.locator("td", { hasText: "Cell" }).boundingBox();
    await prose.evaluate((target, { x, y }) => {
      const data = new DataTransfer();
      data.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], "cell.svg", { type: "image/svg+xml" }));
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    }, { x: cell.x + cell.width - 2, y: cell.y + cell.height / 2 });
    await page.getByText("Added cell.svg to this draft.").waitFor();
    await prose.locator("td .image-node img").waitFor();
    await prose.getByText("Keep these words here.").waitFor();

    // Edits made while an image is resized move it, and the new file goes to
    // the same image.
    const held = Promise.withResolvers();
    const requested = Promise.withResolvers();
    await page.route((url) => url.pathname === "/api/asset" && url.searchParams.get("path")?.endsWith("/a.png"), async (route) => {
      requested.resolve();
      await held.promise;
      await route.continue();
    });
    await imageA.click();
    const panel = page.getByRole("group", { name: "Image" });
    await panel.getByText("of 8 × 4 px").waitFor();
    await panel.getByLabel("Width").fill("4");
    await panel.getByRole("button", { name: "Resize" }).click();
    await requested.promise;
    // The panel takes no other change of a file until this one is done.
    assert.equal(await panel.getByRole("button", { name: "Resize" }).isDisabled(), true);
    assert.equal(await panel.getByRole("button", { name: "Replace…" }).isDisabled(), true);
    await prose.getByText("Intro.").click();
    await page.keyboard.press("End");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
    held.resolve();
    await page.getByText("Resized a.png to 4 pixels wide.").waitFor();
    assert.match(await imageA.getAttribute("src"), /^blob:/);
    assert.doesNotMatch(await prose.locator("img[alt=B]").getAttribute("src"), /^blob:/);

    // Find counts matches as the text changes, and Replace changes only the
    // match it selected.
    await page.keyboard.press("Control+f");
    const find = page.getByRole("search", { name: "Find and replace" });
    await find.getByLabel("Find", { exact: true }).fill("Winter");
    await find.getByText("No results").waitFor();
    await prose.getByText("Keep these words here.").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" Winter Winter");
    await find.getByText("2 found").waitFor();
    await find.getByLabel("Find", { exact: true }).press("Enter");
    await find.getByText("1 of 2").waitFor();
    await prose.getByText("first").click();
    await find.getByLabel("Replace with").fill("Summer");
    await find.getByRole("button", { name: "Replace", exact: true }).click();
    await find.getByText("1 of 2").waitFor();
    await prose.getByText("Keep these words here. Winter Winter").waitFor();
    await find.getByRole("button", { name: "Replace", exact: true }).click();
    await prose.getByText("Keep these words here. Summer Winter").waitFor();
    await page.keyboard.press("Escape");

    // The panel of an image taller than the window stays in the window.
    // Resizing keeps the alt text typed just before it.
    await prose.locator("img[alt=Tall]").click();
    const box = await panel.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, JSON.stringify(box));
    await panel.getByLabel("Width").fill("30");
    await panel.getByLabel("Alt text").fill("Tall image");
    // A caption typed while the resize runs stays in its field.
    const heldTall = Promise.withResolvers();
    const requestedTall = Promise.withResolvers();
    await page.route((url) => url.pathname === "/api/asset" && url.searchParams.get("path")?.endsWith("/tall.png"), async (route) => {
      requestedTall.resolve();
      await heldTall.promise;
      await route.continue();
    });
    await panel.getByRole("button", { name: "Resize" }).click();
    await requestedTall.promise;
    await panel.getByLabel("Caption").fill("Pending");
    heldTall.resolve();
    await page.getByText("Resized tall.png to 30 pixels wide.").waitFor();
    await prose.locator("img[alt='Tall image']").waitFor();
    assert.equal(await panel.getByLabel("Caption").inputValue(), "Pending");
    await panel.getByLabel("Caption").press("Tab");
    await prose.locator(".image-node .caption", { hasText: "Pending" }).waitFor();
    await page.keyboard.press("Escape");
    await prose.getByText("first").click();
    await panel.waitFor({ state: "hidden" });

    // A resize that finishes after another page opened changes neither page.
    const heldB = Promise.withResolvers();
    const requestedB = Promise.withResolvers();
    await prose.locator("img[alt=B]").click();
    await panel.getByText("of 6 × 4 px").waitFor();
    await page.route((url) => url.pathname === "/api/asset" && url.searchParams.get("path")?.endsWith("/b.png"), async (route) => {
      requestedB.resolve();
      await heldB.promise;
      await route.continue();
    });
    await panel.getByLabel("Width").fill("3");
    await panel.getByRole("button", { name: "Resize" }).click();
    await requestedB.promise;
    await page.getByRole("button", { name: /^09-21-c#notes/ }).click();
    await prose.getByText("Text.").waitFor();
    heldB.resolve();
    await page.getByText("Another page opened before the image's new file was ready.").waitFor();
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    await prose.getByText("Keep these words here.").waitFor();
    assert.doesNotMatch(await prose.locator("img[alt=B]").getAttribute("src"), /^blob:/);

    // In the Markdown source, an image goes after the code block at the
    // cursor, or after the paragraph where it was dropped.
    await page.getByRole("button", { name: "Markdown source" }).click();
    const source = page.locator(".cm-content");
    await source.locator(".cm-line", { hasText: /^alpha$/ }).click();
    const svg = (name) => ({ name, text: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' });
    await source.evaluate((target, { name, text }) => {
      const data = new DataTransfer();
      data.items.add(new File([text], name, { type: "image/svg+xml" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, svg("code.svg"));
    await page.getByText("Added code.svg to this draft.").waitFor();
    const keep = await source.locator(".cm-line", { hasText: /^Keep/ }).boundingBox();
    await source.evaluate((target, { name, text, x, y }) => {
      const data = new DataTransfer();
      data.items.add(new File([text], name, { type: "image/svg+xml" }));
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    }, { ...svg("keep.svg"), x: keep.x + 10, y: keep.y + keep.height / 2 });
    await page.getByText("Added keep.svg to this draft.").waitFor();
    // An image after a heading parts it from the next paragraph.
    await source.locator(".cm-line", { hasText: /^## Head$/ }).click();
    await source.evaluate((target, { name, text }) => {
      const data = new DataTransfer();
      data.items.add(new File([text], name, { type: "image/svg+xml" }));
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, svg("head.svg"));
    await page.getByText("Added head.svg to this draft.").waitFor();

    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    assert.equal(await review.locator("#review-summary").textContent(), "1 language, 6 images");
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await review.waitFor({ state: "hidden" });
    const files = await readdir(path.join(path.dirname(article), "assets"));
    const resized = files.find((name) => name.endsWith("-a.png"));
    const named = (suffix) => files.find((name) => name.endsWith(suffix));
    const cellText = `Cell![](./assets/${named("-cell.svg")})`;
    assert.equal(await readFile(article, "utf8"), [
      "---", "title: Autumn", "---",
      "Int", "", `![A](./assets/${resized})`, "", "![B](./assets/b.png)", "",
      "Keep these words here. Summer Winter", "", `![](<./assets/${named("-keep.svg")}>)`, "",
      "- first", "- middle", "- second", "",
      `| ${"Name".padEnd(cellText.length)} |`, `| ${"-".repeat(cellText.length)} |`, `| ${cellText} |`, "",
      "```", "alpha", "", "beta", "```", "", `![](<./assets/${named("-code.svg")}>)`, "",
      `![Tall image](./assets/${named("-tall.png")} "Pending")`, "",
      "## Head", "", `![](<./assets/${named("-head.svg")}>)`, "", "After head.", "",
    ].join("\n"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("New article starts an article in a folder named after today and saves it", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-new-article-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, "src/content/posts/2026/2026-09-19-autumn"), { recursive: true });
  await writeFile(path.join(repo, "src/content/posts/2026/2026-09-19-autumn/en.md"), "---\ntitle: Autumn\n---\nText\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { en: { label: "English" }, ja: { label: "日本語" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser, { timezoneId: "Asia/Tokyo" });
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    await page.getByRole("textbox", { name: "Title" }).waitFor();
    // Without Workers AI, the editor offers no writing aids.
    assert.equal(await page.getByRole("button", { name: "Suggest a lead" }).isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "Check Markdown" }).isVisible(), false);
    assert.equal(await page.locator("#translate").isVisible(), false);
    const lead = await fetch(server.origin + "/api/lead", {
      method: "POST", headers: { Origin: server.origin, "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(lead.status, 404);
    assert.deepEqual(await lead.json(), { error: "Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to use Workers AI." });
    await page.getByRole("button", { name: "+ New article" }).click();
    const dialog = page.getByRole("dialog", { name: "New article" });
    const folder = dialog.getByRole("textbox", { name: "Folder" });
    // The folder starts with today's date in UTC, and the language is the
    // one being edited.
    assert.equal(await folder.inputValue(), "2026-12-15-");
    assert.equal(await dialog.getByRole("combobox", { name: "Language" }).inputValue(), "en");
    await folder.fill("2026-09-19-autumn");
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByText("src/content/posts/2026/2026-09-19-autumn already exists.").waitFor();
    await folder.fill("a/b");
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByText("a/b cannot be an article folder.").waitFor();
    await folder.fill("2026-12-15-hello");
    await dialog.getByRole("combobox", { name: "Language" }).selectOption("ja");
    assert.equal(await dialog.locator("#article-path").textContent(), "Creates src/content/posts/2026/2026-12-15-hello/ja.md");
    await dialog.getByRole("button", { name: "Create" }).click();

    // The article opens with its slug and publication time set, and is listed
    // under its year with the language being written.
    const title = page.getByRole("textbox", { name: "Title" });
    await page.waitForFunction(() => document.activeElement?.id === "title-field");
    assert.equal(await dialog.isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "日本語 +" }).getAttribute("aria-current"), "true");
    const listed = page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /^12-15-hello/ });
    assert.equal(await listed.getAttribute("aria-current"), "true");
    assert.equal(await listed.locator(".languages").textContent(), "ja");
    assert.equal(await page.getByLabel("URL slug").inputValue(), "hello");
    assert.match(await page.getByLabel("Published date and time").inputValue(), /^2026-12-15T18:00(?::\d\d)?$/);
    assert.equal(await page.getByLabel("Published time zone offset").inputValue(), "+09:00");
    await title.fill("こんにちは");
    await page.getByRole("textbox", { name: "Lead" }).fill("新しい記事です。");
    await page.locator("#milkdown .ProseMirror").click();
    await page.keyboard.type("本文。");

    await page.getByRole("button", { name: "Review changes" }).click();
    const review = page.getByRole("dialog", { name: "Review changes" });
    await review.getByRole("button", { name: "Save to checkout" }).click();
    await review.waitFor({ state: "hidden" });
    const saved = await readFile(path.join(repo, "src/content/posts/2026/2026-12-15-hello/ja.md"), "utf8");
    assert.match(saved, /^---\ntitle: こんにちは\nslug: hello\npublishedAt: "2026-12-15T18:00:\d\d\+09:00"\nlead: 新しい記事です。\n---\n本文。\n$/);
  } finally {
    await browser.close();
  }
});

test("Suggest a lead asks Workers AI in the author's voice and uses the lead only when asked", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-lead-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const posts = path.join(repo, "src/content/posts");
  const articles = {
    "2026/2026-09-19-autumn/ja.md": "---\ntitle: 秋\nlead: 秋の記事です。\n---\n秋の本文。\n",
    "2026/2026-10-01-winter/ja.md": "---\ntitle: 冬\nlead: 冬のリード。\n---\n古い冬の本文\n",
    "2026/2026-10-01-winter/en.md": "---\ntitle: Winter\nlead: An English lead.\n---\nWinter\n",
    "2026/2026-10-15-moved/ja.md": "---\ntitle: 移動\nlead: 移動したリード。\n---\n移動\n",
    "2026/2026-11-01-untitled/ja.md": "---\ntitle: 無題\n---\nリードなし\n",
    "2025/2025-05-01-spring/ja.md": "---\ntitle: 春\nlead: 春のリード。\n---\n春\n",
  };
  for (const [name, text] of Object.entries(articles)) {
    await mkdir(path.join(posts, path.dirname(name)), { recursive: true });
    await writeFile(path.join(posts, name), text);
  }
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
  });
  // The model fails once, then suggests one lead after another.
  const calls = [];
  const answers = [new Error("3046: Request timeout"), " 提案その一。 ", "提案その二。", "提案その三。", "提案その四。"];
  const ai = { run: async (model, input) => {
    calls.push({ model, input });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { choices: [{ message: { content: answer }, finish_reason: "stop" }] };
  } };
  const server = await startLocalEditor({ repo, cfgb, port: 0, ai });
  t.after(() => server.close());
  // Only the editor's own JSON requests reach the model.
  const foreign = await fetch(server.origin + "/api/lead", {
    method: "POST", headers: { Origin: server.origin, "Content-Type": "text/plain" }, body: "{}",
  });
  assert.equal(foreign.status, 403);
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    await page.getByRole("textbox", { name: "Title" }).waitFor();
    // An article moved away after the page list loaded is one example fewer.
    await rm(path.join(posts, "2026/2026-10-15-moved"), { recursive: true });
    const suggest = page.getByRole("button", { name: "Suggest a lead" });
    await suggest.click();
    await page.locator("#status").getByText("Workers AI could not suggest a lead: 3046: Request timeout").waitFor();
    assert.equal(await page.locator("#lead-suggestion").isVisible(), false);

    await suggest.click();
    const box = page.locator("#lead-suggestion");
    const suggestion = page.locator("#lead-suggestion-text");
    await suggestion.getByText("提案その一。").waitFor();
    // Nothing changes until the author uses the suggestion.
    const lead = page.getByRole("textbox", { name: "Lead" });
    assert.equal(await lead.inputValue(), "秋の記事です。");
    await page.waitForFunction(() => document.activeElement?.id === "lead-use");
    const [{ model, input }] = calls.slice(-1);
    assert.equal(model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(input.reasoning_effort, "low");
    const [system, user] = input.messages.map(({ content }) => content);
    // The examples are the newest other Japanese articles' leads.
    assert.deepEqual([...system.matchAll(/<lead>(.*?)<\/lead>/g)].map(([, text]) => text), ["冬のリード。", "春のリード。"]);
    assert.match(system, /日本語 \(ja\)/);
    assert.match(system, /文体/);
    assert.equal(user, "Title: 秋\n\n<article>\n秋の本文。\n</article>");

    await page.getByRole("button", { name: "Dismiss" }).click();
    assert.equal(await box.isVisible(), false);
    assert.equal(await lead.inputValue(), "秋の記事です。");
    assert.equal(await page.locator("#yaml").inputValue(), "title: 秋\nlead: 秋の記事です。\n");

    // A suggestion can replace only a lead the form can show.
    await suggest.click();
    await suggestion.getByText("提案その二。").waitFor();
    await page.locator("#metadata summary").click();
    const yaml = page.getByLabel("Front matter YAML");
    await yaml.fill("title: 秋\nlead: [途中");
    assert.equal(await page.getByRole("button", { name: "Use it" }).isDisabled(), true);
    assert.equal(await box.isVisible(), true);
    await yaml.fill("title: 秋\nlead: 秋の記事です。\n");
    await page.getByRole("button", { name: "Try again" }).click();
    await suggestion.getByText("提案その三。").waitFor();
    await page.getByRole("button", { name: "Use it" }).click();
    assert.equal(await lead.inputValue(), "提案その三。");
    assert.equal(await box.isVisible(), false);
    assert.equal(await yaml.inputValue(), "title: 秋\nlead: 提案その三。\n");

    // Opening another page closes a suggestion, and the examples it read are
    // read again from the checkout when that page opens.
    await suggest.click();
    await suggestion.getByText("提案その四。").waitFor();
    await writeFile(path.join(posts, "2026/2026-10-01-winter/ja.md"), "---\ntitle: 冬\nlead: 冬のリード。\n---\n新しい冬の本文\n");
    await page.getByRole("button", { name: /^10-01-winter/ }).click();
    await page.locator("#milkdown .ProseMirror").getByText("新しい冬の本文").waitFor();
    assert.equal(await box.isVisible(), false);
    assert.equal(calls.length, 5);
  } finally {
    await browser.close();
  }
});

test("Check Markdown lists the model's findings, and Fix changes only the text each names", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-check-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const posts = path.join(repo, "src/content/posts");
  await mkdir(path.join(posts, "2026/2026-09-19-autumn"), { recursive: true });
  await writeFile(path.join(posts, "2026/2026-09-19-autumn/ja.md"), "---\ntitle: 秋\n---\n一行目\n\n強_調_\n\n強_調_\n\n##見出し\n");
  await writeFile(path.join(posts, "2026/2026-09-19-autumn/en.md"), "---\ntitle: Autumn\n---\nFine.\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
  });
  const calls = [];
  const answers = [new Error("3040: Capacity temporarily exceeded"), [
    // Adds two lines above the later findings. The model gives a wrong line
    // for this text, which the page has only once.
    { line: 9, problem: "Add the second line.", original: "一行目", replacement: "一行目\n\n二行目" },
    // The same text is on line 3 as well; this finding is for line 5.
    { line: 5, problem: "Underscores next to letters are not emphasis.", original: "強_調_", replacement: "強*調*" },
    { line: 7, problem: "No space after the heading marker.", original: "##見出し", replacement: "## 見出し" },
  ], [], [{ line: 1, problem: "Add a period.", original: "一行目", replacement: "一行目。" }], []];
  const ai = { run: async (model, input) => {
    calls.push(input);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { choices: [{ message: { content: JSON.stringify({ findings: answer }) }, finish_reason: "stop" }] };
  } };
  const server = await startLocalEditor({ repo, cfgb, port: 0, ai });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    await page.getByRole("textbox", { name: "Title" }).waitFor();
    const check = page.getByRole("button", { name: "Check Markdown" });
    await check.click();
    await page.locator("#status").getByText("Workers AI could not check the Markdown: 3040: Capacity temporarily exceeded").waitFor();
    assert.equal(await page.locator("#findings").isVisible(), false);

    await check.click();
    const items = page.locator("#finding-list li");
    await items.first().waitFor();
    assert.deepEqual(await items.locator("p").allTextContents(), [
      "Line 1: Add the second line.", "Line 5: Underscores next to letters are not emphasis.", "Line 7: No space after the heading marker.",
    ]);
    // The model saw the body only, with its lines numbered.
    assert.equal(calls[1].messages[1].content, "<page>\n1: 一行目\n2: \n3: 強_調_\n4: \n5: 強_調_\n6: \n7: ##見出し\n8: \n</page>");

    await items.first().getByRole("button", { name: "Fix" }).click();
    await page.locator("#status").getByText("Fixed line 1.").waitFor();
    assert.deepEqual(await items.locator("p").allTextContents(), [
      "Line 7: Underscores next to letters are not emphasis.", "Line 9: No space after the heading marker.",
    ]);
    await items.first().getByRole("button", { name: "Fix" }).click();
    await page.locator("#status").getByText("Fixed line 7.").waitFor();
    await items.first().getByRole("button", { name: "Ignore" }).click();
    await page.locator("#findings-note").getByText("Nothing is left to fix.").waitFor();
    await page.getByRole("button", { name: "Markdown source" }).click();
    await page.locator("#source .cm-content").waitFor();
    assert.deepEqual(await page.locator("#source .cm-line").allTextContents(),
      ["---", "title: 秋", "---", "一行目", "", "二行目", "", "強_調_", "", "強*調*", "", "##見出し", ""]);

    await check.click();
    await page.locator("#findings-note").getByText("No Markdown mistakes found.").waitFor();

    // The findings are for the page as checked: after an edit, Fix drops them.
    await check.click();
    await items.first().waitFor();
    await page.locator("#source .cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("追記");
    await items.first().getByRole("button", { name: "Fix" }).click();
    await page.locator("#status").getByText("The page changed after the check. Check the Markdown again.").waitFor();
    assert.equal(await page.locator("#findings").isVisible(), false);
    assert.equal(await page.locator("#source .cm-line").first().textContent(), "---");
    assert.equal(await page.locator("#source .cm-line").nth(3).textContent(), "一行目");

    // The findings belong to the page they are for.
    await check.click();
    await page.locator("#findings-note").getByText("No Markdown mistakes found.").waitFor();
    await page.getByRole("button", { name: "English" }).click();
    await page.locator("#source .cm-content").getByText("Fine.").waitFor();
    assert.equal(await page.locator("#findings").isVisible(), false);
    assert.equal(calls.length, 5);
  } finally {
    await browser.close();
  }
});

// Without the stop, the model's stream would wait for ever.
test("the local editor streams a translation as it comes and stops the model when the reader goes away", { timeout: 30000 }, async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-stream-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, "src/content/posts"), { recursive: true });
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" } },
  });
  // The model sends one piece, then waits until it is cancelled.
  const cancelled = Promise.withResolvers();
  const ai = { run: async () => new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta("<title>"))}\n\n`));
    },
    cancel: cancelled.resolve,
  }) };
  const server = await startLocalEditor({ repo, cfgb, port: 0, ai });
  t.after(() => server.close());
  const ask = (signal) => fetch(server.origin + "/api/translate", {
    method: "POST", signal,
    headers: { Origin: server.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "ja", to: "en", title: "秋", lead: "", article: "本文。", samples: [] }),
  });
  const abort = new AbortController();
  const response = await ask(abort.signal);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), '{"text":"<title>"}\n');
  abort.abort();
  await cancelled.promise;

  // A browser that goes away while the model starts stops it too.
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  ai.run = async (model, input, { signal }) => {
    started.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
    return new ReadableStream({ cancel: stopped.resolve });
  };
  const early = new AbortController();
  const asked = ask(early.signal);
  await started.promise;
  early.abort();
  await assert.rejects(asked, { name: "AbortError" });
  await stopped.promise;
});

test("Translate fills a new translation from another language in the author's voice", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-translate-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const posts = path.join(repo, "src/content/posts");
  const articles = {
    "2026/2026-09-19-autumn/ja.md": "---\ntitle: 秋\nslug: 2024\npublishedAt: \"2026-09-19T10:00:00+09:00\"\ntopics: [go]\nlead: 秋のリード。\naliases: [/ja/posts/old/]\n---\n秋の本文。\n",
    "2026/2026-08-01-summer/en.md": "---\ntitle: Summer\nlead: A summer lead.\n---\n```go\ncode\n```\n\nSummer prose.\n",
  };
  for (const [name, text] of Object.entries(articles)) {
    await mkdir(path.join(posts, path.dirname(name)), { recursive: true });
    await writeFile(path.join(posts, name), text);
  }
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid",
    locales: { ja: { label: "日本語" }, en: { label: "English" }, ko: { label: "한국어" } },
  });
  const calls = [];
  const answers = [
    events(delta("<title>Autumn</title>"), { errors: [{ message: "3046: Request timeout" }] }),
    events(delta("<title>Autumn</title>\n<lead>An autumn lead.</lead>\n"), delta("<body>\nAutumn prose.\n</body>", "stop"), "[DONE]"),
  ];
  const ai = { run: async (model, input) => {
    calls.push(input);
    return answers.shift();
  } };
  const server = await startLocalEditor({ repo, cfgb, port: 0, ai });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    await page.goto(server.origin);
    await page.getByRole("button", { name: /^09-19-autumn/ }).click();
    await page.getByRole("textbox", { name: "Title" }).waitFor();
    // An existing translation is the author's; nothing offers to replace it.
    assert.equal(await page.locator("#translate").isVisible(), false);

    // A new translation that already has text keeps it.
    await page.getByRole("button", { name: "한국어 +" }).click();
    const translate = page.getByRole("button", { name: "Translate from 日本語" });
    await translate.waitFor();
    await page.locator("#milkdown .ProseMirror").click();
    await page.keyboard.insertText("초안");
    await translate.click();
    await page.locator("#status").getByText("This translation already has text. Translate only into an empty translation.").waitFor();

    await page.getByRole("button", { name: "English +" }).click();
    await translate.click();
    await page.locator("#status").getByText("Workers AI could not translate the article: 3046: Request timeout").waitFor();
    assert.equal(await page.locator("#yaml").inputValue(), "");

    await translate.click();
    await page.locator("#status").getByText("Translated from 日本語. Read it through before you save.").waitFor();
    assert.equal(await page.getByRole("textbox", { name: "Title" }).textContent(), "Autumn");
    await page.locator("#milkdown .ProseMirror").getByText("Autumn prose.").waitFor();
    assert.match(await page.locator("#yaml").inputValue(),
      /^title: Autumn\nslug: "2024"\npublishedAt: "?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)"?\ntopics: \[go\]\nlead: An autumn lead\.\n$/);
    assert.equal(await page.locator("#translate").isVisible(), false);
    const [system, user] = calls[1].messages.map(({ content }) => content);
    assert.match(system, /from 日本語 \(ja\) to English \(en\)/);
    assert.match(system, /<sample>\nLead: A summer lead\.\n\nSummer prose\.\n<\/sample>/);
    assert.equal(user, "<title>秋</title>\n<lead>秋のリード。</lead>\n<body>\n秋の本文。\n</body>");
    assert.equal(calls.length, 2);
  } finally {
    await browser.close();
  }
});

test("slow loads show a spinner and what the editor is doing", async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), "cfgb-busy-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, "src/content/posts/2026/2026-03-24-agent"), { recursive: true });
  await writeFile(path.join(repo, "src/content/posts/2026/2026-03-24-agent/ja.md"), "---\ntitle: T\n---\n\nBody text\n");
  const cfgb = await fakeCfgb(repo, {
    schemaVersion: 1, contentRoot: "src/content", baseUrl: "https://example.invalid", locales: { ja: { label: "日本語" } },
  });
  const server = await startLocalEditor({ repo, cfgb, port: 0 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  try {
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    // Hold the editor's reads until the test lets them go.
    const held = (pattern) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      return page.route(pattern, async (route) => { await gate; await route.continue(); }).then(() => release);
    };
    const footer = page.locator("#status");
    const spinning = (locator) => locator.evaluate((element) => "busy" in element.dataset &&
      getComputedStyle(element, "::before").animationName === "busy-spin");

    let release = await held("**/api/session");
    await page.goto(server.origin);
    await page.getByText("Loading pages…").waitFor();
    assert.ok(await spinning(footer));
    release();
    await page.getByText("Select a page to edit.").waitFor();
    assert.equal(await spinning(footer), false);
    await page.unroute("**/api/session");

    release = await held("**/api/file?*");
    const button = page.getByRole("button", { name: /^03-24-agent/ });
    await button.click();
    await page.getByText("Opening 2026-03-24-agent…").waitFor();
    assert.ok(await spinning(footer));
    assert.ok(await spinning(button));
    release();
    await page.locator(".ProseMirror").getByText("Body text").waitFor();
    assert.equal(await footer.textContent(), "");
    assert.equal(await spinning(footer), false);
    assert.equal(await spinning(page.getByRole("button", { name: /^03-24-agent/ })), false);
    await page.unroute("**/api/file?*");

    // The message an action ends with stays.
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" edited");
    await page.getByRole("button", { name: "Review changes" }).click();
    release = await held("**/api/save");
    await page.getByRole("button", { name: "Save to checkout" }).click();
    await page.getByText("Saving…").waitFor();
    assert.ok(await spinning(footer));
    release();
    await page.getByText("Saved to the local checkout.").waitFor();
    await page.waitForFunction(() => !("busy" in document.getElementById("status").dataset));
    assert.equal(await footer.textContent(), "Saved to the local checkout.");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("with GitHub sign-in, the editor signs in first, keeps the edits when a sign-in ends and follows the account", async () => {
  const ja = "src/content/posts/2026/guide/ja.md";
  const en = "src/content/posts/2026/guide/en.md";
  const topics = "src/data/topics.yaml";
  const index = {
    contentRoot: "src/content", topicsFile: topics, cfgbVersion: "older", baseUrl: "https://example.invalid/",
    locales: { ja: { label: "日本語" }, en: { label: "English" } }, entries: {}, linkcards: {},
  };
  const signIns = [];
  // The GitHub account signed in, if any; the next sign-in is as next.
  let user = null;
  let next = "octocat";
  const saves = [];
  const reply = (response, status, body, headers = {}) => {
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  const signInRequired = (response) => reply(response, 401, { error: "Sign in to GitHub to continue.", signIn: true });
  const server = await createServer({
    root, mode: "checkout", server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "editor-sign-in-fixture",
      configureServer(vite) {
        vite.middlewares.use("/api", async (request, response) => {
          const url = new URL(request.url, "https://editor.invalid");
          // GitHub's sign-in, which returns at once to where it was asked to.
          if (url.pathname === "/auth/login") {
            signIns.push(url.searchParams.get("return"));
            user = next;
            response.writeHead(302, { Location: url.searchParams.get("return") }).end();
            return;
          }
          if (url.pathname === "/auth/done") {
            response.writeHead(200, { "Content-Type": "text/html" }).end(`<p>Signed in to GitHub as @${user}.</p>`);
            return;
          }
          if (!user) return signInRequired(response);
          const ok = (body) => reply(response, 200, body, { "CFGB-GitHub-User": user });
          if (url.pathname === "/session")
            return ok({
              index, base: "main", head: "a".repeat(40), branch: url.searchParams.get("draft"), drafts: [],
              files: [{ path: ja, kind: "article" }, { path: en, kind: "article" }, { path: topics, kind: "topics" }],
            });
          // The topics file and the English page ask for a sign-in.
          if (url.pathname === "/file" && [topics, en].includes(url.searchParams.get("path"))) return signInRequired(response);
          if (url.pathname === "/file") return ok({ text: "---\ntitle: 記事\n---\n\n本文\n" });
          if (url.pathname === "/save") {
            saves.push(user);
            return ok({ branch: "edit/20261215-000000-guide", head: "b".repeat(40) });
          }
          response.writeHead(404).end();
        });
      },
    }],
  });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
    const page = await editorPage(browser);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    const start = new URL("/?draft=edit/20261215-000000-guide", server.resolvedUrls.local[0]);
    await page.goto(start.href);
    // Nothing is edited yet, so the editor signs in and comes back.
    await page.getByText("@octocat", { exact: true }).waitFor();
    assert.deepEqual(signIns, ["/?draft=edit/20261215-000000-guide"]);
    assert.equal(page.url(), start.href);

    await page.getByRole("button", { name: /^guide/ }).click();
    const prose = page.locator("#milkdown .ProseMirror");
    await prose.locator("p").first().waitFor();
    // The topics file that asks for a sign-in leaves the picker read-only,
    // with a sign-in in another tab.
    await page.getByText("Sign in to GitHub to change the topics.").waitFor();
    const link = page.locator("#status").getByRole("link", { name: "Sign in to GitHub in a new tab, then try again." });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "/api/auth/login?return=%2Fapi%2Fauth%2Fdone");
    assert.equal(await link.getAttribute("target"), "_blank");
    // So does the preview of a language whose file asks for a sign-in.
    const [previewPage] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Preview", exact: true }).click()]);
    await page.locator("#status").evaluate((element) => { element.textContent = ""; });
    await previewPage.getByLabel("Language").selectOption({ label: "English" });
    await link.waitFor();
    await previewPage.close();

    // A sign-in that ends during a save leaves the page, and its edits,
    // where they are, closes the review and offers a sign-in in another tab.
    await prose.locator("p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("の追記");
    user = null;
    next = "hubot";
    await page.getByRole("button", { name: "Review changes" }).click();
    await page.getByRole("dialog").locator("#message").fill("Edit the guide");
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(page.url(), start.href);
    assert.match(await prose.textContent(), /本文の追記/);
    const [tab] = await Promise.all([page.waitForEvent("popup"), link.click()]);
    await tab.getByText("Signed in to GitHub as @hubot.").waitFor();
    await tab.close();

    // Saving again commits as the account now signed in, which the header
    // names, and the commit message is kept.
    await page.getByRole("button", { name: "Review changes" }).click();
    assert.equal(await page.getByRole("dialog").locator("#message").inputValue(), "Edit the guide");
    await page.getByRole("button", { name: "Commit to draft branch" }).click();
    await page.getByText("@hubot", { exact: true }).waitFor();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.deepEqual(saves, ["hubot"]);
    assert.equal(await page.locator("#branch").textContent(), "edit/20261215-000000-guide");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
