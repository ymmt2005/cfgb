import { assetPath, encodePath, resolveSource, splitUrl } from "./paths.mjs";
import { sitePath } from "./site-path.mjs";

// The site path of an article's page in one language.
export function postUrl(locale, slug) {
  return `/${locale}/posts/${slug}/`;
}

export function cardKey(url) {
  return url.trim().split("#")[0];
}

export function cardForLink(cards, url, text) {
  if (!/^https?:\/\//.test(url)) return;
  const label = text.trim();
  if (label !== url && label !== url.replace(/\/$/, "")) return;
  const key = cardKey(url);
  return Object.hasOwn(cards, key) ? cards[key] : undefined;
}

export function createSiteIndex(corpus, sourcePath) {
  const { site, posts, prose, routes, linkcards } = corpus;
  const entries = Object.create(null);
  for (const post of posts) {
    entries[sourcePath(post.file)] = {
      url: post.url,
      media: `/media/${encodePath(post.group)}/`,
    };
  }
  for (const entry of prose) {
    entries[sourcePath(entry.file)] = {
      kind: entry.kind,
      media: `/media/${entry.kind}/`,
      ...(entry.locale && entry.kind !== "aside"
        ? { url: entry.kind === "home" ? `/${entry.locale}/` : `/${entry.locale}/about/` }
        : {}),
    };
  }
  return {
    schemaVersion: 1,
    cfgbVersion: site?.cfgbVersion,
    baseUrl: site?.baseUrl,
    contentRoot: site?.repositoryContentRoot,
    topicsFile: site?.repositoryTopicsFile,
    linkcardsDir: site?.repositoryLinkcardsDir,
    locales: site?.locales,
    entries,
    routes: [...(routes ?? [])].sort(),
    linkcards: Object.fromEntries(linkcards ?? []),
  };
}

export function contentUrls(index, mapAsset = ({ route }) => route, onUnresolvedLink) {
  const entryFor = (source) => Object.hasOwn(index.entries, source) ? index.entries[source] : undefined;
  const media = (url, source) => {
    const asset = assetPath(url, source);
    if (asset === null) return sitePath(index, url);
    const entry = entryFor(source);
    const route = entry ? sitePath(index, entry.media + encodePath(asset)) : undefined;
    return mapAsset({ path: resolveSource(source, `assets/${asset}`), route, source });
  };
  return {
    media,
    link(url, source) {
      if (url.startsWith("./assets/")) return media(url, source);
      const { pathname, suffix } = splitUrl(url);
      if (!source || !pathname || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(pathname))
        return sitePath(index, url);
      let decoded;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return url;
      }
      if (!decoded.endsWith(".md")) return url;
      const target = entryFor(decoded.startsWith("/") ? decoded : resolveSource(source, decoded));
      // Prose did not participate in relative Markdown article resolution.
      if (target?.url && !target.kind) return sitePath(index, target.url) + suffix;
      onUnresolvedLink?.({ source, url, message: `Approximate link: ${url} is not a page with a URL in the loaded commit.` });
      return url;
    },
  };
}
