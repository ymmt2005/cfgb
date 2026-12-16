import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { localFiles } from "../local/files.mjs";
import { cachedFacts, factsFromTexts, linkcardFile, siteIndex, siteSettings } from "../src/site-index.mjs";

const settings = siteSettings(JSON.stringify({
  schemaVersion: 1, cfgbVersion: "v1.2.3", title: "Example Blog", image: "brand/mark.svg", baseUrl: "https://example.invalid/blog/", contentRoot: "src/content",
  topicsFile: "src/data/topics.yaml", linkcardsDir: "src/data/linkcards", locales: { ja: { label: "日本語" }, en: { label: "English" } },
  entries: { ignored: {} },
}));

test("site settings keep only what cfgb.yaml decides", () => {
  assert.deepEqual(Object.keys(settings), ["schemaVersion", "cfgbVersion", "title", "image", "baseUrl", "contentRoot", "topicsFile", "linkcardsDir", "locales"]);
  assert.equal(siteSettings(JSON.stringify(settings)).contentRoot, "src/content");
  assert.throws(() => siteSettings(JSON.stringify({ schemaVersion: 2, contentRoot: "", locales: {} })));
  assert.throws(() => siteSettings("{}"));
});

test("link cards are JSON files directly in their directory", () => {
  assert.equal(linkcardFile("src/data/linkcards/a.json", settings), true);
  assert.equal(linkcardFile("src/data/linkcards/sub/a.json", settings), false);
  assert.equal(linkcardFile("src/data/linkcards/a.yaml", settings), false);
  assert.equal(linkcardFile("src/data/linkcards.json", settings), false);
  assert.equal(linkcardFile("src/data/linkcards/a.json", { ...settings, linkcardsDir: "../cards" }), false);
  assert.equal(linkcardFile("src/data/linkcards/a.json", { ...settings, linkcardsDir: undefined }), false);
  // The repository root, as cfgb.yaml's "." gives it.
  assert.equal(linkcardFile("a.json", { ...settings, linkcardsDir: "." }), true);
  assert.equal(linkcardFile("./a.json", { ...settings, linkcardsDir: "." }), false);
  assert.equal(linkcardFile("src/a.json", { ...settings, linkcardsDir: "." }), false);
});

test("the index gives each article its URL from its slug, as cfgb build does", async () => {
  const post = (key, locale) => `src/content/posts/2026/${key}/${locale}.md`;
  const files = new Map([
    [post("first", "ja"), "---\nslug: first-post\n---\n本文"],
    [post("first", "en"), "﻿---\r\nslug: \"first post\"\r\n---\r\n"],
    [post("numbered", "en"), "---\nslug: 2024\n---\n"],
    [post("empty", "en"), "---\nslug: ~\n---\n"],
    [post("listed", "en"), "---\nslug: [a]\n---\n"],
    [post("bare", "en"), "No front matter"],
    [post("broken", "en"), "---\nslug: [\n---\n"],
    ["src/data/linkcards/b.json", '{"url":"https://example.org/","title":"Later"}'],
    ["src/data/linkcards/a.json", '{"url":"https://example.org/","title":"Earlier"}'],
    ["src/data/linkcards/c.json", "not JSON"],
    ["src/data/linkcards/d.json", '{"title":"No URL"}'],
  ]);
  const pages = [
    ...[...files.keys()].filter((path) => path.endsWith(".md")).map((path) => ({ path, kind: "article" })),
    { path: post("missing", "en"), kind: "article" },
    { path: "src/content/home/ja.md", kind: "prose" },
    { path: "src/content/pages/about/en.md", kind: "prose" },
    { path: "src/content/aside/en.md", kind: "prose" },
  ];
  const cards = [...files.keys()].filter((path) => path.endsWith(".json"));
  const reads = [];
  const index = await siteIndex(settings, pages, cards, factsFromTexts(settings, async (paths) => {
    reads.push(...paths);
    return paths.map((path) => files.get(path));
  }));
  // Only articles and link cards are read.
  assert.equal(reads.some((path) => path.includes("/home/") || path.includes("/about/") || path.includes("/aside/")), false);
  assert.deepEqual({ ...index.entries }, {
    [post("first", "ja")]: { url: "/ja/posts/first-post/", media: "/media/2026/first/" },
    [post("first", "en")]: { url: "/en/posts/first post/", media: "/media/2026/first/" },
    [post("numbered", "en")]: { url: "/en/posts/2024/", media: "/media/2026/numbered/" },
    "src/content/home/ja.md": { kind: "home", media: "/media/home/", url: "/ja/" },
    "src/content/pages/about/en.md": { kind: "about", media: "/media/about/", url: "/en/about/" },
    "src/content/aside/en.md": { kind: "aside", media: "/media/aside/" },
  });
  assert.deepEqual(index.linkcards, { "https://example.org/": { url: "https://example.org/", title: "Later" } });
  assert.equal(index.cfgbVersion, "v1.2.3");
  assert.equal(index.baseUrl, "https://example.invalid/blog/");
  assert.equal(index.topicsFile, "src/data/topics.yaml");
  assert.equal(index.linkcardsDir, "src/data/linkcards");
  assert.deepEqual(index.locales, settings.locales);
});

// A session reads only the blobs that are not in the cache, and it gets every
// fact even when the cache is emptied to make room.
test("facts are kept by blob", async () => {
  const blobs = new Map([
    ["src/content/posts/2026/a/ja.md", "a1"], ["src/content/posts/2026/b/ja.md", "b1"],
    ["src/data/linkcards/a.json", "a1"],
  ]);
  const texts = new Map([["a1", "---\nslug: a\n---\n"], ["b1", "---\nslug: b\n---\n"], ["b2", "---\nslug: b2\n---\n"]]);
  const reads = [];
  const read = async (shas) => {
    reads.push(shas);
    return shas.map((sha) => texts.get(sha));
  };
  const cache = new Map();
  const facts = (limit) => cachedFacts(settings, cache, limit, (path) => blobs.get(path), read);
  const paths = [...blobs.keys()];
  // The same blob is an article in one place and a card in another.
  assert.deepEqual(await facts(3)(paths), [{ slug: "a" }, { slug: "b" }, null]);
  assert.deepEqual(reads, [["a1", "b1", "a1"]]);
  assert.deepEqual(await facts(3)(paths), [{ slug: "a" }, { slug: "b" }, null]);
  assert.equal(reads.length, 1);
  blobs.set("src/content/posts/2026/b/ja.md", "b2");
  assert.deepEqual(await facts(3)(paths), [{ slug: "a" }, { slug: "b2" }, null]);
  assert.deepEqual(reads.at(-1), ["b2"]);
  assert.ok(cache.size <= 3);
});

test("the index of the example blog has the URLs cfgb build gives its articles", { skip: !process.env.CFGB_EXAMPLE }, async () => {
  const example = process.env.CFGB_EXAMPLE;
  const config = parse(await readFile(path.join(example, "cfgb.yaml"), "utf8"));
  const site = siteSettings(JSON.stringify({
    schemaVersion: 1, contentRoot: config.content?.root ?? "src/content",
    topicsFile: config.content?.topics ?? "src/data/topics.yaml",
    linkcardsDir: config.content?.linkcards ?? "src/data/linkcards", locales: config.locales,
  }));
  const files = await localFiles(example, site);
  const pages = (await files.list()).filter(({ kind }) => kind === "article" || kind === "prose");
  const index = await siteIndex(site, pages, await files.linkcards(), factsFromTexts(site, files.texts));
  const expected = JSON.parse(await readFile(new URL("../../internal/build/testdata/example/articles.json", import.meta.url), "utf8"));
  assert.ok(expected.length > 0);
  for (const article of expected) assert.equal(index.entries[article.path]?.url, article.url, article.path);
  const articles = Object.entries(index.entries).filter(([, entry]) => !entry.kind).map(([file]) => file).sort();
  assert.deepEqual(articles, expected.map(({ path }) => path).sort());
  assert.ok(Object.keys(index.linkcards).length > 0);
});
