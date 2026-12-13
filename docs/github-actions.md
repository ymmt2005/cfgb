# GitHub Actions

Workflows run CFGB from its [container image](building.md#building-in-a-container),
which holds the tested Node.js, npm and renderer packages.

## GitHub Pages

Build with `--static` for a [static host](building.md#static-hosts) and publish
`dist/site/`. The example blog's
[Pages workflow](https://github.com/ymmt2005/cfgb-example/blob/main/.github/workflows/pages.yml)
does this with the image, checks links, and publishes to GitHub Pages; copy it
as a starting point.

## Cloudflare Workers

A workflow in the blog repository can deploy the production branch and upload
each pull request as a [private preview](cloudflare.md#private-previews). Set up
the [Worker](cloudflare.md#setting-up) and, for previews,
[Access](cloudflare.md#setting-up-access) first.

### Repository settings

In **Settings → Secrets and variables → Actions**, add these repository
variables:

| Variable | Value |
| --- | --- |
| `CFGB_CF_WORKER_NAME` | The Worker name |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID |

In **Settings → Environments**, create an environment named `production`,
limited to the production branch under **Deployment branches and tags**, and
one named `preview`. Add the [API tokens](cloudflare.md#api-tokens) and the
Access service token as environment secrets:

| Secret | `production` | `preview` | Value |
| --- | :---: | :---: | --- |
| `CLOUDFLARE_API_TOKEN` | ✓ | ✓ | The deploy token in `production`; the preview upload token in `preview` |
| `CFGB_CF_ACCESS_API_TOKEN` | | ✓ | The Access check token |
| `CFGB_CF_ACCESS_CLIENT_ID` | | ✓ | The service token's client ID |
| `CFGB_CF_ACCESS_CLIENT_SECRET` | | ✓ | The service token's client secret |

Environment secrets reach only the jobs that name the environment. Since
`production` accepts only the production branch, a pull request cannot use the
deploy token. The preview upload token is not as limited: Workers → Edit also
lets it upload a new version of the production Worker, and a pull request's
branch can change the workflow to do so. Anyone who can push a branch to the
repository can therefore publish to production. Give push access only to people
you trust with that, or add required reviewers to the `preview` environment so
that each preview waits for approval.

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
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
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
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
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
  branch. The preview then gets the branch's [URL](cloudflare.md#previewing).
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
- **Pinned actions:** the jobs receive deployment credentials, so refer to
  actions by full commit SHA, which cannot change, rather than by a tag such as
  `v7`.
- **Upgrading:** change `CFGB_IMAGE` to the new tag and its digest.

To check links before publishing, build in a separate job first, as the example
blog's
[Pages workflow](https://github.com/ymmt2005/cfgb-example/blob/main/.github/workflows/pages.yml)
does, and make the deploy and preview jobs depend on it with `needs`.

Use either GitHub Actions or [Workers Builds](workers-builds.md), not both. If the repository is
connected to the Worker in its **Settings → Builds**, disconnect it so that
pushes are not deployed twice.
