import { cardKey, createSiteIndex } from "../../renderer/src/markdown/site-index.mjs";
import { validPath } from "./content.mjs";
import { readSlug } from "./frontmatter.mjs";
import { splitArticle } from "./source.mjs";

// The site settings the editor needs from cfgb.yaml, as CFGB writes them:
// repository paths, the languages and the site's address. The pages' URLs and
// the link cards come from the repository, by siteIndex.
export function siteSettings(value) {
  const settings = typeof value === "string" ? JSON.parse(value) : value;
  if (settings?.schemaVersion !== 1 || typeof settings.contentRoot !== "string" ||
      !settings.locales || typeof settings.locales !== "object")
    throw new Error("Use site settings from a compatible CFGB.");
  const { schemaVersion, cfgbVersion, baseUrl, contentRoot, topicsFile, linkcardsDir, locales } = settings;
  return { schemaVersion, cfgbVersion, baseUrl, contentRoot, topicsFile, linkcardsDir, locales };
}

// The link-card files: JSON files directly in the link-card directory, as
// cfgb build reads them.
export function linkcardFile(path, settings) {
  const dir = settings.linkcardsDir;
  return validPath(dir) && validPath(path) && path.startsWith(dir + "/") &&
    path.endsWith(".json") && !path.slice(dir.length + 1).includes("/");
}

const PROSE = [["home/", "home"], ["pages/about/", "about"], ["aside/", "aside"]];

// The Markdown index of the pages and link cards in one commit, as cfgb build
// would write it from that commit. pages lists the article and prose files,
// cards the link-card files; read resolves a list of paths to their texts, in
// order, with undefined for a file it cannot read. An article without a slug
// the editor can read has no entry, as its link targets are unknown.
export async function siteIndex(settings, pages, cards, read) {
  const prefix = settings.contentRoot && settings.contentRoot !== "." ? settings.contentRoot + "/" : "";
  const articles = pages.filter(({ kind }) => kind === "article").map(({ path }) => path);
  // Cards are read in name order; a later card for the same URL wins.
  cards = [...cards].sort();
  const texts = await read([...articles, ...cards]);
  const posts = [];
  articles.forEach((path, i) => {
    if (texts[i] === undefined) return;
    const { yaml } = splitArticle(texts[i].replace(/^\uFEFF/, ""), true);
    const slug = yaml === undefined ? "" : readSlug(yaml);
    if (!slug) return;
    const [, year, key, name] = path.slice(prefix.length).split("/");
    posts.push({ file: path, url: `/${name.slice(0, -".md".length)}/posts/${slug}/`, group: `${year}/${key}` });
  });
  const prose = pages.filter(({ kind }) => kind === "prose").flatMap(({ path }) => {
    const relative = path.slice(prefix.length);
    const [, kind] = PROSE.find(([start]) => relative.startsWith(start)) ?? [];
    return kind ? [{ file: path, kind, locale: relative.split("/").at(-1).slice(0, -".md".length) }] : [];
  });
  const linkcards = new Map();
  cards.forEach((_, i) => {
    let card;
    try {
      card = JSON.parse(texts[articles.length + i] ?? "null");
    } catch {
      return;
    }
    if (typeof card?.url === "string" && card.url) linkcards.set(cardKey(card.url), card);
  });
  const site = {
    cfgbVersion: settings.cfgbVersion, baseUrl: settings.baseUrl, locales: settings.locales,
    repositoryContentRoot: settings.contentRoot, repositoryTopicsFile: settings.topicsFile,
    repositoryLinkcardsDir: settings.linkcardsDir,
  };
  return createSiteIndex({ site, posts, prose, linkcards }, (file) => file);
}
