import { cardKey, createSiteIndex, postUrl } from "../../renderer/src/markdown/site-index.mjs";
import { contentFile, validPath } from "./content.mjs";
import { readSlug } from "./frontmatter.mjs";
import { splitArticle } from "./source.mjs";

// The site settings the editor needs from cfgb.yaml, from their JSON as CFGB
// writes it: repository paths, the site's name, image, languages and address.
// The pages' URLs and the link cards come from the repository, by siteIndex.
export function siteSettings(json) {
  const settings = JSON.parse(json);
  if (settings?.schemaVersion !== 1 || typeof settings.contentRoot !== "string" ||
      !settings.locales || typeof settings.locales !== "object")
    throw new Error("Use site settings from a compatible CFGB.");
  const { schemaVersion, cfgbVersion, title, image, baseUrl, contentRoot, topicsFile, linkcardsDir, locales } = settings;
  return { schemaVersion, cfgbVersion, title, image, baseUrl, contentRoot, topicsFile, linkcardsDir, locales };
}

// The link-card files: JSON files directly in the link-card directory, as
// cfgb build reads them. The directory "." is the repository root.
export function linkcardFile(path, settings) {
  const prefix = linkcardPrefix(settings);
  return prefix !== undefined && validPath(path) && path.startsWith(prefix) &&
    path.endsWith(".json") && !path.slice(prefix.length).includes("/");
}

// The repository path prefix of the link-card files, or undefined without a
// usable link-card directory.
export function linkcardPrefix(settings) {
  const dir = settings.linkcardsDir;
  if (dir === ".") return "";
  return validPath(dir) ? dir + "/" : undefined;
}

// What the index needs from one file's text: an article's slug, or a link
// card with its URL. null when the file has neither.
export function fileFact(text, card) {
  if (card) {
    try {
      const value = JSON.parse(text);
      return typeof value?.url === "string" && value.url ? { card: value } : null;
    } catch {
      return null;
    }
  }
  const slug = readSlug(splitArticle(text.replace(/^﻿/, ""), true).yaml);
  return slug ? { slug } : null;
}

// facts for siteIndex from read, which resolves paths to their texts.
export function factsFromTexts(settings, read) {
  return async (paths) => (await read(paths))
    .map((text, i) => text === undefined ? null : fileFact(text, linkcardFile(paths[i], settings)));
}

// facts for siteIndex that keep each file's fact in cache by blob: a blob
// never changes, so a later session reads only the files that changed.
// blobOf names a path's blob, and texts resolves blobs to their texts. The
// cache is emptied when it would hold more than limit facts.
export function cachedFacts(settings, cache, limit, blobOf, texts) {
  return async (paths) => {
    const keys = paths.map((path) => `${linkcardFile(path, settings) ? "card" : "page"}:${blobOf(path)}`);
    const found = new Map();
    const missing = [];
    keys.forEach((key, i) => {
      if (cache.has(key)) found.set(key, cache.get(key));
      else if (!found.has(key)) {
        found.set(key, undefined);
        missing.push(i);
      }
    });
    const read = missing.length ? await texts(missing.map((i) => blobOf(paths[i]))) : [];
    if (cache.size + missing.length > limit) cache.clear();
    missing.forEach((i, n) => {
      const fact = read[n] === undefined ? null : fileFact(read[n], linkcardFile(paths[i], settings));
      found.set(keys[i], fact);
      cache.set(keys[i], fact);
    });
    return keys.map((key) => found.get(key));
  };
}

// The Markdown index of the entries and link cards in one commit, as cfgb
// build would write them from that commit. pages lists the article and prose
// files, cards the link-card files; facts resolves a list of paths to their
// facts, in order, as fileFact gives them. An article without a slug the
// editor can read has no entry, as its link targets are unknown.
export async function siteIndex(settings, pages, cards, facts) {
  const articles = pages.filter(({ kind }) => kind === "article").map(({ path }) => path);
  // Cards are read in name order; a later card for the same URL wins.
  cards = [...cards].sort();
  const found = await facts([...articles, ...cards]);
  const posts = articles.flatMap((path, i) => {
    const { locale, group } = contentFile(path, settings);
    return found[i]?.slug ? [{ file: path, url: postUrl(locale, found[i].slug), group }] : [];
  });
  const prose = pages.filter(({ kind }) => kind === "prose").flatMap(({ path }) => {
    const { locale, prose: kind } = contentFile(path, settings);
    return kind ? [{ file: path, kind, locale }] : [];
  });
  const linkcards = new Map();
  cards.forEach((_, i) => {
    const card = found[articles.length + i]?.card;
    if (card) linkcards.set(cardKey(card.url), card);
  });
  return { ...createSiteIndex({ posts, prose, linkcards }, (file) => file), ...settings };
}
