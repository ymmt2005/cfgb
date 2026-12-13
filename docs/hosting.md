# Publishing

`cfgb build` renders the site. The output can go to any static host, or
`cfgb deploy` can upload it to Cloudflare Workers, from
[GitHub Actions](#github-actions) or [Workers Builds](#workers-builds).

## Building

```sh
cfgb build --out dist
```

The output directory holds:

| Path | Contents |
| --- | --- |
| `site/` | The static site: pages, images, feeds, sitemaps and the search index |
| `worker/index.js` | The Cloudflare Worker that picks a language for `/` |
| `build-manifest.json` | Versions and the published articles, for `deploy` and `preview` |
| `markdown-index.json` | Routes, link cards and the topics file location for the [browser editor](../editor/README.md) |

`--out` is relative to the directory of `cfgb.yaml` and defaults to `dist`.
CFGB replaces it entirely, so choose a path whose contents can be deleted. When
it exists, CFGB asks before removing it; `--force` (`-f`) skips the question for
automation.

Building needs Node.js 26.12.0 or newer and npm 12 or newer. CFGB installs its
pinned renderer dependencies in a temporary directory, not in your repository.

### Building in a container

Releases from v0.8.2 are also published as container images for
`linux/amd64` and `linux/arm64`, tagged with the release:
`ghcr.io/ymmt2005/cfgb:<tag>`. An image holds CFGB, the tested Node.js and npm,
Git, and the renderer's packages, so builds need no other installation and no
access to the npm registry. The image runs `cfgb`; mount the blog repository at
`/blog`:

```sh
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD:/blog" \
  ghcr.io/ymmt2005/cfgb:<tag> build --static --out dist --base-url http://localhost:8000/
```

`--user` makes the output belong to you rather than root. `-it` lets CFGB ask
before replacing an existing output directory; use `--force` instead in
scripts.

The image has a build provenance attestation. Check it with
`gh attestation verify oci://ghcr.io/ymmt2005/cfgb:<tag> --repo ymmt2005/cfgb`.
Unlike the release, an image tag can be rebuilt, for example to pick up fixes
in the Node.js base image. To use exactly the image you checked, refer to it by
digest: `ghcr.io/ymmt2005/cfgb:<tag>@sha256:<digest>`.
`docker buildx imagetools inspect ghcr.io/ymmt2005/cfgb:<tag>` prints the
digest.

A [deploy](#deploying) or [preview](#previewing) must run in the same container
as its build, so chain them:
`docker run ... --entrypoint sh <image> -c 'cfgb build --force --out dist && cfgb deploy --from dist'`.
[GitHub Actions](#github-actions) shows a complete workflow. Workers Builds
uses its own build image; see [Workers Builds](#workers-builds).

## Static hosts

For GitHub Pages and other static hosts, build with `--static`:

```sh
cfgb build --static --force --out dist --base-url https://example.github.io/blog/
```

`--static` writes HTML pages for `/` and for aliases that redirect in the
browser, since there is no Worker to choose a language. `--base-url` overrides
`site.baseUrl`, which is useful when a repository's Pages URL has a path.
Publish `dist/site/`.

In GitHub Actions, build with the [container image](#building-in-a-container).
The example blog's
[Pages workflow](https://github.com/ymmt2005/cfgb-example/blob/main/.github/workflows/pages.yml)
builds with it, checks links and publishes to GitHub Pages.

## Cloudflare Workers

On Cloudflare, the site is served by Workers Static Assets with a small Worker:

- `/` redirects each visitor to their language, from the language menu's cookie
  or the browser's preferences.
- Missing pages get the 404 page of their language.
- Aliases are redirects, and pages carry security headers.
- The site is served on the host name of `site.baseUrl`. The Worker's
  `workers.dev` address stays disabled.

### Setting up

1. Add the domain of `site.baseUrl` to your Cloudflare account.
2. Create a Cloudflare [API token](#api-tokens) that can deploy Workers.
3. Choose a Worker name. The first deploy creates the Worker and attaches the
   host name of `site.baseUrl` as its custom domain, with its DNS record.

`cfgb deploy` reads these environment variables:

| Variable | Value |
| --- | --- |
| `CFGB_CF_WORKER_NAME` | The Worker name |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` | The API token |

### Deploying

On the production branch (`deploy.productionBranch`, `main` by default):

```sh
cfgb build --force --out dist
cfgb deploy --from dist --dry-run
cfgb deploy --from dist
```

`--dry-run` checks the upload without publishing. It needs no API token, but
`CFGB_CF_WORKER_NAME` and `CLOUDFLARE_ACCOUNT_ID` must be set; placeholders
work.
`--from` is relative to the current directory.

Deploy uploads the built output as it is, including any change you made to it
after the build. Before uploading, it checks that:

- the current Git branch is the production branch;
- every article has a lead;
- no article's `publishedAt` or `updatedAt` is in the future;
- the output matches the toolchain of this CFGB release. Rebuild after
  upgrading CFGB.

Run `deploy` in the same environment as `build`, soon after it: the build
leaves its upload tools in a temporary directory, and the upload removes them.
Copying `dist/` to another machine and deploying there is not supported yet.

## GitHub Actions

A workflow in the blog repository can deploy the production branch and upload
each pull request as a [private preview](#private-previews). Set up the
[Worker](#setting-up) and, for previews, [Access](#setting-up-access) first.

### Repository settings

In **Settings → Secrets and variables → Actions**, add these repository
variables:

| Variable | Value |
| --- | --- |
| `CFGB_CF_WORKER_NAME` | The Worker name |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID |

In **Settings → Environments**, create an environment named `production`,
limited to the production branch under **Deployment branches and tags**, and
one named `preview`. Add the [API tokens](#api-tokens) and the Access service
token as environment secrets:

| Secret | `production` | `preview` | Value |
| --- | :---: | :---: | --- |
| `CLOUDFLARE_API_TOKEN` | ✓ | ✓ | The deploy token in `production`; the preview upload token in `preview` |
| `CFGB_CF_ACCESS_API_TOKEN` | | ✓ | The Access check token |
| `CFGB_CF_ACCESS_CLIENT_ID` | | ✓ | The service token's client ID |
| `CFGB_CF_ACCESS_CLIENT_SECRET` | | ✓ | The service token's client secret |

Environment secrets reach only the jobs that name the environment. Since
`production` accepts only the production branch, a pull request cannot use the
deploy token, even if it changes the workflow.

### Workflow

Save this as `.github/workflows/publish.yml`, replacing the image's tag and
digest, and `main` if your production branch differs:

```yaml
name: Publish

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

env:
  CFGB_IMAGE: ghcr.io/ymmt2005/cfgb:<tag>@sha256:<digest>

# Queue runs rather than cancel them, so that an upload is never stopped
# halfway.
concurrency:
  group: publish-${{ github.ref }}
  cancel-in-progress: false

jobs:
  deploy:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v7
      - name: Build and deploy
        env:
          CFGB_CF_WORKER_NAME: ${{ vars.CFGB_CF_WORKER_NAME }}
          CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
        run: |
          docker run --rm --user "$(id -u):$(id -g)" --volume "$PWD:/blog" \
            --env CFGB_CF_WORKER_NAME --env CLOUDFLARE_ACCOUNT_ID --env CLOUDFLARE_API_TOKEN \
            --entrypoint sh "$CFGB_IMAGE" -c 'cfgb build --force --out dist && cfgb deploy --from dist'

  # Pull requests from forks get no secrets, so they are skipped.
  preview:
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    environment: preview
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.pull_request.head.sha }}
      # cfgb preview names the preview after the current branch.
      - name: Name the branch
        env:
          HEAD_REF: ${{ github.head_ref }}
        run: git checkout -B "$HEAD_REF"
      - name: Build and upload the preview
        env:
          CFGB_CF_WORKER_NAME: ${{ vars.CFGB_CF_WORKER_NAME }}
          CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CFGB_CF_ACCESS_API_TOKEN: ${{ secrets.CFGB_CF_ACCESS_API_TOKEN }}
          CFGB_CF_ACCESS_CLIENT_ID: ${{ secrets.CFGB_CF_ACCESS_CLIENT_ID }}
          CFGB_CF_ACCESS_CLIENT_SECRET: ${{ secrets.CFGB_CF_ACCESS_CLIENT_SECRET }}
        run: |
          docker run --rm --user "$(id -u):$(id -g)" --volume "$PWD:/blog" \
            --env CFGB_CF_WORKER_NAME --env CLOUDFLARE_ACCOUNT_ID --env CLOUDFLARE_API_TOKEN \
            --env CFGB_CF_ACCESS_API_TOKEN --env CFGB_CF_ACCESS_CLIENT_ID --env CFGB_CF_ACCESS_CLIENT_SECRET \
            --entrypoint sh "$CFGB_IMAGE" -c 'cfgb build --force --out dist && cfgb preview --from dist'
```

- **Branches:** `cfgb deploy` and `cfgb preview` read the current Git branch.
  A pull request's run checks out a merge commit with no branch by default, so
  the preview job checks out the pull request's own commit and names its
  branch. The preview then gets the branch's [URL](#previewing).
- **One container per upload:** each job builds and uploads in the same
  `docker run`, because the upload reuses tools that the build leaves in the
  container. `--user` lets CFGB write `dist/` and read the checkout as the
  runner's user.
- **Queues:** runs of the same branch wait for each other. The production
  branch and each pull request have separate queues, so a production deploy
  can turn off preview URLs while a preview is checking them; re-run a preview
  that fails while production is deploying.
- **First runs:** the first production deploy creates the Worker, so it needs
  the deploy token's Admin permission, and previews fail with
  `E_PREVIEW_ACCESS` until it has run.
- **Upgrading:** change `CFGB_IMAGE` to the new tag and its digest.

To check links before publishing, build in a separate job first, as the example
blog's
[Pages workflow](https://github.com/ymmt2005/cfgb-example/blob/main/.github/workflows/pages.yml)
does, and make the deploy and preview jobs depend on it with `needs`.

Use either GitHub Actions or Workers Builds, not both. If the repository is
connected to the Worker in its **Settings → Builds**, disconnect it so that
pushes are not deployed twice.

## Workers Builds

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) can
build and deploy each push to the repository: the production branch to the
site, other branches as [private previews](#private-previews). Connect the
repository to the Worker, then set the following in the Worker's
**Settings → Builds**.

These commands have not yet run in a live Workers Build; read the first build
log closely.

### Variables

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

### Build command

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

### Deploy command

```sh
set -eu
printf '%s  %s\n' "$CFGB_SHA256" "$HOME/.local/bin/cfgb" | sha256sum --check --status
"$HOME/.local/bin/cfgb" deploy --from dist
```

### Preview command

```sh
set -eu
printf '%s  %s\n' "$CFGB_SHA256" "$HOME/.local/bin/cfgb" | sha256sum --check --status
"$HOME/.local/bin/cfgb" preview --from dist
```

Set the production branch in Workers Builds to `deploy.productionBranch`.
Workers Builds runs whatever is pushed to the repository with your API token,
so only trusted people should be able to push branches to it.

## Private previews

`cfgb preview` uploads a branch as a Worker preview and refuses to do so unless
Cloudflare Access protects it. The Worker must already exist, so deploy the
production site first, and it needs a `workers.dev` subdomain or a custom
preview domain for the preview URLs. A preview before the first production deploy fails with
`E_PREVIEW_ACCESS`. Each branch keeps its own preview URL. Previews
allow articles dated in the future, and still require leads.

### Setting up Access

CFGB checks Access but does not configure it. In Cloudflare Zero Trust:

1. Create an Access service token for CFGB's checks.
2. Create a self-hosted Access application whose destination is the Worker's
   previews (the `preview_worker` destination type, for this Worker). In the
   dashboard, add a Workers destination, select the Worker, and choose its
   preview URLs.
3. Give it an Allow policy for the people who review drafts, and a Service
   Auth policy that accepts the service token. Do not add Bypass policies.
4. Save the application. Until it is saved, previews fail with
   `E_PREVIEW_ACCESS`.

Previews then need three more secrets:

| Variable | Value |
| --- | --- |
| `CFGB_CF_ACCESS_API_TOKEN` | An API token that reads Access applications and policies |
| `CFGB_CF_ACCESS_CLIENT_ID` | The service token's client ID |
| `CFGB_CF_ACCESS_CLIENT_SECRET` | The service token's client secret |

### Previewing

On any branch other than the production branch:

```sh
cfgb build --force --out dist
cfgb preview --from dist --dry-run
cfgb preview --from dist
```

The dry run reads the Worker and its Access application and policies through
the Cloudflare API, so it needs the API token and all three Access secrets. It
changes nothing, and its local `cf` dry run checks only the upload's
arguments. A real preview enables the Worker's
preview URLs, uploads, and checks that every preview host refuses anonymous
requests and serves the site to the service token. It prints the preview URLs
only after those checks pass; when they fail, it deletes the upload. A later
production deploy disables preview URLs again, and the next preview re-enables
them after the same checks.

A preview prints two kinds of URL:

```text
Private preview of branch my-draft: https://my-draft-my-blog.example.workers.dev/
Private preview of this upload: https://1a2b3c4d-my-blog.example.workers.dev/
```

The branch URL stays the same and serves the branch's latest preview. The
upload URL serves only this upload, and the next push gets another one.

Previews of merged or deleted branches are not cleaned up automatically.

## API tokens

Create custom API tokens rather than starting from Cloudflare's templates,
which grant much more. Workers Builds accepts only user tokens, created at
**My Profile → API Tokens**; elsewhere, such as in GitHub Actions, an account
token from **Manage Account → Account API Tokens** also works. Do not use the
token that Workers Builds offers to create, which can edit every zone, KV and
R2.

| Token | Permissions |
| --- | --- |
| Deploy (`CLOUDFLARE_API_TOKEN`) | Account → Workers → Edit, and Zone → Workers Routes → Edit for the site's zone. The first deploy creates the Worker and its custom domain, so it needs Workers → Admin instead of Edit; lower it to Edit afterwards. |
| Preview upload (`CLOUDFLARE_API_TOKEN` in the `preview` environment of [GitHub Actions](#github-actions)) | Account → Workers → Edit. A separate token keeps the zone permission away from branches that are not reviewed yet. |
| Access check (`CFGB_CF_ACCESS_API_TOKEN`) | Account → Access: Apps and Policies → Read. Add Access: Groups → Read when a Service Auth policy uses a group, and Access: Service Tokens → Read when a policy names the service token by ID. |

Workers → Edit replaces the legacy Workers Scripts → Edit. Grant it on the
whole account rather than on selected Workers: a Worker can be selected only
once it exists, and Cloudflare's per-Worker roles do not cover custom domains.
Limit zone permissions to the site's zone.

Keep tokens in the secret store of whatever runs the command; never commit them
or put them in `cfgb.yaml`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | A content, output or deployment check failed, or you declined to replace the output |
| 2 | Invalid usage, settings or toolchain |
| 3 | An I/O or network failure |

Most error messages start with a code such as `E_LEAD_REQUIRED`.
