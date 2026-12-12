import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Serves the Build Output that cf would upload with the Miniflare that cf
// installs, so the Worker and Static Assets router run as staged.
const [modules, output, prefix = ""] = process.argv.slice(2);
const forceWorker = process.argv.includes("--worker-first");
const browserNavigation = process.argv.includes("--browser-navigation");
// Use the Miniflare that the installed cf depends on.
const { Miniflare } = await import(pathToFileURL(createRequire(join(modules, "cf", "package.json")).resolve("miniflare")).href);
const workerDir = join(output, "workers", "default");
const assetsDir = join(workerDir, "assets");
const staged = JSON.parse(await readFile(join(workerDir, "worker.config.json"), "utf8"));
// Deployment-only settings have no local meaning.
const { workersDev, previewUrls, domains, ...config } = staged;
const bundle = join(workerDir, "bundle");
const moduleContents = {};
for (const [name, { type }] of Object.entries(config.manifest.modules)) {
  moduleContents[name] = { type, contents: await readFile(join(bundle, name), "utf8") };
}
config.manifest = { mainModule: config.manifest.mainModule, modulesRoot: bundle, modules: moduleContents };
config.assets = { ...config.assets, directory: assetsDir, hasUserWorker: true };
// Exercise delegation even when Static Assets would handle a request without
// invoking the Worker. This routing override belongs only to this test.
if (forceWorker) config.assets.runWorkerFirst = true;
// cf: false keeps the test offline: Miniflare otherwise downloads request.cf
// metadata from Cloudflare and caches it in the working directory.
const mf = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, logRequests: false, workers: [{ config }] });

try {
  const origin = (await mf.ready).origin;
  const request = (path, options = {}) => fetch(origin + prefix + path, {
    redirect: "manual", signal: AbortSignal.timeout(10000), ...options,
  });
  if (process.argv.includes("--preview-probes")) {
    const plan = JSON.parse(await readFile(process.argv[process.argv.indexOf("--preview-probes") + 1], "utf8"));
    for (const probe of plan) {
      const address = new URL(probe.path, origin);
      const response = await fetch(address, { redirect: "manual", signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, probe.status, `preview readiness ${address}`);
      if (probe.locations?.length) {
        const actual = new URL(response.headers.get("location"), address).href;
        assert(probe.locations.some(location => new URL(location, address).href === actual), `preview redirect ${address}: ${actual}`);
      } else {
        assert.equal(createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest("hex"), probe.hash, `preview asset ${address}`);
      }
    }
  }
  for (const path of prefix ? ["/", ""] : ["/"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await request(path, { method, headers: { "Accept-Language": "en" } });
      assert.equal(response.status, 302, `${method} root ${prefix + path}`);
      assert.equal(response.headers.get("location"), prefix + "/en/");
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.match(response.headers.get("vary"), /Accept-Language/);
      if (method === "HEAD") assert.equal(await response.text(), "");
    }
  }
  const locale = await request("/__locale?lang=ja&next=" + encodeURIComponent(prefix + "/ja/"));
  assert.equal(locale.status, 303);
  assert.equal(locale.headers.get("location"), prefix + "/ja/");
  assert.match(locale.headers.get("set-cookie"), /cfgb_locale=ja/);
  const remembered = await request("/", { headers: { Cookie: "cfgb_locale=ja", "Accept-Language": "en" } });
  assert.equal(remembered.headers.get("location"), prefix + "/ja/");
  const page = await request("/en/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(await page.text(), /operator edit before upload/);
  const search = await request("/pagefind/pagefind.js");
  assert.equal(search.status, 200);
  assert.match(await search.text(), /pagefind/i);
  const missingPaths = ["/en/nonexistent-page/", "/en/nonexistent-image.png"];
  const expected404 = await readFile(join(assetsDir, prefix.replace(/^\//, ""), "en", "404.html"), "utf8");
  // Node fetch derives Sec-Fetch-Mode from its mode, overwriting supplied
  // headers. Keep it for non-navigation requests only.
  for (const path of missingPaths) {
    const missing = await request(path, { mode: "cors" });
    assert.equal(missing.status, 404, `cors ${path}: missing assets must retain 404`);
    assert.equal(await missing.text(), expected404, `cors ${path}: nearest localized 404 page`);
  }
  if (browserNavigation) {
    const { chromium } = await import("../browser/node_modules/playwright/index.mjs");
    const { withPage } = await import("../browser/fixture.mjs");
    const browser = await chromium.launch({ executablePath: process.env.CFGB_TEST_CHROMIUM_EXECUTABLE || undefined });
    try {
      await withPage({ browser }, { locale: "en-US" }, async (page) => {
        const requestFailures = [];
        page.on("requestfailed", (request) => requestFailures.push(`${request.url()}: ${request.failure()?.errorText}`));
        for (const path of missingPaths) {
          const response = await page.goto(origin + prefix + path);
          assert(response, `navigation response for ${path}`);
          assert(response.request().isNavigationRequest(), `actual navigation for ${path}`);
          assert.equal(await response.request().headerValue("sec-fetch-mode"), "navigate");
          assert.equal(response.status(), 404, `navigate ${path}: missing assets must retain 404`);
          assert.equal(await response.text(), expected404, `navigate ${path}: nearest localized 404 page`);
        }
        assert.deepEqual(requestFailures, [], "navigation resource failures");
      });
    } finally {
      await browser.close();
    }
  }
  console.log(`Local Worker/Static Assets checks passed at ${prefix || "/"}; forced Worker: ${forceWorker}; browser navigation: ${browserNavigation ? "passed" : "not requested"}`);
} finally {
  await mf.dispose();
}
