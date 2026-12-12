# Embedded renderer toolchain

This directory is owned by the CFGB executable. Content repositories do not copy it.

`package-lock.json` is the lockfile and pins Astro 7.3.5 and the other build tools. npm >= 12 is required. Its `allowScripts` field permits install scripts for `esbuild` and `workerd`; other dependency install scripts stay blocked. sharp 0.35 has no install script.

`engines` in `package.json` is the Node and npm range. The `cf` dependency is the exact Cloudflare CLI pin used for uploads. `package-lock.json` is the dependency pin. The Workers compatibility date is pinned with the Worker source.
