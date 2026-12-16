#!/usr/bin/env bash
# Build the browser editor and pack its Cloudflare Build Output into
# internal/editorbuild/files/editor.tar.gz, which the CLI embeds for
# cfgb deploy-editor. Run it after `npm ci --prefix editor`. The settings here
# are placeholders; deploy-editor replaces every one with the values from the
# site's cfgb.yaml.
set -euo pipefail
cd "$(dirname "$0")/.."

out=internal/editorbuild/files/editor.tar.gz
build=editor/.cloudflare/output/v1/workers/default
rm -rf editor/.cloudflare/output
(
  cd editor
  export CF_SEND_TELEMETRY=false
  export CFGB_EDITOR_HOSTNAME=editor.example.invalid
  export CFGB_ACCESS_ISSUER=https://team.example.invalid
  export CFGB_ACCESS_AUD=placeholder
  export CFGB_REPOSITORY=example/blog
  export CFGB_GITHUB_AUTH=installation
  export CFGB_APP_ID=1
  export CFGB_INSTALLATION_ID=1
  export CFGB_CLIENT_ID=placeholder
  export CFGB_SITE='{"schemaVersion":1,"contentRoot":"src/content","locales":{"en":{"label":"English"}}}'
  npm run build
)
tar --create --directory "$build" --sort=name --owner=0 --group=0 --numeric-owner \
  --mtime=@0 --mode=u+rw,go+r,go-w worker.config.json bundle assets | gzip -n -9 >"$out.tmp"
mv "$out.tmp" "$out"
echo "wrote $out ($(wc -c <"$out") bytes)"
