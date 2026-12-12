import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import expressiveCode from "astro-expressive-code";
import { pluginLineNumbers } from "@expressive-code/plugin-line-numbers";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fallbackHtml } from "./src/lib/fallback-html.mjs";
import { absolute, loadSite } from "./src/lib/load-site.mjs";
import { alternateMembers, groupCounterparts } from "./src/lib/locale-link.mjs";
import {
  canonicalSitemapPath,
  localePageAlternates,
  pagePath,
} from "./src/lib/sitemap.mjs";
import { markdownProcessor } from "./src/markdown/index.mjs";
import { remarkCfgb } from "./src/plugins/remark-cfgb.mjs";
import { imageWorkspace } from "./src/lib/image-paths.mjs";
import { basePath, routePath, sitePath } from "./src/markdown/site-path.mjs";
import { staticPages } from "./src/lib/static-pages.mjs";
import securityHeaders from "./src/lib/security-headers.json" with { type: "json" };

const corpus = loadSite();
const { site, posts, routes } = corpus;
const manifest = sitemapManifest(corpus);

export default defineConfig({
  site: new URL(site.baseUrl).origin,
  base: basePath(site) || "/",
  // Keep content and image caches in this workspace when tests share dependencies.
  cacheDir: "./.astro/cache",
  trailingSlash: "always",
  output: "static",
  integrations: [
    expressiveCode({
      plugins: [pluginLineNumbers()],
      defaultProps: { showLineNumbers: true },
      themes: ["github-light", "github-dark"],
      themeCssSelector: (theme) =>
        theme.type === "dark" ? '[data-theme="dark"]' : '[data-theme="light"]',
      useStyleReset: false,
      // Use the same spacing and palette tokens as the approved mockup.
      styleOverrides: {
        borderRadius: "0.45rem",
        borderWidth: "1px",
        borderColor: "var(--line)",
        gutterForeground: "var(--faint)",
        gutterBorderWidth: "0px",
        codeBackground: "var(--code-bg)",
        codeFontFamily: "var(--mono)",
        codeFontSize: "0.86rem",
        codeLineHeight: "1.55",
        codePaddingBlock: "0.75rem",
        codePaddingInline: "0.9rem",
        uiFontFamily: "var(--mono)",
        uiFontSize: "0.78rem",
        frames: {
          frameBoxShadowCssValue: "var(--shadow)",
          editorActiveTabBackground: "var(--code-bg)",
          editorActiveTabForeground: "var(--muted)",
          editorTabBarBackground: "var(--code-bg)",
          editorTabBarBorderBottomColor: "var(--line)",
          editorActiveTabIndicatorTopColor: "transparent",
          editorActiveTabIndicatorBottomColor: "transparent",
        },
        textMarkers: {
          markBackground: "var(--mark)",
          markBorderColor: "transparent",
        },
      },
    }),
    sitemap({
      filenameBase: "sitemap",
      entryLimit: 45000,
      filter(page) {
        const pathname = routePath(site, new URL(page).pathname);
        if (!canonicalSitemapPath(pathname)) return false;
        const directory = pathname.endsWith("/") ? pathname : `${pathname}/`;
        return routes.has(pathname) || routes.has(directory);
      },
      serialize(item) {
        const route = routePath(site, new URL(item.url).pathname);
        const meta = manifest.get(route);
        if (meta?.lastmod) item.lastmod = meta.lastmod;
        else delete item.lastmod;
        if (meta?.alternates) {
          item.links = Object.entries(meta.alternates).map(([lang, href]) => ({
            lang,
            url: absolute(site, href),
          }));
        }
        return item;
      },
    }),
    fallbackPages(corpus),
  ],
  markdown: {
    processor: markdownProcessor([
      remarkCfgb,
      { prepareImage: imageWorkspace(fileURLToPath(new URL(".", import.meta.url))) },
    ]),
  },
  vite: {
    // Dependency optimization is written under this workspace, so builds that
    // share node_modules keep separate caches.
    cacheDir: fileURLToPath(new URL("./.astro/vite", import.meta.url)),
    resolve: {
      alias: {
        "@cfgb": fileURLToPath(new URL("./src/lib", import.meta.url)),
      },
    },
  },
});

function sitemapManifest({ site, posts }) {
  const map = new Map();
  const locales = Object.keys(site.locales);
  const groups = new Map();
  for (const post of posts) {
    if (!groups.has(post.group)) groups.set(post.group, []);
    groups.get(post.group).push(post);
  }
  for (const [group, members] of groups) {
    const counterparts = groupCounterparts(members, group);
    const alternates = alternateMembers(counterparts);
    const links = alternates.length
      ? Object.fromEntries(alternates.map((item) => [item.locale, item.href]))
      : null;
    for (const post of members) {
      map.set(post.url, {
        lastmod: post.updatedAt || post.publishedAt,
        alternates: links,
      });
    }
  }
  if (locales.length > 1) {
    const pages = localePageAlternates(locales);
    for (const kind of ["home", "about"]) {
      for (const locale of locales)
        map.set(pagePath(kind, locale), { alternates: pages[kind] });
    }
  }
  return map;
}

function fallbackPages(corpus) {
  return {
    name: "cfgb-fallbacks",
    hooks: {
      "astro:build:done": ({ dir }) => {
        const root = fileURLToPath(dir);
        if (process.env.CFGB_ROUTES_OUT) {
          writeFileSync(
            process.env.CFGB_ROUTES_OUT,
            JSON.stringify([...corpus.routes].sort(), null, 2),
          );
        }
        if (process.env.CFGB_MARKDOWN_INDEX_OUT) {
          writeFileSync(
            process.env.CFGB_MARKDOWN_INDEX_OUT,
            JSON.stringify(corpus.markdownIndex, null, 2) + "\n",
          );
        }
        writeFileSync(path.join(root, "_headers"), headers());
        writeFileSync(
          path.join(root, "_redirects"),
          redirectFile(corpus.posts, site),
        );
        if (site.static) staticPages(root, corpus);
        writeFileSync(
          path.join(root, "404.html"),
          fallbackHtml(corpus, "both"),
        );
        for (const locale of Object.keys(corpus.site.locales)) {
          const localeDir = path.join(root, locale);
          mkdirSync(localeDir, { recursive: true });
          writeFileSync(
            path.join(localeDir, "404.html"),
            fallbackHtml(corpus, locale),
          );
        }
      },
    },
  };
}

function redirectFile(posts, site) {
  const lines = [];
  for (const post of posts) {
    for (const alias of post.aliases) lines.push(`${sitePath(site, alias)} ${sitePath(site, post.url)} 301`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

function headers() {
  // Pagefind 1.5.2 instantiates WebAssembly and starts the same-origin
  // pagefind/pagefind-worker.js. script-src therefore includes
  // 'wasm-unsafe-eval'. That release does not create a blob worker, so the
  // script-src fallback covers the worker and blob: is not required.
  // img-src includes https: because remote article images stay external.
  // frame-src allows HTTPS iframes, such as reviewed slide or video embeds in
  // authored HTML; third-party scripts stay blocked by script-src.
  return (
    "/*\n" +
    Object.entries(securityHeaders)
      .map(([name, value]) => `  ${name}: ${value}\n`)
      .join("")
  );
}
