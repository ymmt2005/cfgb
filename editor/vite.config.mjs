import { defineConfig } from "vite";
import { readFileSync } from "node:fs";

const release = readFileSync(new URL("../internal/version/version.go", import.meta.url), "utf8")
  .match(/^var Version = "([^"]+)"/m)[1];

export default defineConfig({
  define: {
    __CFGB_PIPELINE_VERSION__: JSON.stringify(release),
    "process.env.ASTRO_PERFORMANCE_BENCHMARK": "false",
  },
  resolve: {
    dedupe: ["unified", "remark-parse", "remark-gfm", "remark-stringify", "mdast-util-to-markdown"],
  },
});
