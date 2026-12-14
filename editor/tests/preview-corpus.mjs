// The preview of every page of the example corpus against the pages that
// cfgb build makes from it. Run with CFGB_EXAMPLE set to the pinned
// cfgb-example checkout, after npm run build:local, with Go and npm 12.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "vite";
import { startLocalEditor } from "../local/server.mjs";
import { splitArticle } from "../src/source.mjs";
import { chromium } from "../../renderer/tests/browser/node_modules/playwright/index.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const example = process.env.CFGB_EXAMPLE;

const TYPES = {
  ".css": "text/css", ".gif": "image/gif", ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg",
  ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml",
  ".webp": "image/webp", ".avif": "image/avif", ".woff2": "font/woff2", ".xml": "application/xml",
};

// Serves a built site's files on a loopback port.
async function serveSite(dir) {
  const server = createHttpServer(async (request, response) => {
    let file = path.join(dir, decodeURIComponent(new URL(request.url, "http://site.invalid").pathname));
    try {
      if ((await stat(file)).isDirectory()) file = path.join(file, "index.html");
      await stat(file);
    } catch (error) {
      response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
      return;
    }
    response.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

// The element holding a page's rendered body on the site, by page kind.
const CONTAINERS = { article: "article .prose", home: ".home-intro.prose", about: "main .prose", aside: "aside.rail" };

// Runs in the browser: the body's HTML without what is expected to differ.
// The build links Expressive Code's styles and script, where the preview
// puts its styles inline; the build's image pipeline rewrites images; the
// preview draws diagrams that the site draws when it loads.
function normalizedBody(root) {
  const copy = root.cloneNode(true);
  for (const element of copy.querySelectorAll(".expressive-code > :is(link, script, style)")) element.remove();
  for (const image of copy.querySelectorAll("img")) {
    for (const { name } of [...image.attributes]) if (name !== "alt") image.removeAttribute(name);
  }
  for (const diagram of copy.querySelectorAll("pre.mermaid")) diagram.replaceChildren();
  return copy.innerHTML;
}

// Runs in the browser: the computed text and box styles of root's elements
// in document order, leaving out what normalizedBody leaves out. A diagram is
// left out too: it is drawn in the preview, and not yet on the site's page
// without its scripts.
function bodyStyles(root) {
  const properties = [
    "color", "background-color", "font-family", "font-size", "font-style", "font-weight", "line-height",
    "text-decoration-line", "text-align", "white-space", "list-style-type", "border-top-style",
    "border-top-color", "border-left-style", "border-left-color", "border-top-left-radius",
    "padding-top", "padding-left", "margin-top", "margin-bottom",
  ];
  const styles = [];
  const compared = (element) => [...element.children].filter((child) => !child.matches(".expressive-code > :is(link, script, style)"));
  const visit = (element, where) => {
    if (element.matches("pre.mermaid")) return;
    const style = getComputedStyle(element);
    styles.push([where, Object.fromEntries(properties.map((name) => [name, style.getPropertyValue(name)]))]);
    for (const [i, child] of compared(element).entries()) visit(child, `${where} > ${child.localName}:${i + 1}`);
  };
  for (const [i, child] of compared(root).entries()) visit(child, `${child.localName}:${i + 1}`);
  return styles;
}

test("the preview renders every page of the example corpus as the build does", async (t) => {
  assert.ok(example, "set CFGB_EXAMPLE to the pinned cfgb-example checkout");
  const work = await mkdtemp(path.join(tmpdir(), "cfgb-preview-corpus-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const cfgb = path.join(work, "cfgb");
  await run("go", ["build", "-o", cfgb, "./cmd/cfgb"], { cwd: path.join(root, "..") });
  const out = path.join(work, "out");
  await run(cfgb, ["build", "--static", "--out", out, "--base-url", "https://example.invalid/"], { cwd: example, maxBuffer: 64 << 20 });

  const site = await serveSite(path.join(out, "site"));
  t.after(() => site.close());
  const editor = await startLocalEditor({ repo: example, cfgb, port: 0 });
  t.after(() => editor.close());
  const vite = await createServer({
    root, mode: "checkout", logLevel: "error",
    server: { host: "127.0.0.1", port: 0, proxy: { "/api": { target: editor.origin, changeOrigin: true } } },
  });
  await vite.listen();
  t.after(() => vite.close());
  const session = await (await fetch(editor.origin + "/api/session")).json();
  const { index } = session;
  const pages = Object.entries(index.entries);
  assert.ok(pages.some(([, entry]) => !entry.kind) && ["home", "about", "aside"].every((kind) => pages.some(([, entry]) => entry.kind === kind)));

  const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  // The light and dark themes, and the reader's system theme when it is dark.
  for (const [theme, colorScheme] of [["light", "light"], ["dark", "dark"], ["", "dark"]]) {
    const options = { colorScheme, viewport: { width: 1280, height: 900 } };
    const preview = await (await browser.newContext(options)).newPage();
    const errors = [];
    preview.on("pageerror", (error) => errors.push(error));
    preview.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await preview.goto(vite.resolvedUrls.local[0] + "tests/preview.html");
    await preview.waitForFunction(() => Boolean(window.showPreview));
    // The built page as served, without its scripts, which change the page
    // after it loads; its theme is set as the site's script sets it.
    const built = await (await browser.newContext({ ...options, javaScriptEnabled: false })).newPage();

    for (const [source, entry] of pages) {
      const kind = entry.kind ?? "article";
      await t.test(`${source} (${theme || "system"} theme, ${colorScheme})`, async () => {
        const { body } = splitArticle(await readFile(path.join(example, source), "utf8"), kind === "article");
        const diagnostics = await preview.evaluate(({ body, options }) => window.showPreview(body, options),
          { body, options: { index, source, theme } });
        assert.deepEqual(diagnostics, []);
        const frame = preview.frameLocator("iframe").locator("main.prose");

        const url = kind === "aside" ? `/${path.basename(source, ".md")}/about/` : entry.url;
        await built.goto(site.origin + url);
        if (theme) await built.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        const container = built.locator(CONTAINERS[kind]);
        assert.equal(await container.count(), 1, `${url} has one ${CONTAINERS[kind]}`);

        assert.equal(await frame.evaluate(normalizedBody), await container.evaluate(normalizedBody));

        // Images load from the checkout at the size the build gives them.
        const previewImages = await frame.evaluate((main) => [...main.querySelectorAll("img")]
          .map((image) => ({ alt: image.alt, width: image.naturalWidth, height: image.naturalHeight })));
        const builtImages = await container.evaluate((element) => [...element.querySelectorAll("img")]
          .map((image) => ({ alt: image.alt, width: Number(image.getAttribute("width")), height: Number(image.getAttribute("height")) })));
        assert.deepEqual(previewImages, builtImages);
        // Diagrams are drawn.
        assert.equal(await frame.locator("pre.mermaid:not(:has(svg))").count(), 0);

        // Aside text sits in the site's side column, whose styles the preview
        // does not apply.
        if (kind !== "aside") {
          const want = await container.evaluate(bodyStyles);
          const got = await frame.evaluate(bodyStyles);
          assert.equal(got.length, want.length);
          for (const [i, [where, style]] of want.entries()) assert.deepEqual(got[i], [where, style], where);
        }
      });
    }
    assert.deepEqual(errors, []);
    await preview.context().close();
    await built.context().close();
  }
});
