import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startSite, withPage } from "./fixture.mjs";

describe("static hosting below a repository path", { timeout: 180_000 }, () => {
  let site;
  before(async () => {
    site = await startSite({ basePath: "/cfgb-example", static: true, siteImage: true });
  });
  after(async () => {
    await site?.close();
  });

  test("social images and favicons load as PNGs below the hosting prefix", async () => {
    await withPage(site, {}, async (page) => {
      await page.goto(`${site.origin}/cfgb-example/en/posts/browser/`);
      const image = await page.locator('meta[property="og:image"]').getAttribute("content");
      assert.equal(await page.locator('meta[name="twitter:image"]').getAttribute("content"), image);
      assert.ok(image.startsWith("https://example.invalid/cfgb-example/og/"));
      const paths = [new URL(image).pathname];
      for (const rel of ["icon", "apple-touch-icon"]) {
        paths.push(await page.locator(`link[rel="${rel}"]`).getAttribute("href"));
      }
      const sizes = [[1200, 630], [32, 32], [180, 180]];
      for (const [index, pathname] of paths.entries()) {
        const dimensions = await page.evaluate(async (pathname) => {
          const image = new Image();
          image.src = pathname;
          await image.decode();
          return [image.naturalWidth, image.naturalHeight];
        }, pathname);
        assert.deepEqual(dimensions, sizes[index]);
      }
      // The header shows the icon before the site's name.
      const icon = page.locator(".brand .brand-icon");
      await icon.evaluate((image) => image.decode());
      const box = await icon.boundingBox();
      assert.deepEqual([box.width, box.height], [24, 24]);
      assert.equal(await page.locator(".brand").getAttribute("href"), "/cfgb-example/en/");
      assert.equal((await page.locator(".brand").textContent()).trim(), await page.locator('meta[property="og:site_name"]').getAttribute("content"));
    });
  });

  test("entry, navigation, translations and aliases work without a Worker or JavaScript", async () => {
    await withPage(site, { javaScriptEnabled: false }, async (page) => {
      await page.goto(`${site.origin}/cfgb-example/`);
      await page.waitForURL("**/cfgb-example/ja/");
      await page.locator(".language-switch summary").click();
      await page
        .locator(".language-list")
        .getByRole("link", { name: "English", exact: true })
        .click();
      await page.waitForURL("**/cfgb-example/en/");
      await page
        .getByRole("link", { name: "Browser interactions", exact: true })
        .click();
      await page.waitForURL("**/cfgb-example/en/posts/browser/");
      assert.equal(
        await page.locator('link[rel="canonical"]').getAttribute("href"),
        "https://example.invalid/cfgb-example/en/posts/browser/",
      );
      await page
        .locator(".translation")
        .getByRole("link", { name: "日本語", exact: true })
        .click();
      await page.waitForURL("**/cfgb-example/ja/posts/browser/");
      await page.goto(`${site.origin}/cfgb-example/en/posts/old-browser/`);
      await page.waitForURL("**/cfgb-example/en/posts/browser/");
      assert.ok(
        (
          await page.locator("#responsive-density").getAttribute("src")
        ).startsWith("/cfgb-example/media/"),
      );
    });
  });

  test("language dropdown supports keyboard, dismissal and narrow dark layouts", async () => {
    await withPage(
      site,
      { viewport: { width: 375, height: 812 }, colorScheme: "dark" },
      async (page) => {
        await page.goto(`${site.origin}/cfgb-example/en/posts/browser/`);
        const selector = page.locator(".language-switch");
        const summary = selector.locator("summary");
        await summary.focus();
        await page.keyboard.press("Enter");
        assert.equal(await selector.getAttribute("open"), "");
        const links = selector.getByRole("link");
        assert.deepEqual(
          await links
            .allTextContents()
            .then((values) => values.map((value) => value.trim())),
          ["日本語", "English✓", "简体中文", "한국어"],
        );
        assert.equal(
          await selector
            .locator('[aria-current="true"]')
            .getAttribute("hreflang"),
          "en",
        );
        await page.keyboard.press("Tab");
        assert.equal(
          await links
            .first()
            .evaluate((link) => link === document.activeElement),
          true,
        );
        await page.keyboard.press("Escape");
        assert.equal(await selector.getAttribute("open"), null);
        assert.equal(
          await summary.evaluate((node) => node === document.activeElement),
          true,
        );
        await summary.click();
        const box = await selector.locator(".language-list").boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 375);
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
        );
        await page.locator("h1").click();
        assert.equal(await selector.getAttribute("open"), null);
      },
    );
  });

  test("all article translations and the header's language top pages work without JavaScript", async () => {
    await withPage(site, { javaScriptEnabled: false }, async (page) => {
      for (const language of ["zh-Hans", "ko"]) {
        await page.goto(`${site.origin}/cfgb-example/en/posts/browser/`);
        assert.equal(await page.locator(".translation a").count(), 3);
        await page.locator(`.translation a[hreflang="${language}"]`).click();
        await page.waitForURL(`**/cfgb-example/${language}/posts/browser/`);
        assert.equal(await page.locator("html").getAttribute("lang"), language);
        assert.equal(
          await page.locator('link[rel="canonical"]').getAttribute("href"),
          `https://example.invalid/cfgb-example/${language}/posts/browser/`,
        );
        assert.equal(
          await page.locator('link[rel="alternate"][hreflang]').count(),
          4,
        );
      }
      await page.goto(`${site.origin}/cfgb-example/ja/posts/partial-ja/`);
      assert.equal(
        await page
          .locator('.translation a[hreflang="ko"]')
          .getAttribute("href"),
        "/cfgb-example/ko/posts/partial-ko/",
      );
      assert.equal(
        await page
          .locator(".translation")
          .textContent()
          .then((text) => text.includes("ありません")),
        false,
      );
      // Speech input users name the menu by its visible text.
      const cdp = await page.context().newCDPSession(page);
      const { root } = await cdp.send("DOM.getDocument");
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".language-switch summary" });
      const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
      assert.equal(nodes[0].name.value, "トップ 日本語");
      await page.locator(".language-switch summary").click();
      const english = page.locator('.language-list a[hreflang="en"]');
      assert.equal(await english.getAttribute("href"), "/cfgb-example/en/");
      assert.equal(await page.locator(".language-switch .language-top").textContent(), "トップ");
      await english.click();
      await page.waitForURL("**/cfgb-example/en/");
      for (const pathname of ["/cfgb-example/en/posts/browser/", "/cfgb-example/ja/posts/partial-ja/", "/cfgb-example/ja/archive/"]) {
        await page.goto(`${site.origin}${pathname}`);
        for (const language of ["ja", "en", "zh-Hans", "ko"])
          assert.equal(
            await page.locator(`.language-list a[hreflang="${language}"]`).getAttribute("href"),
            `/cfgb-example/${language}/`,
            pathname,
          );
        assert.equal(await page.locator(".language-list small").count(), 0, pathname);
      }
    });
  });

  test("new languages search native text through Pagefind", async () => {
    await withPage(site, {}, async (page) => {
      for (const [language, query, placeholder] of [
        ["zh-Hans", "语言", "搜索"],
        ["ko", "한국어", "검색어"],
      ]) {
        await page.goto(`${site.origin}/cfgb-example/${language}/search/`);
        assert.equal(
          await page.getByRole("textbox").getAttribute("placeholder"),
          placeholder,
        );
        await page.getByRole("textbox").fill(query);
        const result = page.locator(".pagefind-ui__result-link").first();
        await result.waitFor();
        assert.ok(
          (await result.getAttribute("href")).includes(
            `/${language}/posts/browser/`,
          ),
        );
      }
    });
  });

  test("search and interactive resources stay under the hosting prefix", async () => {
    await withPage(site, {}, async (page) => {
      await page.goto(`${site.origin}/cfgb-example/en/search/`);
      await page.getByRole("textbox").fill("Browserneedle");
      const result = page
        .locator(".pagefind-ui__result-link")
        .filter({ hasText: "Browser interactions" });
      await result.waitFor();
      assert.ok(
        (await result.getAttribute("href")).startsWith(
          "/cfgb-example/en/posts/browser/",
        ),
      );
      await result.click();
      await page.waitForURL("**/cfgb-example/en/posts/browser/**");
      await page.locator("pre.mermaid svg").waitFor();
      await page.getByRole("button", { name: "Theme", exact: true }).click();
      await page.getByRole("option", { name: "Dark", exact: true }).click();
      assert.equal(
        await page.locator("html").getAttribute("data-theme"),
        "dark",
      );
      assert.ok(
        await page
          .locator("#responsive-density")
          .evaluate((image) => image.complete && image.naturalWidth > 0),
      );
    });
  });

  test("feeds and sitemap metadata carry the prefix once", async () => {
    const request = await site.browser.newContext();
    try {
      for (const file of [
        "en/feed.xml",
        "sitemap-index.xml",
        "sitemap-0.xml",
        "robots.txt",
      ]) {
        const response = await request.request.get(
          `${site.origin}/cfgb-example/${file}`,
        );
        assert.equal(response.status(), 200);
        const text = await response.text();
        assert.ok(text.includes("https://example.invalid/cfgb-example/"));
        assert.equal(text.includes("/cfgb-example/cfgb-example/"), false);
        assert.equal(text.includes("https://example.invalid/en/"), false);
      }
    } finally {
      await request.close();
    }
  });
});
