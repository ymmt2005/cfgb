import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { readFileSync } from "node:fs";

const release = readFileSync(new URL("../internal/version/version.go", import.meta.url), "utf8")
  .match(/^var Version = "([^"]+)"/m)[1];

// `cf build` writes the Worker and its assets as Cloudflare Build Output. The
// `checkout` mode builds only the frontend into dist/ for the local editor and
// serves it without a Worker in tests.
export default defineConfig(({ mode }) => ({
  plugins: mode === "checkout" ? [] : [cloudflare()],
  define: {
    __CFGB_PIPELINE_VERSION__: JSON.stringify(release),
    "process.env.ASTRO_PERFORMANCE_BENCHMARK": "false",
  },
  // The editor and the preview window it opens.
  environments: {
    client: { build: { rolldownOptions: { input: { editor: "index.html", preview: "preview.html" } } } },
  },
  resolve: {
    dedupe: ["unified", "remark-parse", "remark-gfm", "remark-stringify", "mdast-util-to-markdown"],
  },
}));
