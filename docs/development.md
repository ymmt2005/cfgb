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

## Layout

| Path | Contents |
| --- | --- |
| `cmd/cfgb/` | Commands and flags |
| `internal/build/` | Build, deploy, preview and the editor's deployment |
| `internal/config/`, `internal/frontmatter/` | `cfgb.yaml` and article front matter |
| `internal/hatena/` | Hatena Blog migration |
| `internal/worker/` | The generated Worker |
| `internal/editorbuild/` | The editor build that release binaries embed |
| `renderer/` | The embedded Astro project; see [its README](../renderer/README.md) |
| `editor/` | The [browser editor](editor.md) |
| `schemas/` | JSON Schemas for editors |
| `scripts/` | Link checking and release helpers |
| `docker/` | The release container image |
| `docs/releases/` | Release notes |

## Testing

Use the Node.js and npm versions that [building](building.md#running-a-build) needs.

```sh
go build ./...
go vet ./...
go tool staticcheck ./...
go tool errcheck -blank -ignore 'fmt:a^' ./...
test -z "$(gofmt -l .)"
go test ./... -skip '^(TestExample(Corpus|StaticHost)|TestHatenaCorpus(Plan|Apply))$'
```

The schema tests also check the example's settings, topics and link cards
against the [schemas](configuration.md#editor-support) when cfgb-example is
checked out beside this repository or named by `CFGB_EXAMPLE`.

The renderer tests:

```sh
npm --prefix renderer ci
node --test renderer/tests/*.test.mjs
node --test scripts/tests/release.test.mjs
```

The browser tests run Playwright with Chromium:

```sh
(cd renderer/tests/browser && npm ci && npx --no-install playwright install --with-deps chromium)
node --test renderer/tests/browser/*.test.mjs
```

The example acceptance test builds cfgb-example and compares its pages,
sitemap and search index with the expected results in
[`internal/build/testdata/example/`](../internal/build/testdata/example/README.md). CI checks out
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
node --test scripts/tests/check-links.test.mjs
node scripts/check-links.mjs /path/to/dist/site https://example.invalid --config .github/lychee.toml
```

Add `--online --output external-links.md` to check external links too.

The [editor](editor.md) has its own tests. Its browser tests use the renderer's
Playwright installation above:

```sh
npm --prefix editor ci
npm --prefix editor test
npm --prefix editor run build:local
CFGB_EXAMPLE=/path/to/cfgb-example node --test editor/tests/browser.mjs
CFGB_EXAMPLE=/path/to/cfgb-example node --test editor/tests/preview-corpus.mjs
```

`preview-corpus.mjs` builds CFGB with Go and the example with `cfgb build`,
then shows every page of the example in the preview's frame, in the light,
dark and system themes. Each body must match the built page's, apart from
image processing and how code-block styles are delivered, with the same
computed styles; images must load at the build's sizes, and diagrams must be
drawn.

Release binaries embed the editor's Cloudflare build for `cfgb deploy-editor`.
`scripts/editor-archive.sh` builds it with placeholder settings into
`internal/editorbuild/files/editor.tar.gz`, which is not committed; a CLI built
without it reports that it has no editor. Build it, run the built Worker in
workerd, the Workers runtime, with Access and GitHub answered by fakes, and
check that `deploy-editor` stages it with every setting:

```sh
bash scripts/editor-archive.sh
node --test editor/tests/runtime.mjs
CFGB_REQUIRE_EDITOR=1 go test ./internal/build -run '^TestDeployEditor'
```

## Releasing

`internal/version/version.go` holds the release version. To release, open a
pull request that changes its `Version` and adds the release notes as
`docs/releases/<version>.md`.

When that pull request is squash-merged into `main`, the release workflow sees
the version change. It tests the code, tags the commit, builds the assets with
GoReleaser using the notes as the release body, checks the binary's reported
version, and publishes an immutable release with attestations. To retry a
failed release, rerun the same workflow run.

After publishing, the release workflow's `image` job builds a `linux/amd64`
and a `linux/arm64` image, each on a native runner, from the release's verified
binaries with `docker/Dockerfile`. It fills the npm cache from the release
commit's renderer lockfile, pushes each image by digest and runs
`scripts/test-image.sh` on it: build the example corpus and dry-run a deploy
with networking disabled. The `image-tag` job then tags one multi-platform
image made of the tested digests, `ghcr.io/ymmt2005/cfgb:<tag>`, and attests
its provenance. Rerunning the release workflow run rebuilds the image. CI
builds and tests both platforms from the source on every pull request.
