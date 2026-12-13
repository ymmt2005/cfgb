# Development

CFGB is a Go CLI that embeds an Astro renderer, a Cloudflare Worker and their
pinned dependencies. `cfgb build` copies the renderer into a fresh temporary
directory, installs its locked dependencies with `npm ci`, and renders the blog
repository there, so blog repositories never contain framework files.

Coding agents follow [AGENTS.md](../AGENTS.md), which also records the project's
rules for errors, files and tests.

## Repositories

| Repository | Contents |
| --- | --- |
| [cfgb](https://github.com/ymmt2005/cfgb) | The CLI, renderer, Worker, editor and schemas |
| [cfgb-example](https://github.com/ymmt2005/cfgb-example) | An example blog, and the expected pages, sitemap and search results that CFGB's tests compare against |
| [cfgb-action](https://github.com/ymmt2005/cfgb-action) | The GitHub Action that installs a verified CFGB release |

## Layout

| Path | Contents |
| --- | --- |
| `cmd/cfgb/` | Commands and flags |
| `internal/build/` | Build, deploy and preview |
| `internal/config/`, `internal/frontmatter/` | `cfgb.yaml` and article front matter |
| `internal/hatena/` | Hatena Blog migration |
| `internal/worker/` | The generated Worker |
| `renderer/` | The embedded Astro project; see [its README](../renderer/README.md) |
| `editor/` | The [browser editor](../editor/README.md) |
| `schemas/` | JSON Schemas for editors |
| `scripts/` | Link checking and release helpers |
| `docs/releases/` | Release notes |

## Testing

Use the Node.js and npm versions that [building](hosting.md#building) needs.

```sh
go build ./...
go vet ./...
go tool staticcheck ./...
go tool errcheck -blank -ignore 'fmt:a^' ./...
go test ./... -skip '^(TestExample(Corpus|StaticHost)|TestHatenaCorpus(Plan|Apply))$'
```

The renderer tests:

```sh
npm --prefix renderer ci
node --test renderer/tests/*.test.mjs
```

The browser tests run Playwright with Chromium:

```sh
(cd renderer/tests/browser && npm ci && npx --no-install playwright install --with-deps chromium)
node --test renderer/tests/browser/*.test.mjs
```

The example acceptance test builds cfgb-example and compares its pages,
sitemap and search index with the expected results stored there. CI checks out
the commit in `CFGB_EXAMPLE_REF` of `.github/workflows/ci.yml`; move that pin
when a change needs a new example.

```sh
CFGB_EXAMPLE=/path/to/cfgb-example CFGB_REQUIRE_EXAMPLE=1 \
  go test ./internal/build -run '^TestExample(Corpus|StaticHost)$' -count=1
```

Add `CFGB_REQUIRE_SEARCH=1` to run the search queries in a browser as well.

The Hatena migration replays a recorded corpus in
`internal/hatena/testdata/corpus/`:

```sh
CFGB_REQUIRE_EXAMPLE=1 go test ./internal/hatena -run '^TestHatenaCorpus(Plan|Apply)$' -count=1
node --test renderer/tests/hatena-migration.test.mjs
```

CI also checks every link in the built example with
[lychee](https://lychee.cli.rs/), installed with aqua at a pinned version and
checksum:

```sh
aqua install
node scripts/check-links.mjs /path/to/dist/site https://example.invalid --config .github/lychee.toml
```

Add `--online --output external-links.md` to check external links too.

## Releasing

`internal/version/version.go` holds the release version. To release, open a
pull request that changes its `Version` and adds the release notes as
`docs/releases/<version>.md`.

When that pull request is squash-merged into `main`, the release workflow sees
the version change. It tests the code, tags the commit, builds the assets with
GoReleaser using the notes as the release body, checks the binary's reported
version, and publishes an immutable release with attestations. To retry a
failed release, rerun the same workflow run.

After publishing, the release workflow calls the container image workflow
(`.github/workflows/image.yml`). It verifies the release's Linux binaries and
builds a `linux/amd64` and `linux/arm64` image from them with
`docker/Dockerfile`, filling its npm cache from the tagged renderer lockfile.
It pushes the image by digest, runs `scripts/test-image.sh` on each platform
(build the example corpus and dry-run a deploy with networking disabled), then
tags the tested digest `ghcr.io/ymmt2005/cfgb:<tag>` and attests its
provenance. To build the image for an existing release, or to rebuild it, run
that workflow by hand with the tag. CI builds and tests the `linux/amd64` image
from the source on every pull request.

GHCR creates the package as private on its first push. Make it public once, in
the package settings on GitHub, so that anyone can pull the image.
