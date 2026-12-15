# Renderer

The Astro project that `cfgb build` embeds and runs. Blog repositories never
copy it.

- `package-lock.json` pins Astro, Pagefind and the other build tools. Keep it in
  sync with `package.json`; builds install it with `npm ci`.
- `engines` in `package.json` gives the supported Node.js range and requires
  npm 12, which runs dependency install scripts only when allowed. The
  `allowScripts` field allows them for `esbuild` and `workerd` only.
- The `cf` dependency is the exact Cloudflare CLI version that `deploy`,
  `preview` and `deploy-editor` use.
- `src/lib/locales.json` holds the interface text and date formats of each
  supported language. Supporting a new language means adding it there and to
  the language list in `schemas/cfgb.schema.json`.
