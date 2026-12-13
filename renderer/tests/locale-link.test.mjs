import assert from "node:assert/strict";
import test from "node:test";
import { alternateMembers, groupCounterparts, pageCounterparts } from "../src/lib/locale-link.mjs";

const posts = [
  { group: "2026/alpha", locale: "ja", url: "/ja/posts/shared/" },
  { group: "2026/alpha", locale: "en", url: "/en/posts/reading/" },
  { group: "2026/beta", locale: "pt-BR", url: "/pt-BR/posts/shared/" },
];

test("an untranslated article ignores another group's same slug", () => {
  const counterparts = groupCounterparts(posts, "2026/beta");
  assert.deepEqual(counterparts, { "pt-BR": "/pt-BR/posts/shared/" });
  assert.deepEqual(alternateMembers(counterparts), []);
});

test("a translated article uses its group counterpart", () => {
  const counterparts = groupCounterparts(posts, "2026/alpha");
  assert.deepEqual(counterparts, {
    ja: "/ja/posts/shared/",
    en: "/en/posts/reading/",
  });
  assert.deepEqual(
    alternateMembers(counterparts).map((item) => item.locale),
    ["en", "ja"],
  );
});

test("page counterparts cover every configured locale", () => {
  const counterparts = pageCounterparts(["ja", "en", "pt-BR"], (locale) => `/${locale}/about/`);
  assert.deepEqual(counterparts, {
    ja: "/ja/about/",
    en: "/en/about/",
    "pt-BR": "/pt-BR/about/",
  });
});
