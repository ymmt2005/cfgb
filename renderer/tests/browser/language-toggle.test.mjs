import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startSite, withPage } from "./fixture.mjs";

describe(
  "a language pair uses a segmented toggle",
  { timeout: 180_000 },
  () => {
    let site;
    before(async () => {
      site = await startSite({
        basePath: "/blog",
        static: true,
        enabledLanguages: ["ja", "en"],
      });
    });
    after(async () => {
      await site?.close();
    });

    for (const javaScriptEnabled of [true, false]) {
      test(`toggle switches the whole site to each language's home with JavaScript ${javaScriptEnabled}`, async () => {
        await withPage(
          site,
          { javaScriptEnabled, viewport: { width: 375, height: 812 } },
          async (page) => {
            await page.goto(`${site.origin}/blog/ja/posts/browser/`);
            assert.equal(await page.locator(".language-switch").count(), 0);
            assert.equal(await page.locator(".language-nav .language-top").textContent(), "トップ");
            const toggle = page.locator(".language-toggle");
            assert.equal(await toggle.getByRole("link").count(), 2);
            assert.equal(
              await toggle.locator('[aria-current="true"]').textContent(),
              "日本語",
            );
            const english = toggle.getByRole("link", {
              name: "English",
              exact: true,
            });
            await english.focus();
            await page.keyboard.press("Enter");
            await page.waitForURL("**/blog/en/");
            assert.equal(await page.locator(".language-nav .language-top").textContent(), "Top");
            assert.equal(
              await toggle.locator('[aria-current="true"]').textContent(),
              "English",
            );
            await toggle
              .getByRole("link", { name: "日本語", exact: true })
              .click();
            await page.waitForURL("**/blog/ja/");
            assert.equal(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
              true,
            );
          },
        );
      });
    }

    test("every page links each language to its home, with or without a translation", async () => {
      await withPage(site, { javaScriptEnabled: false }, async (page) => {
        for (const pathname of ["/blog/en/posts/diagram-error/", "/blog/en/posts/browser/", "/blog/en/archive/"]) {
          await page.goto(`${site.origin}${pathname}`);
          const toggle = page.locator(".language-toggle");
          assert.equal(await toggle.locator('a[hreflang="ja"]').getAttribute("href"), "/blog/ja/", pathname);
          assert.equal(await toggle.locator('a[hreflang="en"]').getAttribute("href"), "/blog/en/", pathname);
          assert.equal(await toggle.locator("small").count(), 0, pathname);
        }
        await page.locator('.language-toggle a[hreflang="ja"]').click();
        await page.waitForURL("**/blog/ja/");
      });
    });
  },
);
