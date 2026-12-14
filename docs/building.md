# Building

`cfgb build` renders the site into an output directory. Publish it on any
[static host](#static-hosts), or upload it to [Cloudflare Workers](cloudflare.md).

## Running a build

```sh
cfgb build --out dist
```

The output directory holds:

| Path | Contents |
| --- | --- |
| `site/` | The static site: pages, images, feeds, sitemaps and the search index |
| `worker/index.js` | The Cloudflare Worker that picks a language for `/` |
| `build-manifest.json` | Versions and the published articles, for `deploy` and `preview` |
| `markdown-index.json` | The site settings, such as the languages and the content, topics file and link-card locations, for the [browser editor](editor.md), with the build's routes and link cards |

`--out` is relative to the directory of `cfgb.yaml` and defaults to `dist`.
CFGB replaces it entirely, so choose a path whose contents can be deleted. When
it exists, CFGB asks before removing it; `--force` (`-f`) skips the question for
automation.

Building needs Node.js 26.12.0 or newer and npm 12 or newer. CFGB installs its
pinned renderer dependencies in a temporary directory, not in your repository.

## Static hosts

For GitHub Pages and other static hosts, build with `--static`:

```sh
cfgb build --static --force --out dist --base-url https://example.github.io/blog/
```

`--static` writes HTML pages for `/` and for aliases that redirect in the
browser, since there is no Worker to choose a language. `--base-url` overrides
`site.baseUrl`, which is useful when a repository's Pages URL has a path.
Publish `dist/site/`. To build and publish to GitHub Pages from a workflow, see
[GitHub Actions](github-actions.md#github-pages).

## Building in a container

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

A [deploy](cloudflare.md#deploying) or [preview](cloudflare.md#previewing)
must run in the same container as its build, so chain them:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/blog" \
  --env CFGB_CF_WORKER_NAME --env CLOUDFLARE_ACCOUNT_ID --env CLOUDFLARE_API_TOKEN \
  --entrypoint sh ghcr.io/ymmt2005/cfgb:<tag> -c 'cfgb build --force --out dist && cfgb deploy --from dist'
```

[GitHub Actions](github-actions.md#cloudflare-workers) shows a complete
workflow. [Workers Builds](workers-builds.md) uses its own build image instead.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | A content, output or deployment check failed, or you declined to replace the output |
| 2 | Invalid usage, settings or toolchain |
| 3 | An I/O or network failure |

Most error messages start with a code such as `E_LEAD_REQUIRED`.
