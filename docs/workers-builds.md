# Workers Builds

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) can
build and deploy each push to the repository: the production branch to the
site, other branches as [private previews](cloudflare.md#private-previews).
[Set up](cloudflare.md#setting-up) the Worker, connect the repository to it,
then set the following in the Worker's **Settings → Builds**. Use either
Workers Builds or [GitHub Actions](github-actions.md), not both.

These commands have not yet run in a live Workers Build; read the first build
log closely.

## Variables

| Variable | Value |
| --- | --- |
| `CFGB_VERSION` | The CFGB release to use, such as `v0.8.0` |
| `CFGB_SHA256` | The SHA-256 of that release's `cfgb-linux-amd64` |
| `NODE_VERSION` | `26.15.0` |
| `SKIP_DEPENDENCY_INSTALL` | `1` |
| `CFGB_CF_WORKER_NAME` | The Worker name |
| `CLOUDFLARE_ACCOUNT_ID` | The account ID |

Set the build's API token to the token you created; Workers Builds passes it as
`CLOUDFLARE_API_TOKEN`. Get the digest from the release, and check it against
the release's attestation:

```sh
gh release download v0.8.0 --repo ymmt2005/cfgb --pattern cfgb-linux-amd64
gh release verify-asset v0.8.0 cfgb-linux-amd64 --repo ymmt2005/cfgb
sha256sum cfgb-linux-amd64
```

Change `CFGB_VERSION` and `CFGB_SHA256` together to upgrade.

## Build command

The build installs npm 12, downloads the pinned CFGB, checks its digest, and
builds:

```sh
set -eu
: "${CFGB_VERSION:?required}" "${CFGB_SHA256:?required}"
npm install --global npm@12.2.0
cfgb_download="$(mktemp)"
trap 'rm -f "$cfgb_download"' EXIT
curl --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  "https://github.com/ymmt2005/cfgb/releases/download/${CFGB_VERSION}/cfgb-linux-amd64" \
  --output "$cfgb_download"
printf '%s  %s\n' "$CFGB_SHA256" "$cfgb_download" | sha256sum --check --status
mkdir -p "$HOME/.local/bin"
install -m 0755 "$cfgb_download" "$HOME/.local/bin/cfgb"
"$HOME/.local/bin/cfgb" build --force --out dist
```

## Deploy command

```sh
set -eu
printf '%s  %s\n' "$CFGB_SHA256" "$HOME/.local/bin/cfgb" | sha256sum --check --status
"$HOME/.local/bin/cfgb" deploy --from dist
```

## Preview command

```sh
set -eu
printf '%s  %s\n' "$CFGB_SHA256" "$HOME/.local/bin/cfgb" | sha256sum --check --status
"$HOME/.local/bin/cfgb" preview --from dist
```

Set the production branch in Workers Builds to `deploy.productionBranch`.
Workers Builds runs whatever is pushed to the repository with your API token,
so only trusted people should be able to push branches to it.
