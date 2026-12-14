import { bindings, defineConfig } from "cf/config";

// Each deployment supplies its own values, so none of them live in CFGB.
// cfgb deploy-editor replaces every text setting with the values from the
// blog's cfgb.yaml, and sends CFGB_APP_PRIVATE_KEY from --private-key.
function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to build or deploy the editor.`);
  return value;
}

export default defineConfig({
  worker: {
    name: "cfgb-editor",
    compatibilityDate: "2026-09-22",
    entrypoint: "./src/worker.mjs",
    domains: [setting("CFGB_EDITOR_HOSTNAME")],
    workersDev: false,
    previewUrls: false,
    // The Worker passes pages to Static Assets, which serves /preview from
    // preview.html.
    assets: { runWorkerFirst: true, htmlHandling: "auto-trailing-slash" },
    env: {
      ASSETS: bindings.assets(),
      CFGB_ACCESS_ISSUER: bindings.text(setting("CFGB_ACCESS_ISSUER")),
      CFGB_ACCESS_AUD: bindings.text(setting("CFGB_ACCESS_AUD")),
      CFGB_REPOSITORY: bindings.text(setting("CFGB_REPOSITORY")),
      CFGB_BASE_BRANCH: bindings.text(process.env.CFGB_BASE_BRANCH || "main"),
      CFGB_APP_ID: bindings.text(setting("CFGB_APP_ID")),
      CFGB_INSTALLATION_ID: bindings.text(setting("CFGB_INSTALLATION_ID")),
      // The site settings from cfgb.yaml, as JSON.
      CFGB_SITE: bindings.text(setting("CFGB_SITE")),
      CFGB_APP_PRIVATE_KEY: bindings.secret(),
      // Workers AI, for the writing aids such as lead suggestions.
      AI: bindings.ai(),
    },
  },
});
