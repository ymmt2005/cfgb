import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { code, diagram, startSite, withPage } from "./fixture.mjs";

let site;

describe(
  "browser APIs and progressive enhancement",
  { timeout: 180_000 },
  () => {
    before(async () => {
      site = await startSite();
    });
    after(async () => {
      await site?.close();
    });

    for (const [timezoneId, ja, en] of [
      ["Asia/Tokyo", "2026年10月1日", "1 Oct 2026"],
      ["America/Los_Angeles", "2026年9月30日", "30 Sept 2026"],
      ["Asia/Kathmandu", "2026年9月30日", "30 Sept 2026"],
    ]) {
      test(`reader dates use ${timezoneId} while archive links and machine timestamps stay fixed`, async () => {
        await withPage(site, { timezoneId }, async (page) => {
          for (const [locale, date] of [
            ["ja", ja],
            ["en", en],
          ]) {
            for (const route of [
              `/${locale}/posts/browser/`,
              `/${locale}/`,
              `/${locale}/archive/2026/10/`,
            ]) {
              await page.goto(`${site.origin}${route}`);
              const times = page.locator(
                'time[data-cfgb-date][datetime="2026-09-30T16:30:00Z"]',
              );
              await page.waitForFunction(
                ({ date, locale }) =>
                  document.querySelector(
                    `time[data-cfgb-date="${locale}"][datetime="2026-09-30T16:30:00Z"]`,
                  )?.textContent === date,
                { date, locale },
              );
              assert.ok((await times.count()) > 0);
              for (const element of await times.all()) {
                assert.equal(await element.textContent(), date);
                assert.equal(
                  await element.locator("..").getAttribute("href"),
                  `/${locale}/archive/2026/10/`,
                );
                assert.equal(
                  await element.getAttribute("datetime"),
                  "2026-09-30T16:30:00Z",
                );
              }
              if (route.includes("/posts/browser/")) {
                const json = await page
                  .locator('script[type="application/ld+json"]')
                  .textContent();
                assert.equal(
                  JSON.parse(json).datePublished,
                  "2026-09-30T16:30:00Z",
                );
              }
            }
          }
        });
      });
    }

    test("JavaScript-disabled readers keep UTC dates and the configured archive month", async () => {
      await withPage(
        site,
        { javaScriptEnabled: false, timezoneId: "Asia/Tokyo" },
        async (page) => {
          for (const [locale, date] of [
            ["ja", "2026年9月30日"],
            ["en", "30 Sept 2026"],
          ]) {
            for (const route of [`/${locale}/posts/browser/`, `/${locale}/`]) {
              await page.goto(`${site.origin}${route}`);
              const time = page
                .locator(
                  'time[data-cfgb-date][datetime="2026-09-30T16:30:00Z"]',
                )
                .first();
              assert.equal(await time.textContent(), date);
              assert.equal(
                await time.locator("..").getAttribute("href"),
                `/${locale}/archive/2026/10/`,
              );
            }
          }
        },
      );
    });

    test("the archive lists each month's articles when the month is opened, without JavaScript", async () => {
      await withPage(site, { javaScriptEnabled: false }, async (page) => {
        await page.goto(`${site.origin}/en/archive/`);
        const months = page.locator(".archive-months > li > details");
        assert.deepEqual(
          await months.locator("summary").allTextContents(),
          ["2026-10 (1)", "2026-01 (3)"],
        );
        for (const month of await months.all())
          assert.equal(await month.getAttribute("open"), null);
        const article = page.getByRole("link", { name: "Browser interactions", exact: true });
        assert.equal(await article.isVisible(), false);
        await page.getByText("2026-10 (1)", { exact: true }).click();
        await article.waitFor({ state: "visible" });
        assert.equal(await article.getAttribute("href"), "/en/posts/browser/");
        // The other month stays closed; its articles come newest first.
        assert.equal(await months.nth(1).getAttribute("open"), null);
        assert.deepEqual(
          await months.nth(1).locator("a").allTextContents(),
          ["Diagram syntax error", "Large diagram", "No headings"],
        );
      });
    });

    test("the post list narrows to the articles that have every pressed topic", async () => {
      await withPage(site, { viewport: { width: 1280, height: 900 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/`);
        const side = page.getByRole("navigation", { name: "Topics" });
        const titles = () => page.locator(".post-list > li:not([hidden]) h2").allTextContents();
        const topic = (name) => side.getByRole("button", { name: new RegExp(`^${name} \\d+$`) });
        const status = page.locator(".topic-filter-status");
        await topic("Diagrams").waitFor();
        assert.deepEqual(await side.getByRole("button").allTextContents(), ["Diagrams 2", "Interaction 1", "Layout 2", "Notes 4"]);
        assert.deepEqual(await titles(), ["Browser interactions", "Diagram syntax error", "Large diagram", "No headings"]);
        assert.equal(await status.isVisible(), false);

        await topic("Diagrams").click();
        assert.equal(await topic("Diagrams").getAttribute("aria-pressed"), "true");
        assert.deepEqual(await titles(), ["Diagram syntax error", "Large diagram"]);
        assert.equal(new URL(page.url()).search, "?topic=diagrams");
        assert.equal(await status.locator("[data-cfgb-topic-message]").textContent(), "Showing 2 of 4 posts");
        // Counts are those of the narrowed list; a topic none of it has
        // cannot be pressed.
        assert.deepEqual(await side.getByRole("button").allTextContents(), ["Diagrams 2", "Interaction 0", "Layout 1", "Notes 2"]);
        assert.equal(await topic("Interaction").isDisabled(), true);

        await topic("Layout").click();
        assert.deepEqual(await titles(), ["Large diagram"]);
        assert.equal(new URL(page.url()).search, "?topic=diagrams&topic=layout");

        // The address keeps the selection.
        await page.reload();
        await page.waitForFunction(() => document.querySelectorAll(".post-list > li:not([hidden])").length === 1);
        assert.deepEqual(await titles(), ["Large diagram"]);
        assert.equal(await topic("Layout").getAttribute("aria-pressed"), "true");

        await topic("Diagrams").click();
        assert.deepEqual(await titles(), ["Large diagram", "No headings"]);
        assert.equal(new URL(page.url()).search, "?topic=layout");
        await status.getByRole("button", { name: "Clear topics" }).click();
        assert.equal(await titles().then((list) => list.length), 4);
        assert.equal(new URL(page.url()).search, "");
        assert.equal(await status.isVisible(), false);
        // The hidden button gives the focus to the first topic, and the
        // live region stays in the page, empty.
        assert.equal(await topic("Diagrams").evaluate((element) => element === document.activeElement), true);
        const message = status.locator("[data-cfgb-topic-message]");
        assert.equal(await message.getAttribute("role"), "status");
        assert.equal(await message.evaluate((element) => element.checkVisibility()), true);
        assert.equal(await message.textContent(), "");
      });
    });

    test("a shared address with topics that no article has together can be undone from the keyboard", async () => {
      await withPage(site, { viewport: { width: 1280, height: 900 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/?topic=diagrams&topic=interaction`);
        const side = page.getByRole("navigation", { name: "Topics" });
        const message = page.locator("[data-cfgb-topic-message]");
        await page.waitForFunction(() => document.querySelector("[data-cfgb-topic-message]").textContent !== "");
        assert.equal(await message.textContent(), "Showing 0 of 4 posts");
        const interaction = side.getByRole("button", { name: /^Interaction \d+$/ });
        await interaction.focus();
        await page.keyboard.press("Enter");
        assert.equal(new URL(page.url()).search, "?topic=diagrams");
        assert.equal(await message.textContent(), "Showing 2 of 4 posts");
        // The topic just released has no article among these, but it keeps
        // the focus and can be pressed again.
        assert.equal(await interaction.textContent(), "Interaction 0");
        assert.equal(await interaction.isDisabled(), false);
        assert.equal(await interaction.evaluate((element) => element === document.activeElement), true);
      });
    });

    test("a side list of topics taller than the window scrolls by itself", async () => {
      await withPage(site, { viewport: { width: 1280, height: 260 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/`);
        const side = page.getByRole("navigation", { name: "Topics" });
        const notes = side.getByRole("button", { name: /^Notes \d+$/ });
        await notes.waitFor();
        // Down the page, the list sticks below the header and fits the
        // window; its own scrolling reaches the last topic.
        await page.evaluate(() => window.scrollTo(0, 400));
        const box = await side.evaluate((element) => ({ scroll: element.scrollHeight, client: element.clientHeight, bottom: element.getBoundingClientRect().bottom }));
        assert.ok(box.scroll > box.client, JSON.stringify(box));
        assert.ok(box.bottom <= 260, JSON.stringify(box));
        await side.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        const last = await notes.boundingBox();
        assert.ok(last.y >= 0 && last.y + last.height <= 260, JSON.stringify(last));
        assert.equal(await page.evaluate(() => window.scrollY), 400);
      });
    });

    test("a post list without topics keeps the main column's width", async () => {
      await withPage(site, { viewport: { width: 1280, height: 900 } }, async (page) => {
        await page.goto(`${site.origin}/zh-Hans/posts/`);
        await page.locator(".post-list h2").first().waitFor();
        assert.equal(await page.locator(".topic-filter, [data-cfgb-topic-message]").count(), 0);
        const main = await page.locator(".frame-main").boundingBox();
        assert.ok(main.width > 600, JSON.stringify(main));
      });
    });

    test("on narrow screens the topics are a collapsed list above the posts, opened by a shared address", async () => {
      await withPage(site, { viewport: { width: 390, height: 844 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/`);
        assert.equal(await page.getByRole("navigation", { name: "Topics" }).isVisible(), false);
        const inline = page.locator("details.topic-filter-inline");
        assert.equal(await inline.isVisible(), true);
        assert.equal(await inline.getAttribute("open"), null);
        await inline.locator("summary").click();
        await inline.getByRole("button", { name: /^Interaction \d+$/ }).click();
        assert.deepEqual(await page.locator(".post-list > li:not([hidden]) h2").allTextContents(), ["Browser interactions"]);

        // Clear topics, with the list collapsed, opens it to give the focus
        // to the first topic.
        await inline.locator("summary").click();
        assert.equal(await inline.getAttribute("open"), null);
        await page.getByRole("button", { name: "Clear topics" }).click();
        const first = inline.getByRole("button", { name: /^Diagrams \d+$/ });
        assert.equal(await inline.getAttribute("open"), "");
        assert.equal(await first.evaluate((element) => element === document.activeElement), true);
        assert.equal(await first.isVisible(), true);

        await page.goto(`${site.origin}/en/posts/?topic=layout`);
        await page.waitForFunction(() => document.querySelector("details.topic-filter-inline").open);
        assert.equal(await inline.getByRole("button", { name: /^Layout \d+$/ }).getAttribute("aria-pressed"), "true");
      });
    });

    test("without JavaScript the topics link to their pages, and the home page links to every post", async () => {
      await withPage(site, { javaScriptEnabled: false, viewport: { width: 1280, height: 900 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/`);
        const link = page.getByRole("navigation", { name: "Topics" }).getByRole("link", { name: "Diagrams 2" });
        assert.equal(await link.getAttribute("href"), "/en/topics/diagrams/");
        assert.equal(await page.locator(".post-list > li:not([hidden])").count(), 4);
        await link.click();
        await page.waitForURL(`${site.origin}/en/topics/diagrams/`);
        assert.deepEqual(await page.locator(".post-list h2").allTextContents(), ["Diagram syntax error", "Large diagram"]);

        await page.goto(`${site.origin}/en/`);
        assert.equal(await page.getByRole("link", { name: "Show all posts" }).getAttribute("href"), "/en/posts/");
        // The header no longer has a page of topics.
        assert.deepEqual(
          await page.getByRole("navigation", { name: "Site" }).getByRole("link").allTextContents(),
          ["Home", "Posts", "Archive", "Search", "About"],
        );
      });
    });

    test("small captions and topic counts have at least 4.5:1 contrast in both themes", async () => {
      for (const colorScheme of ["light", "dark"]) {
        await withPage(site, { colorScheme, viewport: { width: 1280, height: 900 } }, async (page) => {
          for (const [route, selectors] of [
            ["/en/posts/", [".topic-filter-side h2", ".topic-count"]],
            ["/en/posts/browser/", [".toc summary"]],
            ["/en/archive/2026/10/", [".kicker"]],
          ]) {
            await page.goto(`${site.origin}${route}`);
            for (const selector of selectors) {
              const ratio = await page.locator(selector).first().evaluate((element) => {
                const rgb = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
                const luminance = (value) => {
                  const [r, g, b] = rgb(value).map((channel) => {
                    const c = channel / 255;
                    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
                  });
                  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                };
                const text = luminance(getComputedStyle(element).color);
                const background = luminance(getComputedStyle(document.body).backgroundColor);
                return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
              });
              assert.ok(ratio >= 4.5, `${colorScheme} ${route} ${selector}: ${ratio.toFixed(2)}:1`);
            }
          }
        });
      }
    });

    test("aside ID namespaces preserve native popover and dialog targets without JavaScript", async () => {
      await withPage(site, { javaScriptEnabled: false }, async (page) => {
        await page.goto(`${site.origin}/en/`);
        await page
          .getByRole("button", { name: "Open aside popover", exact: true })
          .click();
        await page.waitForFunction(() =>
          document
            .querySelector("#aside-browser-popover")
            .matches(":popover-open"),
        );
        await page
          .getByRole("button", { name: "Close aside popover", exact: true })
          .click();
        await page.waitForFunction(
          () =>
            !document
              .querySelector("#aside-browser-popover")
              .matches(":popover-open"),
        );
        await page
          .getByRole("button", { name: "Open aside dialog", exact: true })
          .click();
        await page.waitForFunction(() =>
          document.querySelector("#aside-browser-dialog").matches(":modal"),
        );
        await page
          .getByRole("button", { name: "Close aside dialog", exact: true })
          .click();
        await page.waitForFunction(
          () => !document.querySelector("#aside-browser-dialog").open,
        );
      });
    });

    for (const deviceScaleFactor of [1, 2]) {
      test(`responsive images load native candidates at DPR ${deviceScaleFactor}`, async () => {
        await withPage(
          site,
          { deviceScaleFactor, viewport: { width: 1024, height: 768 } },
          async (page) => {
            await page.goto(`${site.origin}/en/posts/browser/`);
            for (const id of [
              "responsive-density",
              "responsive-width",
              "responsive-data",
            ]) {
              const image = page.locator(`#${id}`);
              await image.evaluate((el) => el.decode());
              const src = await image.evaluate((el) => el.currentSrc);
              if (id === "responsive-data" && deviceScaleFactor === 1)
                assert.ok(src.startsWith("data:image/svg+xml,"));
              else
                assert.equal(
                  src,
                  `${site.origin}/media/2026/browser/responsive-${deviceScaleFactor}.svg`,
                );
              assert.ok(await image.evaluate((el) => el.naturalWidth > 0));
            }
            const picture = page.locator("#responsive-picture");
            await picture.evaluate((el) => el.decode());
            assert.equal(
              await picture.evaluate((el) => el.currentSrc),
              `${site.origin}/media/2026/browser/responsive-1.svg`,
            );
            await page.setViewportSize({ width: 480, height: 768 });
            await page.waitForFunction(
              (expected) =>
                document.querySelector("#responsive-picture").currentSrc ===
                expected,
              `${site.origin}/media/2026/browser/responsive-2.svg`,
            );
            await picture.evaluate((el) => el.decode());
          },
        );
      });
    }

    test("saved theme paints before the interactive script loads", async () => {
      await withPage(site, { colorScheme: "light" }, async (page) => {
        await page.addInitScript(() =>
          localStorage.setItem("cfgb-theme", "dark"),
        );
        let release;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        await page.route("**/assets/site.js", async (route) => {
          await gate;
          await route.continue();
        });
        try {
          await page.goto(`${site.origin}/en/posts/browser/`, {
            waitUntil: "commit",
          });
          await page.locator(".article-title").waitFor();
          assert.equal(
            await page.locator("html").getAttribute("data-theme"),
            "dark",
          );
          assert.equal(
            await page
              .locator("html")
              .evaluate((el) => getComputedStyle(el).colorScheme),
            "dark",
          );
          assert.equal(
            await page
              .locator("html")
              .evaluate((el) => el.classList.contains("js")),
            false,
          );
        } finally {
          release();
        }
        await page.waitForFunction(() =>
          document.documentElement.classList.contains("js"),
        );
        assert.equal(
          await page.locator("html").getAttribute("data-theme"),
          "dark",
        );
      });
    });

    test("Pele rendering follows system changes and explicit themes without replacing the SVG", async () => {
      await withPage(site, { colorScheme: "light" }, async (page) => {
        await page.goto(`${site.origin}/en/posts/browser/`);
        const node = page.locator("pre.mermaid svg .pele-node rect").first();
        await node.waitFor();
        const light = await node.evaluate((el) => getComputedStyle(el).fill);
        assert.equal(
          await page.locator("pre.mermaid").getAttribute("data-source"),
          diagram,
        );
        await page.emulateMedia({ colorScheme: "dark" });
        await page.waitForFunction((light) => {
          const node = document.querySelector("pre.mermaid svg .pele-node rect");
          return node && getComputedStyle(node).fill !== light;
        }, light);
        assert.equal(
          await page
            .locator("html")
            .evaluate((el) => getComputedStyle(el).colorScheme),
          "dark",
        );
        await chooseTheme(page, "light");
        await page.waitForFunction((light) => {
          const node = document.querySelector("pre.mermaid svg .pele-node rect");
          return node && getComputedStyle(node).fill === light;
        }, light);
        const explicit = await page.locator("pre.mermaid").innerHTML();
        await page.emulateMedia({ colorScheme: "light" });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        assert.equal(await page.locator("pre.mermaid").innerHTML(), explicit);
        assert.equal(
          await page
            .locator("html")
            .evaluate((el) => getComputedStyle(el).colorScheme),
          "light",
        );
        // CSS changes update the same SVG, including rapid theme selections.
        await chooseTheme(page, "dark");
        await chooseTheme(page, "light");
        assert.equal(await node.evaluate((el) => getComputedStyle(el).fill), light);
        assert.equal(await page.locator("pre.mermaid").innerHTML(), explicit);
        assert.equal(
          await page.locator("pre.mermaid").getAttribute("data-source"),
          diagram,
        );
        assert.equal(await page.locator(".mermaid-error").count(), 0);
      });
    });

    test("invalid Mermaid keeps its source and a single error across theme changes", async () => {
      await withPage(site, {}, async (page) => {
        await page.goto(`${site.origin}/en/posts/diagram-error/`);
        const note = page.locator("pre.mermaid + .mermaid-error");
        await note.waitFor();
        assert.equal(
          await page.locator("pre.mermaid").textContent(),
          "this is not a diagram",
        );
        for (const theme of ["dark", "light"]) {
          await chooseTheme(page, theme);
          await note.waitFor();
          assert.equal(await page.locator(".mermaid-error").count(), 1);
          assert.equal(
            await page.locator("pre.mermaid").textContent(),
            "this is not a diagram",
          );
          assert.ok((await note.textContent()).length > 0);
        }
      });
    });

    test("code frames keep compact lines and palette colors without overflowing the page", async () => {
      for (const colorScheme of ["light", "dark"]) {
        for (const width of [1280, 375]) {
          await withPage(
            site,
            { colorScheme, viewport: { width, height: 900 } },
            async (page) => {
              await page.goto(`${site.origin}/en/posts/browser/`);
              const frame = page.locator(".expressive-code").first();
              assert.equal(
                await frame.locator(".title").textContent(),
                "example.js",
              );
              assert.deepEqual(
                await frame.locator(".gutter .ln").allTextContents(),
                ["1", "2"],
              );
              for (const palette of [
                "classic",
                "cyber",
                "dope",
                "forest",
                "dusk",
              ]) {
                await page
                  .locator("html")
                  .evaluate(
                    (el, palette) => (el.dataset.palette = palette),
                    palette,
                  );
                const layout = await frame.evaluate((el) => {
                  const pre = el.querySelector("pre");
                  const style = getComputedStyle(pre);
                  const color = (token) => {
                    const probe = document.createElement("span");
                    probe.style.backgroundColor = `var(${token})`;
                    el.append(probe);
                    const value = getComputedStyle(probe).backgroundColor;
                    probe.remove();
                    return value;
                  };
                  return {
                    background: style.backgroundColor,
                    expectedBackground: color("--code-bg"),
                    highlight: getComputedStyle(
                      el.querySelector(".ec-line.mark"),
                    ).backgroundColor,
                    expectedHighlight: color("--mark"),
                    lineHeight: parseFloat(style.lineHeight),
                    lines: [...el.querySelectorAll(".ec-line .code")].map(
                      (line) => {
                        const css = getComputedStyle(line);
                        const rect = line.getBoundingClientRect();
                        return {
                          top: rect.top,
                          height: rect.height,
                          marginTop: css.marginTop,
                          marginBottom: css.marginBottom,
                          border: css.borderTopWidth,
                          radius: css.borderRadius,
                          background: css.backgroundColor,
                          shadow: css.boxShadow,
                        };
                      },
                    ),
                    copyBorder: getComputedStyle(el.querySelector(".copy"))
                      .borderTopWidth,
                  };
                });
                assert.equal(
                  layout.background,
                  layout.expectedBackground,
                  `${palette}/${colorScheme} background`,
                );
                assert.equal(
                  layout.highlight,
                  layout.expectedHighlight,
                  `${palette}/${colorScheme} highlight`,
                );
                for (const [index, line] of layout.lines.entries()) {
                  assert.equal(line.marginTop, "0px");
                  assert.equal(line.marginBottom, "0px");
                  assert.equal(line.border, "0px");
                  assert.equal(line.radius, "0px");
                  assert.equal(line.background, "rgba(0, 0, 0, 0)");
                  assert.equal(line.shadow, "none");
                  assert.ok(
                    Math.abs(line.height - layout.lineHeight) < 1,
                    "one line occupies one line height",
                  );
                  if (index)
                    assert.ok(
                      Math.abs(
                        line.top -
                          layout.lines[index - 1].top -
                          layout.lineHeight,
                      ) < 1,
                      "no gaps between code lines",
                    );
                }
                assert.equal(
                  layout.copyBorder,
                  "0px",
                  "site button styles must not decorate the copy wrapper",
                );
              }
              const long = page
                .locator(".expressive-code")
                .nth(1)
                .locator("pre");
              assert.ok(
                await long.evaluate((el) => el.scrollWidth > el.clientWidth),
                "long lines scroll within the code block",
              );
              await long.evaluate((el) => (el.scrollLeft = el.scrollWidth));
              assert.ok(await long.evaluate((el) => el.scrollLeft > 0));
              assert.ok(
                await page.evaluate(
                  () =>
                    document.documentElement.scrollWidth <=
                    document.documentElement.clientWidth + 1,
                ),
                "code must not widen the page",
              );
            },
          );
        }
      }
    });

    test("code copy writes exact multiline Unicode text to the real clipboard", async () => {
      await withPage(site, {}, async (page, context) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: site.origin,
        });
        await page.goto(`${site.origin}/en/posts/browser/`);
        const copy = page
          .getByRole("button", { name: "Copy to clipboard" })
          .first();
        await copy.click();
        await page.waitForFunction(
          (code) =>
            navigator.clipboard.readText().then((text) => text === code),
          code,
        );
        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          code,
        );
        await page.locator(".expressive-code .feedback").first().waitFor();
        assert.ok(
          (
            await page
              .locator(".expressive-code .feedback")
              .first()
              .textContent()
          ).length > 0,
        );
      });
    });

    for (const locale of ["ja", "en", "zh-Hans", "ko"]) {
      test(`Pagefind ${locale} search runs WASM, restricts locale and navigates results`, async () => {
        await withPage(
          site,
          {
            locale: locale === "ja" ? "en-US" : "ja-JP",
            viewport: { width: 1440, height: 900 },
            reducedMotion: "reduce",
          },
          async (page) => {
            const wasm = [];
            page.on("response", (response) => {
              if (
                new URL(response.url()).pathname.startsWith("/pagefind/wasm.")
              )
                wasm.push(response.status());
            });
            await page.goto(`${site.origin}/${locale}/search/`);
            const input = page.locator(".pagefind-ui__search-input");
            await input.fill("browserneedle");
            await page.waitForFunction((locale) => {
              const links = [
                ...document.querySelectorAll(
                  ".pagefind-ui__result-inner > .pagefind-ui__result-title > a",
                ),
              ];
              return (
                links.length === 1 &&
                new URL(links[0].href).pathname === `/${locale}/posts/browser/`
              );
            }, locale);
            const result = page.locator(
              ".pagefind-ui__result-inner > .pagefind-ui__result-title > a",
            );
            assert.equal(await result.count(), 1);
            assert.deepEqual(
              wasm,
              [200],
              "the actual locale WASM bundle loaded",
            );
            const heading = page.locator(".pagefind-ui__result-nested a");
            await heading.click();
            await page.waitForURL(
              `${site.origin}/${locale}/posts/browser/#normal-heading`,
            );
            const target = await page.locator("#normal-heading").boundingBox();
            const header = await page.locator(".mast").boundingBox();
            assert.ok(
              target.y >= header.y + header.height && target.y < 900,
              "search fragment is readable below the sticky masthead",
            );
            await page.goBack();
            // Browser history returns to the search page; a new query is a
            // separate interaction, not an assumption about cached UI state.
            await input.fill("browserneedle");
            await result.click();
            await page.waitForURL(`${site.origin}/${locale}/posts/browser/`);
            assert.equal(
              await page.locator("html").getAttribute("lang"),
              locale,
            );
            await page.goBack();
            await input.fill("zzzznothingmatches");
            await page.waitForFunction(
              () =>
                document
                  .querySelector(".pagefind-ui__message")
                  ?.textContent.includes("zzzznothingmatches") &&
                document.querySelectorAll(
                  ".pagefind-ui__result-inner > .pagefind-ui__result-title > a",
                ).length === 0,
            );
            await input.fill("browserneedle");
            await result.waitFor();
            assert.equal(
              new URL(await result.getAttribute("href"), site.origin).pathname,
              `/${locale}/posts/browser/`,
            );
          },
        );
      });
    }

    for (const [name, width, js] of [
      ["desktop", 1440, true],
      ["mobile without JavaScript", 375, false],
    ]) {
      test(`native keyboard, TOC and footnote navigation on ${name}`, async () => {
        await withPage(
          site,
          {
            viewport: { width, height: 900 },
            javaScriptEnabled: js,
            reducedMotion: "reduce",
          },
          async (page) => {
            await page.goto(`${site.origin}/en/posts/browser/`);
            await page.keyboard.press("Tab");
            const skip = page.getByRole("link", { name: "Skip to content" });
            assert.equal(
              await skip.evaluate((el) => el === document.activeElement),
              true,
            );
            assert.ok(
              (await skip.boundingBox()).y >= 0,
              "skip link is painted on focus",
            );
            await page.keyboard.press("Enter");
            await page.waitForURL(/#cfgb-content$/);
            await page.keyboard.press("Tab");
            assert.equal(
              await page
                .locator("main")
                .evaluate((el) => el.contains(document.activeElement)),
              true,
              "skip moves the keyboard starting point past the header",
            );
            const toc = page.locator(
              width === 1440 ? ".toc-desktop" : ".toc-mobile",
            );
            const other = page.locator(
              width === 1440 ? ".toc-mobile" : ".toc-desktop",
            );
            assert.equal(await toc.isVisible(), true);
            assert.equal(await other.isVisible(), false);
            const mainWidth = (await page.locator(".frame-main").boundingBox())
              .width;
            await toc.locator("summary").focus();
            await page.keyboard.press("Enter");
            assert.equal(await toc.getAttribute("open"), null);
            assert.equal(await toc.locator("ol").isVisible(), false);
            if (width === 1440)
              assert.ok(
                (await page.locator(".frame-main").boundingBox()).width >
                  mainWidth,
                "collapsed TOC releases its column",
              );
            await page.keyboard.press("Enter");
            await toc.getByRole("link", { name: "Normal heading" }).click();
            await page.waitForURL(/#normal-heading$/);
            const target = await page.locator("#normal-heading").boundingBox();
            assert.ok(
              target.y >= 0 && target.y < 900,
              "native anchor is in the viewport",
            );
            if (width === 1440) {
              const header = await page.locator(".mast").boundingBox();
              assert.ok(
                target.y >= header.y + header.height,
                "TOC target is not covered by the sticky masthead",
              );
            }
            const ref = page.locator("[data-footnote-ref]");
            const reference = await ref.getAttribute("id");
            const footnote = await ref.getAttribute("href");
            await ref.click();
            await page.waitForURL(
              (url) =>
                decodeURIComponent(url.hash) === decodeURIComponent(footnote),
            );
            await page.locator("[data-footnote-backref]").click();
            await page.waitForURL(
              (url) => decodeURIComponent(url.hash.slice(1)) === reference,
            );
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
              "no page-wide horizontal overflow",
            );
            assert.equal(
              await page
                .locator("html")
                .evaluate((el) => getComputedStyle(el).scrollBehavior),
              "auto",
            );
            if (!js) {
              assert.equal(await page.locator("pre.mermaid svg").count(), 0);
              assert.equal(
                await page.locator("pre.mermaid").textContent(),
                diagram,
              );
              assert.equal(
                await page
                  .locator("html")
                  .evaluate((el) => el.classList.contains("js")),
                false,
              );
              await page
                .getByRole("navigation", { name: "Site" })
                .getByRole("link", { name: "Posts", exact: true })
                .click();
              await page.waitForURL(`${site.origin}/en/posts/`);
            }
          },
        );
      });
    }

    for (const [locale, withTOC, rail] of [
      ["en", "/en/posts/browser/", true],
      ["ja", "/ja/posts/partial-ja/", false],
    ]) {
      test(`an article without a table of contents gets the collapsed-TOC column on desktop (${locale})`, async () => {
        await withPage(site, { viewport: { width: 1440, height: 900 } }, async (page) => {
          const main = page.locator(".frame-main");
          const column = async () => {
            const box = await main.boundingBox();
            return [Math.round(box.x), Math.round(box.width)];
          };
          await page.goto(`${site.origin}${withTOC}`);
          await page.locator(".toc-desktop summary").click();
          assert.equal(await page.locator(".toc-desktop").getAttribute("open"), null);
          const collapsed = await column();

          await page.goto(`${site.origin}/${locale}/posts/no-headings/`);
          assert.equal(await page.locator(".toc-desktop, .toc-mobile").count(), 0);
          assert.deepEqual(await column(), collapsed);
          assert.equal(await page.locator(".rail").count(), rail ? 1 : 0);
        });
      });

      test(`a wide window widens the article, and collapsing its table of contents keeps the page in place (${locale})`, async () => {
        await withPage(site, { viewport: { width: 1716, height: 900 } }, async (page) => {
          const box = async (selector) => {
            const { x, width } = await page.locator(selector).first().boundingBox();
            return { left: Math.round(x), right: Math.round(x + width), width: Math.round(width) };
          };
          await page.goto(`${site.origin}${withTOC}`);
          const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
          const toc = await box(".toc-desktop");
          const open = await box(".frame-main");
          const railOpen = rail && await box(".rail");
          assert.ok(open.width > 40 * rem, `the article column is wider than 40rem: ${open.width}`);
          if (rail) assert.equal(railOpen.right, (await box(".wrap.frame")).right, "the page fills the width beside the table of contents and side column");

          await page.locator(".toc-desktop summary").click();
          const collapsed = await box(".frame-main");
          assert.equal(collapsed.left, toc.left, "the article takes the table of contents' place");
          assert.equal(collapsed.right, open.right, "the article keeps its right edge");
          if (rail) assert.deepEqual(await box(".rail"), railOpen, "the side column stays in place");
        });
      });
    }

    test("a post list fills the main column on a wide window", async () => {
      await withPage(site, { viewport: { width: 1716, height: 900 } }, async (page) => {
        await page.goto(`${site.origin}/en/posts/`);
        const main = await page.locator(".frame-main").boundingBox();
        const list = await page.locator(".post-list").boundingBox();
        const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
        assert.ok(main.width > 46 * rem, `the main column is wider than 46rem: ${main.width}`);
        assert.equal(Math.round(list.width), Math.round(main.width));
      });
    });

    test("theme menu dismisses on outside pointer and keyboard focus departure", async () => {
      await withPage(site, {}, async (page) => {
        await page.goto(`${site.origin}/en/posts/browser/`);
        const button = page.getByRole("button", { name: "Theme", exact: true });
        const list = page.getByRole("listbox", { name: "Theme", exact: true });
        await button.click();
        await page.locator(".article-title").click();
        assert.equal(await list.isVisible(), false);
        assert.equal(await button.getAttribute("aria-expanded"), "false");
        await button.click();
        await page.keyboard.press("Tab");
        assert.equal(await list.isVisible(), false);
        assert.equal(await button.getAttribute("aria-expanded"), "false");
        assert.equal(
          await page
            .locator(".menu")
            .evaluate((el) => el.contains(document.activeElement)),
          false,
          "Tab proceeds to the next control outside the menu",
        );
      });
    });
  },
);

async function chooseTheme(page, value) {
  await page.getByRole("button", { name: "Theme", exact: true }).click();
  await page.locator(`[role="option"][data-value="${value}"]`).click();
}
