#!/usr/bin/env bash
# Check a CFGB container image with networking disabled and as the calling
# user: it reports the expected version, builds the example corpus and
# dry-runs a deploy of it in one container.
# Usage: scripts/test-image.sh IMAGE PLATFORM VERSION EXAMPLE_DIR
# EXAMPLE_DIR must be a cfgb-example checkout on its production branch.
set -euo pipefail

image="$1"
platform="$2"
version="$3"
example="$(cd "$4" && pwd)"

actual="$(docker run --rm --platform "$platform" "$image" version)"
if [[ "$actual" != "cfgb $version" ]]; then
  echo "$image ($platform) reports \"$actual\", not \"cfgb $version\"" >&2
  exit 1
fi
docker run --rm --platform "$platform" --network none --user "$(id -u):$(id -g)" \
  --volume "$example:/blog" \
  --env CFGB_CF_WORKER_NAME=cfgb-image-test \
  --env CLOUDFLARE_ACCOUNT_ID=00000000000000000000000000000000 \
  --entrypoint sh "$image" -c 'cfgb build --force --out /tmp/dist && cfgb deploy --from /tmp/dist --dry-run'
