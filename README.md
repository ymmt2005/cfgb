# CFGB — Git-based Blog on Cloudflare

A Git-native publishing system for multilingual technical blogs.
CFGB is an independent open-source project and is not affiliated with Cloudflare,
Inc.

**Status: `cfgb build` renders content repositories with the embedded renderer and Pagefind search. `cfgb deploy` uploads an existing artifact to Cloudflare. `cfgb preview` uploads private branch previews after Cloudflare Access checks. `cfgb import hatena inventory` captures a local Hatena Blog snapshot for migration, `cfgb import hatena plan` proposes the migrated articles, and `cfgb import hatena apply` writes them.**

Cloudflare is optional. Build and publish `dist/site/` on GitHub Pages or another
static host with `--static`; rendering, search, social images, feeds and Mermaid
work without a Cloudflare account. Cloudflare hosting adds the locale Worker and
automated Worker/Static Assets upload and Access-protected branch previews.

The [visual mockup](design/mockup/README.md) is a browsable HTML prototype of the example blog and a visual reference for the implemented renderer. Search results there are labeled mock data.

The Go tool will manage Markdown, validation, migration, optional authoring-time
AI, and build/delivery. CFGB owns the renderer and Worker implementation and embeds
their sources/configuration/lockfile in its executable. Article repositories hold
content, assets and blog settings only. Node.js remains a build prerequisite.
Astro renders internally and Pagefind supplies static search. Hosting can use
Cloudflare Workers Static Assets with the generated locale Worker, or a static host. Git branches/PRs hold drafts; reviewed content on `deploy.productionBranch`
(default `main`) is published.
Visitors never invoke an LLM.

The [cfgb-action repository](https://github.com/ymmt2005/cfgb-action) owns the
setup Action: install a verified CFGB release and register it on PATH. Workflows
run CLI commands directly after setup. Action and CLI versions are independently
pinned. The Action selects the runner asset and verifies the immutable release
and GitHub release attestation. Its setup implementation is maintained separately.

## Build a site

Download the binary for your OS/architecture from [CFGB releases](https://github.com/ymmt2005/cfgb/releases).
Release assets are raw executables; Windows assets end in `.exe`. Verify the
immutable release and asset with `gh release verify` / `gh release verify-asset`.
Building also requires Node.js and npm compatible with the release's
`toolchain-requirements.json`.

```sh
cfgb build --out dist
# A static host mounted below a repository path:
cfgb build --out dist --base-url https://example.github.io/blog/ --static
```

Publish `dist/site/` with the static host. GitHub Actions can install the CLI
through [cfgb-action](https://github.com/ymmt2005/cfgb-action) before running build.
The selected `--out` entry is replaced; choose a path whose contents may be
removed. If it exists, CFGB warns with the resolved path and asks for `y`/`yes`
before removing it. Enter, a negative response, or empty end-of-input cancels the
build and leaves the entry unchanged. A missing target needs no confirmation.
For automation, use `cfgb build --force --out dist` (or `-f`) to skip confirmation.
Output confirmation and `--force` require v0.3.0 or newer; earlier releases replace
output without prompting. CFGB does not reject output paths overlapping
repository inputs.

The renderer generates article social-sharing PNGs and OpenGraph/Twitter
metadata. Article `ogImage` selects a local image; otherwise CFGB generates a
title card. Optional `site.image` in `cfgb.yaml` adds a shared branding mark to
fallback cards and generates PNG favicon and Apple touch icons:

```yaml
site:
  image: src/assets/site.svg
```

Social-sharing images and `site.image` require v0.3.0 or newer. The setting is
optional and adds no font or image downloads during rendering.

Mermaid fences render locally with [Pele](https://github.com/obsidianmd/pele).
Pele rendering requires v0.5.0 or newer.
Rendered diagrams offer **Expand diagram** for a view filling the window,
with zoom, fit, actual size, and scrolling controls. Full screen is available
where the browser permits it. Close the viewer or press Escape to return to the
article. These controls require v0.4.0 or newer.

The source supports Japanese (`ja`), English (`en`), Simplified Chinese
(`zh-Hans`) and Korean (`ko`). Enable languages and set their display labels in
`cfgb.yaml`; keep translated article variants in the same folder. The language
switcher uses a label for a single language, a toggle for a language pair and a
dropdown for larger language lists. It preserves article translations when
available. Chinese and Korean support requires v0.2.0 or newer.

## Optional Cloudflare deployment

`cfgb deploy` requires v0.5.0 or newer. Set `site.baseUrl` to your public URL and
provision its hostname's zone in Cloudflare. The deploy command configures that hostname as the Worker's
custom domain, including Cloudflare's domain/DNS setup. Configure these environment
variables in your local environment or trusted CI job:

- `CFGB_CF_WORKER_NAME`: target Worker name.
- `CLOUDFLARE_ACCOUNT_ID`: account owning the Worker and hostname's zone.
- `CLOUDFLARE_API_TOKEN`: token permitted to deploy that Worker and custom domain.

On the configured `deploy.productionBranch` (default `main`):

```sh
cfgb build --force --out dist
cfgb deploy --from dist --dry-run
cfgb deploy --from dist
```

`--from` is required and resolves relative to the current working directory.
Deployment uploads the supplied Worker and site files without rebuilding or
changing them, including any edits you made to the artifact. It checks the
publication snapshot for summaries and future timestamps. The current checkout's
branch controls the production gate; recorded commits, branches and dirty state
are diagnostics.

`--dry-run` uses the installed Cloudflare CLI, `cf`, to check the generated upload without
publishing and does not require an API token. It retains the build toolchain for
the real upload. Build and deploy must share the same temporary filesystem and use
a compatible Node version; deployment uses the build's pinned `cf` directly
and does not invoke npm.
An actual upload consumes that temporary toolchain on success or failure. A
missing session fails explicitly; recreating upload dependencies for transferred
artifacts is not implemented yet.

The Worker handles locale negotiation; Static Assets serves pages, media and
Pagefind with the generated headers, aliases and localized 404s. Prefixed sites
are staged at their artifact's hosting path without changing source bytes.
Production `workers.dev` hosting and Preview/Version URLs are disabled. Enabling
Preview/Version URLs is handled separately by the private preview command below.

## Optional private Cloudflare previews

Provision the target Worker and a reviewed self-hosted Access application with a
`preview_worker` destination pointing to its immutable Worker ID. Include a
Service Auth policy accepting a dedicated readiness service token, alongside
any human sign-in policies. CFGB verifies Access; it does not create or edit it.
See [the token recipe](docs/operator/cloudflare-tokens.md) for permissions.

In addition to the deployment variables above, supply build-time secrets:

- `CFGB_CF_ACCESS_API_TOKEN`: read Access applications and effective policies;
  also read groups when Service Auth policies use them, and service-token metadata
  when an explicit token-ID policy needs to be matched to the readiness client ID.
- `CFGB_CF_ACCESS_CLIENT_ID` and `CFGB_CF_ACCESS_CLIENT_SECRET`: the Access service
  token used to verify authenticated responses, separate from either API token.

On a non-production branch, build and preview in the same environment:

```sh
cfgb build --out dist
cfgb preview --from dist --dry-run
cfgb preview --from dist
```

`--from` and global `--config` work as for deploy. Preview allows future-dated
articles and still requires summaries. It preserves the current Git branch as
the Preview name, including on detached Workers Builds checkouts through
`WORKERS_CI_BRANCH`. A dry run reads Cloudflare metadata and runs a local `cf`
dry run, which checks only its arguments; it needs inspection credentials but
makes no remote changes.

After the Access gate passes, the command enables the Worker's Preview URLs,
keeps production `workers.dev` off, and uploads the existing artifact. It reports
branch/deployment entry URLs, including the escaped artifact mount path, only after anonymous denial and authenticated artifact
checks pass on every returned host. Worker locale redirects and generated alias
redirects are checked for their expected status and same-site destination without
following them; served assets retain byte checks. Failed checks attempt to delete only this
attempt's deployment. Production deploys continue to disable Preview/Version
URLs; the next verified preview enables them again. Both commands consume the
retained toolchain only once an actual upload begins. No Cloudflare credentials
are needed for ordinary builds or static hosting.

This does not install an automatic PR-preview workflow or closed-PR cleanup.
Live account provisioning and policy review remain operator responsibilities.

## Optional browser editor

The Milkdown editor shares CFGB's Markdown pipeline. Run it locally to save
reviewed changes to a checkout without credentials, or deploy it behind
Cloudflare Access to commit each draft to its own GitHub branch and pull request
through a GitHub App.
[Editor setup](editor/README.md)

## Hatena Blog migration

Migration from Hatena Blog is a one-time job, so its sources are command flags,
not `cfgb.yaml` settings. It starts with a read-only snapshot. Supply your
Hatena ID and the AtomPub API key from the blog's 詳細設定 (advanced settings)
page, and name each blog as `LOCALE=BLOG_ID`. The blog ID is the blog's
hatenablog domain, also for a blog that uses a custom domain:

```sh
export CFGB_HATENA_USER=<Hatena ID>
export CFGB_HATENA_API_KEY=<API key>
cfgb import hatena inventory --blog ja=example.hatenablog.com \
  --blog en=example-en.hatenablog.com --out .cfgb-work/hatena/inventory
```

The command only sends GET requests. It stores the raw Atom pages, each entry's
source and Hatena-formatted HTML with SHA-256 checksums, and `inventory.json`.
`--out` is relative to the working directory. The snapshot includes drafts, so
only its owner can read it; keep it outside the content repository or add
`.cfgb-work/` to `.gitignore`. A `hatena:` section left in `cfgb.yaml` from
earlier releases is now an unknown field: remove it and pass `--blog` instead.

Next, plan the migration in the content repository. Planning reads the snapshot
and optional reviewed decisions, and stages proposed articles without changing
the repository. Like `build`, it needs Node.js and npm:

```sh
cfgb import hatena plan --input .cfgb-work/hatena/inventory \
  --decisions migration/hatena/decisions --out .cfgb-work/hatena/plan
```

Review `review.md`, `candidates.yaml` and the staged articles under `content/`.
Copy the files in `proposed/` to the decisions directory, edit the slugs,
topics, summaries, translation pairs and image ownership, and plan again.
Then write the plan into the repository and commit the result:

```sh
cfgb import hatena apply --plan .cfgb-work/hatena/plan
```

Apply records each written article in `migration/hatena/manifest.json`, so
planning and applying again after a new inventory updates only articles nobody
edited since; others are kept and reported. See the
[implementation notes](docs/implementation/hatena.md).

## Implementation specifications

| Document | Scope |
| --- | --- |
| [Architecture](docs/spec/00-architecture.md) | Responsibilities, settled choices and implementation phases |
| [CLI](docs/spec/01-cli.md) | Authoring/build/delivery commands, validation modes, diagnostics and safe writes |
| [Configuration](docs/spec/02-configuration.md) | `cfgb.yaml`, defaults and schema versioning |
| [Content and rendering](docs/spec/03-content.md) | Frontmatter, identity, routes, Markdown, search and SEO |
| [Delivery](docs/spec/04-delivery.md) | GitHub PR preparation and Cloudflare production/private previews |
| [AI](docs/spec/05-ai.md) | Gateway adapter, hashes, manual-edit protection and evaluation |
| [Hatena migration](docs/spec/06-migration.md) | Inventory, pairing, links/assets, checkpoints and conflicts; [implemented inventory, plan and apply](docs/implementation/hatena.md) |
| [Acceptance](docs/spec/07-acceptance.md) | Traceable implementation gates and fixture semantics |
| [References](docs/spec/08-references.md) | Primary platform documentation reviewed for the design |
| [GitHub Action](https://github.com/ymmt2005/cfgb-action#readme) | CLI setup Action documentation, inputs/outputs and installation |
| [Build runtime](docs/spec/10-build-runtime.md) | Workers Builds bootstrap, Node/npm/`cf` lifecycle, and diagnostic build metadata |

[JSON Schemas](schemas/) are optional standalone/editor validation aids; YAML
loading uses typed Go decoding, without a Schema gate. Existing specification
rules are subject to the human-approval priority in [AGENTS.md](AGENTS.md).
See the [input-policy audit](docs/reviews/pr-3-policy-audit.md) for restrictions
whose explicit approval could not be verified. The [example repository](https://github.com/ymmt2005/cfgb-example)
contains synthetic Japanese/English content, original assets, cached link metadata,
and expected results for future tests. Fixture paths in the specifications refer
to that repository unless explicitly described as CFGB tool paths.

The personal reference site will use `https://ymmt2005.dev`. The reusable example
uses a reserved origin so its metadata cannot impersonate the real site. No
account resources, credentials or active deployment workflows are included.
The executable currently implements `version`, `build`, `deploy`, `preview` and
`import hatena inventory`; later commands are
documented design work.

## Releasing

`internal/version/version.go` is the source of truth for the CLI release version.
Bump its `Version` string and add reviewed Markdown notes at
`docs/releases/<version>.md` (for example, `docs/releases/v0.3.0.md`) in a PR.
GoReleaser uses that file as the release body; release-specific text belongs
there rather than in the workflow or `.goreleaser.yaml`. As in pbschema-lens,
the release workflow runs on `main` and compares that value with the parent
commit, assuming squash merges. An unchanged or development version skips
release setup and publishing.

For a version bump, the workflow checks that the notes file exists and is nonempty,
tests the code, pushes the matching tag, and
uses GoReleaser to build a draft. It checks the binary's reported version before
publishing the immutable release and verifying its attestation. Rerun the same
workflow run to retry a failed release; an existing published immutable release
is verified without being rebuilt. Toolchain metadata reads the same Go version
string. Failed runs can be retried through GitHub Actions without a separate
manual release trigger.

## License

This project, including its documentation, schemas and prompt specifications,
is licensed under the [Apache License, Version 2.0](LICENSE).
