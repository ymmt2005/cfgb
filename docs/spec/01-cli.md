# CLI contract

The executable is `cfgb`. Global flags: `--config PATH` (default: nearest ancestor
`cfgb.yaml`, stopping at repository root), `--format text|json`, `--no-color`,
`--version`. `--config` accepts an exact file path and may appear before or after
the command. Resolve the `--config` selector itself from the invocation's working
directory when relative; a missing/invalid selected file is an error, not a
fallback to ancestor discovery. All content and output paths are relative to the
selected configuration directory, never the current working directory. The
one-time `import hatena inventory` reads no configuration, so its `--out` is
relative to the working directory. Keep the
repository containing that configuration as the rooted input boundary, including
when the selected configuration is an in-repository symlink. Decode configuration
YAML directly into the Go configuration struct with unknown-field rejection.
Use the YAML decoder's document/tag behavior; do not impose a separate AST or
JSON Schema gate on configuration loading. Reject out-of-root paths and symlink
escapes. Article front matter likewise decodes directly into its Go metadata struct,
with Go time fields. YAML-library behavior supplies conversions and errors;
loaders add no AST/tag/document or mandatory JSON Schema gate. The line reader
isolates the front-matter block and preserves valid UTF-8 article body bytes.
Source-file encoding checks reject malformed UTF-8 and remove a file-start BOM;
interior characters and line endings remain. Hash normalization follows
the domain contract: [AI summary input](05-ai.md#input-and-output-hashes) normalizes
body newlines; [migration source/target hashes](06-migration.md#assets-and-restart-safety)
use exact content bytes as specified there. Do not normalize artifact output bytes.

## Commands

| Command | Inputs/defaults | Effects |
| --- | --- | --- |
| `new --lang ja --slug SLUG TITLE` | Locale required; explicit ASCII slug when title cannot be slugified | Require clean Git worktree, create `post/<article-key>` branch and variant skeleton |
| `translate ARTICLE --to en --slug SLUG` | Article key, not ambiguous title | Create missing variant in same group; copy topics/title as placeholders; empty body and summary; never overwrite or translate with AI |
| `prepare [ARTICLE...] [--offline] [--refresh-links] [--dry-run]` | All variants if no selection | Report assets; fetch missing link cards unless offline; no LLM or commits |
| `validate [--authoring\|--publish] [--now RFC3339]` | Regular validation by default | Read-only structural and semantic checks |
| `build [--out DIR] [--force\|-f]` | Default `dist`; regular validation, embedded fixed toolchain | Confirm replacement of existing output unless forced; generate the site artifact; no upload |
| `deploy --from DIR [--dry-run]` | Supplied artifact and the current invocation's production target | Check publication conditions and deploy that artifact; no rebuild |
| `preview --from DIR` | Supplied artifact and the current invocation's non-production branch | Create/update a private Worker Preview; no rebuild |
| `summarize [ARTICLE...] [--changed-since REF] [--dry-run]` | Explicit selection or changed variants | Generate eligible summaries and sidecars; never automatically commit |
| `summarize ARTICLE --lang LOCALE --replace-manual` | One explicit variant | Deliberately replace a manual summary; flag never used in CI |
| `ai eval summary --corpus PATH --candidates PATH --out DIR` | Candidate config and review corpus | Generate anonymized review bundle; do not modify articles |
| `import hatena inventory --blog LOCALE=BLOG_ID... --out DIR [--force\|-f]` | Blogs from flags; authenticated online read; reads no `cfgb.yaml`, `--out` relative to the working directory | Confirm replacement of existing output unless forced; fetch paginated inventory, source and rendered snapshots |
| `import hatena plan --input DIR [--decisions DIR] --out DIR [--force\|-f]` | Inventory snapshot, reviewed decision files, `cfgb.yaml`; Node.js and npm as for `build` | Confirm replacement of existing output unless forced; stage proposed articles, URL/fragment map, owned assets, reports and `plan.json`; download only images decided as owned; no repository writes |
| `import hatena apply --plan DIR [--dry-run]` | Reviewed plan, `cfgb.yaml`, `migration/hatena/manifest.json`, hash preconditions | Write targets whose preconditions hold through staged files, a journal and renames; record successes in the manifest; report conflicts under `.cfgb-work/hatena/`; resume an interrupted apply from its journal |
| `hatena mark-moved --plan PATH --apply` | Separate reviewed remote edit plan | Explicit old-site update; never invoked by import |
| `migrate schema --to N [--dry-run]` | Supported schema migration | Require clean worktree, show diff; no silent migration |

`ARTICLE` is the POSIX path relative to `content.root/posts`, e.g.
`2026/2026-09-19-protobuf-guide`. Selection by article key includes every variant
unless `--lang` restricts it. Empty selection is a successful no-op, not “all”.
`summarize` requires selection or `--changed-since`; it does not surprise authors
by sending the entire repository. Deleted variants are omitted from generation
but still matter for link validation. Renames are detected by Git and reported.

`new` derives `<year>/<YYYY-MM-DD>-<slug>` in UTC, checks collisions,
and sets `publishedAt` to the UTC creation instant (`Z`). `site.timezone` is only
used for monthly archive classification. No future scheduling.
It prints the created branch and path, but makes no commit. The author must review
the date at publication. `translate` uses the current branch, sets a new locale
publication date, does not copy source aliases, ogImage or generated ownership,
and requires author review of title and summary. Translation tooling is v1
scaffolding only; `--ai` is reserved, not accepted.
Both commands write `summary: ""`, not a bare `summary:` key (parsed as null).
Empty content is scaffolding, not input for an AI summary; refuse generation from
an empty/whitespace-only body without writing a summary or ownership record.

## Validation modes

| Rule | `--authoring` | default | `--publish` |
| --- | --- | --- | --- |
| Decoder failure or an approved topic/path/date/URL/asset/link violation | Error | Error | Error |
| Missing, empty or whitespace-only summary | Warning | Error | Error |
| Summary value that cannot decode into the Go string field | Error | Error | Error |
| Valid future `publishedAt` | Warning | Warning | Error |
| Summary outside recommended length | Warning | Warning | Warning |
| Unknown generated sidecar version | Error | Error | Error |
| Missing link-card cache | Warning | Warning | Warning |
| Missing alt/unused/duplicate/large image | Warning | Warning | Warning |

`--now` is a test clock, never read from untrusted frontmatter. Production CI
does not override the clock. `updatedAt >= publishedAt`; publication requires
both timestamps not later than now. Warnings do not become errors implicitly.
Default `validate` is the final PR content gate after summary generation.

Apply mode-specific summary checks to the decoded Go string. A summary is missing
when absent or empty after trimming Unicode White_Space characters. Emit
`W_SUMMARY_REQUIRED` in authoring and `E_SUMMARY_REQUIRED` otherwise, without a
second length warning for that field. Values converted to strings by the decoder
are strings for these checks; only a decoding failure produces `E_SCHEMA` at the
loading boundary. The optional article Schema has its own string/newline rules;
those are not mandatory CLI checks. New runtime constraints require human approval.

## GitHub Action setup

`ymmt2005/cfgb-action` installs a verified, exact CFGB release and registers it on
PATH. Caller workflow `run` steps execute the CLI directly, retaining its argument,
diagnostic and exit-code contract. Setup inputs, outputs and release installation
are documented in the [Action repository](https://github.com/ymmt2005/cfgb-action#readme).

## Build and delivery

`build --base-url https://example.com/blog/` overrides `site.baseUrl` for this
invocation, including the hosting prefix, without editing the content settings.
Routes remain relative to the blog root; emitted navigation, media, metadata and
search URLs include the prefix. Output files stay directly under `site/`, ready
for the host to mount at that prefix.

`build --static` supports hosts without a Worker, including GitHub Pages. It emits
an entry page redirecting to the default language, HTML redirects for aliases,
and direct language links that also work without JavaScript. This mode has no
cookie/Accept-Language negotiation and uses the host's static 404 behavior.
The default build retains Worker locale negotiation and `_redirects` handling.


CFGB owns the embedded renderer, Worker, lockfile and artifact integration checks.
Content repositories require no package.json, Astro files, Cloudflare files or
custom executable build scripts. `build` creates a fresh workspace with
`os.MkdirTemp("", "cfgb-build-*")`, extracts implementation files there, stages
configured content, parses article front matter and
`topics.yaml` with `goccy/go-yaml`, and installs pinned dependencies. The
manifest records `filepath.Base` of that directory as `toolchainSessionId`.
`buildUUID` stays separate diagnostic metadata and does not name the workspace. A failed
build removes the workspace it created. A successful build retains it until
upload completion, upload failure, or disposal of the build environment. Deploy
and the preview command resolve it as
`filepath.Join(os.TempDir(), toolchainSessionId)` when they share that temp
directory. Rendering, Pagefind and artifact checks then run offline. No AI, metadata refresh,
remote image fetch or source mutation occurs. Node.js remains required in v1.
The [build runtime contract](10-build-runtime.md) defines bootstrap, runtime
requirements, retained toolchain sessions and diagnostic source metadata. Build
checks the actual Node range and requires npm >= 12 before
installing frozen dependencies. Its installed `cf` survives for the same
build's upload command, outside the content repository and deployable artifact.

`--out` may be inside or outside the repository; relative paths resolve from the
selected configuration directory. The caller is responsible for choosing an
entry whose contents may be removed. Do not reject overlaps with source,
configuration, branding, or Git inputs. Removing an input may cause a later
build step to fail; that does not undo the caller's output selection. Do not
resolve the selected entry to a symlink target and delete that target. An existing
directory, file, symlink, or dangling symlink at the selected path is removed as
that entry. After configuration and toolchain checks, `build` checks for an
existing entry with `Lstat`. If present, it warns on stderr with the resolved
output path and asks for confirmation on stdin. Only `y` or `yes`, case
insensitively and ignoring surrounding whitespace, proceeds. A blank, negative,
unrecognized response or empty end-of-input cancels with exit 1 before any output
or workspace changes. Confirmation read/write or inspection failures use exit 3
and preserve the output. A missing target does not prompt. `--force` / `-f`
skips confirmation and is intended for automation. The default target `dist`
follows the same behavior. Force does not skip configuration/toolchain checks.
`build` then removes the selected entry, stops if removal fails, and creates
`<out>/.tmp` before rendering. It does not keep an earlier artifact. The
complete `site/`, `worker/index.js`, `build-manifest.json`, and `markdown-index.json` are written
there, then moved into `<out>`. Success is reported only after that complete
artifact is in place. A failed build removes the incomplete directory. This
invocation deletes only the staging directory it created; a sibling `<out>.tmp`
is left alone. A missing link-card directory is an empty cache. Repository-relative inputs are read through `os.Root` on the
repository, including `cfgb.yaml`. Article assets are read through a child root of that article's
`assets` directory. Symlinks and `..` that stay inside the applicable root are
followed. Escapes fail at the rooted open, which keeps the build inside its
inputs. Copying has no fixed directory-depth limit. Detect a directory cycle by
comparing its filesystem identity with the current ancestor chain; a directory
reached independently through another branch may be copied again. Default build validation allows future
publication dates for previews but requires existing valid summaries.

The artifact contains `site/` (static assets), `worker/index.js` (bundled Worker),
`build-manifest.json` and a repository-relative `markdown-index.json` for the editor. The manifest records CFGB and renderer versions, the
toolchain workspace basename, required and observed runtime versions, completed
checks, the effective `baseUrl`, and the publication snapshot. That snapshot lists each variant's article
key, locale, slug, summary, and timestamps, so production deploy can apply the
current-time future-date rule. Source commit, source branch, the opaque build
identifier (`buildUUID`), provenance provider, and a dirty-worktree flag are
optional diagnostics. Build records each value the checkout or CI environment
supplies, including a Workers Builds branch on a detached checkout. A missing
value, a dirty worktree, or a difference between a diagnostic and the current
checkout still produces a successful build. Generated output stays out of the
dirty record. The selected `--out` directory is omitted as a literal path,
including when its name contains a Git pathspec metacharacter and when it is
unignored and already present before the build. A real article or
configuration edit is still recorded as dirty. A `git status` query that fails is recorded as
dirty while a commit and branch that were already read stay in the manifest.
The manifest carries no configuration, input, or output hashes.
Never include credentials or raw private source exports.

`deploy` and `preview` check required files, artifact-format compatibility,
completed checks, and the runtime versions needed to run the supported `cf`.
They upload the supplied artifact, including bytes an operator edited after the
build. CFGB does not rebuild the site and does not change those bytes. A
symbolic link in `site/` fails with `E_ARTIFACT` (see the runtime contract).
Production also validates the publication snapshot against the current time,
including future-date rejection. `deploy` requires the current invocation's
branch to equal `deploy.productionBranch` (default `main`); `preview` rejects
that branch. A wrong branch is `E_DEPLOY_TARGET`, exit 1. The guard uses this
invocation's branch. A diagnostic commit, branch, or build identifier in the
artifact may differ from the current checkout and from the production branch
tip. These checks supplement branch protection. CFGB treats CI artifact storage,
transfer, and the deployment environment as operator-trusted. Verification of
the CFGB executable remains the release and setup-Action contract.

Production and private-preview uploads are implemented. `--from` is required and relative to the
invocation's working directory. `--dry-run` runs the pinned `cf`'s upload
validation without a remote upload or API token, while retaining the toolchain.
For a preview, `cf` checks only the arguments of a dry run.
Preview `--dry-run` additionally performs read-only Access/Worker inspection and
requires API and readiness-service credentials; it never enables URLs or uploads.
Actual upload success/failure consumes the toolchain; preflight failures preserve
it. Missing same-environment sessions fail explicitly; upload-toolchain recreation
for transferred artifacts remains unimplemented.
The current configuration's `site.baseUrl` hostname selects the custom domain.
The artifact's recorded `baseUrl` selects the asset mount path and Worker-first
endpoints, including both slashless and slash-terminated prefixed roots; older
manifests without that field use the current configuration. The Worker delegates
asset requests unchanged, preserving the mount prefix.
For a prefix, staging copies assets beneath that path and keeps `_headers` and
`_redirects` at the Static Assets root. Supplied artifact bytes remain unchanged.

`CFGB_CF_WORKER_NAME` supplies the target Worker; `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` configure `cf`. Generate `cf` Build Output in a
disposable upload workspace from the artifact and trusted target settings.
Its `compatibilityDate` comes from release-pinned `workerCompatibilityDate`,
recorded in the artifact; v1 always generates `workersDev: false` and Static
Assets. Production deployment sets `previewUrls: false`. Preview enables Preview/Version URLs only after
verified Access coverage, using the Worker API before the artifact upload; the
production custom domain stays public. See the runtime contract.
Use the retained toolchain session's `cf`; temporary Build Output does not
reinstall or lose that toolchain. When `WORKERS_CI_COMMIT_SHA`,
`WORKERS_CI_BRANCH`, or `WORKERS_CI_BUILD_UUID` is available, record it as
diagnostic metadata, including a branch name on a detached checkout. A missing
or differing value leaves the build and the upload successful. Read-only Access
verification uses `CFGB_CF_ACCESS_API_TOKEN`. Post-upload checks use
`CFGB_CF_ACCESS_CLIENT_ID` and `CFGB_CF_ACCESS_CLIENT_SECRET`, accepted by a
reviewed Service Auth policy. Both API tokens and this service token are required
for preview dry runs, which inspect the existing Worker and Access applications.
Worker-scoped coverage must admit a compatible Service Auth token path. Explicit
token-ID policies may need Access: Service Tokens Read to resolve the client ID;
a compatible alternative policy can avoid that lookup. Runtime-dependent
conditions and the supplied secret are checked on actual preview requests.
Preserve the original branch when creating a Preview; the temporary workspace
must not change its identity. Use CFGB's pinned `cf` dependency, never an
unpinned npx download. None of these credentials becomes a visitor-runtime secret.

Private previews use `cf previews deploy --prebuilt --preview-name
<current-branch>` with the retained pinned toolchain and preview Build Output.
They do not attach a production custom domain. `cf` has no option to ignore a
dashboard Preview base configuration; CFGB does not create one. The deployment
ID that `cf` reports identifies the only deployment to remove on failure; if
`cf` fails before reporting it, that deployment is left in place. Ready URLs include the artifact mount path, preserving URL escaping. No
ready URL is printed until all returned branch/deployment hosts deny anonymous
requests and serve the supplied published asset bytes with service credentials,
or return the expected Worker locale/generated alias redirect. Redirect checks
compare status and same-site destination without following them.
Verification errors exit 3 with `E_PREVIEW_ACCESS`; cleanup errors are reported
alongside the original error. Earlier deployments are not deleted. Automatic PR
comments and closed-PR cleanup are not implemented.

Diagnostic codes: `E_ARTIFACT` for a missing required file, a corrupt artifact, or
an unsupported runtime requirement such as `workerCompatibilityDate`,
`E_DEPLOY_TARGET` for branch/target errors,
and `E_PREVIEW_ACCESS` for absent/unverifiable Access coverage. `E_TOOLCHAIN`
(exit 2) identifies missing/incompatible Node, npm, `cf` or toolchain sessions.
Publication content failures retain the same `E_*` codes as `validate --publish`. Missing build/upload prerequisites
are configuration failures (exit 2); remote upload failures and actual artifact
filesystem I/O failures use exit 3. Missing required artifact files use exit 1. Gate
violations use exit 1. Do not promote/upload a failed artifact.

## Errors and output

Exit codes: `0` success (including warnings), `1` validation failure or cancelled
output replacement, `2` invalid usage/configuration, `3` IO/network/provider
failure, `4` conflict/precondition
failure. Actual configuration filesystem errors (including a selected missing
file, permission failure or failed close), working-directory failures and temporary
workspace creation failures use exit 3. A missing configuration discovered by
ancestor search or a YAML decoding/usage error remains exit 2. JSON diagnostics use one object with `schemaVersion: 1`, `errors`,
`warnings` arrays and stable diagnostic objects `{code,path,line,message}`;
`line` may be null. Human messages may evolve; codes are the test contract.

Core codes: `E_SCHEMA`, `E_TOPIC`, `E_SLUG_DUPLICATE`, `E_DATE`, `E_FUTURE_DATE`,
`E_SUMMARY_REQUIRED`, `E_ASSET_MISSING`, `E_LOCAL_PATH`, `E_LINK_BROKEN`,
`E_TRANSLATION_GROUP`, `E_ALIAS_DUPLICATE`, `E_URL_COLLISION`,
`E_SIDECAR_VERSION`, `E_CONFLICT`, `E_PROVIDER_CONFIG`, `E_FETCH_UNSAFE`.
Warnings include `W_SUMMARY_LENGTH`, `W_SUMMARY_REQUIRED`, `W_FUTURE_DATE`,
`W_ALT_EMPTY`, `W_ASSET_UNUSED`, `W_ASSET_DUPLICATE`, `W_ASSET_LARGE`,
`W_LINKCARD_MISSING`. Collect independent errors; don't invent cascading results
from a file that cannot be parsed.

Hatena inventory codes: `E_HATENA_CREDENTIALS` (exit 2) for missing AtomPub
credentials, `E_HATENA_HTTP` (exit 3) for transport or HTTP failures after
retries, `E_HATENA_FEED` (exit 1) for an undecodable service document or feed,
a service document without a collection, an invalid collection or next URL, or
a pagination loop, and
`E_HATENA_DUPLICATE_ID` (exit 1) for one entry ID recorded with differing data.
Hatena plan codes: `E_HATENA_SNAPSHOT` (exit 1) for a missing, undecodable or
modified snapshot, `E_HATENA_DECISION` (exit 1) for an undecodable decision file
or a decision that contradicts the snapshot or `cfgb.yaml`, `E_HATENA_MANIFEST`
(exit 1) for an undecodable migration manifest or journal, and `E_HATENA_HTTP`
(exit 3) for a transport failure while downloading an owned image. Plan blockers
are recorded in `plan.json` without failing the command. Hatena apply codes:
`E_HATENA_PLAN` (exit 1) for a missing or undecodable plan or a staged file that
differs from it, `E_HATENA_BLOCKED` (exit 1) for a plan with blockers,
`E_HATENA_MANIFEST` (exit 1) for an undecodable manifest, journal or sidecar,
and `E_CONFLICT` (exit 1) after applying the other entries when targets were
left unchanged and reported.

Alias uniqueness is a semantic check on the decoded aliases, without a mandatory
Schema pass.
Duplicates within an alias array or across variants use `E_ALIAS_DUPLICATE`,
exit 1, in every validation mode. Alias values that cannot decode into the Go
slice use `E_SCHEMA`; optional Schema path patterns do not define loader failures.

## Safe writes and network

Mutations use sibling temporary files + rename; multi-file operations stage all
outputs and journal completion. Validate pre-write hashes to detect concurrent
edits. On conflict, leave current files untouched and emit reviewable proposals
outside content. Preserve YAML comments/key order with node-based updates.
Do not silently rewrite the whole document. Never execute Markdown, raw HTML,
article instructions, shell interpolation, or repository scripts to generate text.

Link-card extraction operates on the Markdown AST: only a top-level paragraph
whose single meaningful child is an external HTTP(S) autolink/bare URL is a card.
Labeled links, code, blockquotes and list items remain ordinary content. Use the
exact trimmed parsed URL (without fragment) as cache key; no query stripping or
canonical-URL rekeying. Cache filename is lowercase SHA-256 hex of those UTF-8
bytes. An absent cache falls back to a link. Metadata is text and HTML-escaped.

Fetcher contract: HTTP(S), ports 80/443 only, no userinfo; max 5 redirects,
10 seconds total, 2 MiB decompressed response. Disable environment proxy
inheritance. Resolve all A/AAAA records, reject any non-public address (including
loopback, RFC1918, link-local, mapped IPv4, multicast/reserved and metadata
endpoints), pin the approved address for connection while preserving Host/SNI,
and repeat validation per redirect. Block HTTPS downgrade. No ambient cookies or
Authorization on link metadata fetches. Tests must cover DNS rebinding, compressed
bombs, mixed DNS answers, and redirect to private hosts. Respect timeouts and
rate limits; failed refresh preserves the previous valid cache.

Assets: warn above 10 MiB, compare SHA-256 for duplicates, and never remove or
recompress originals automatically. A file is unused only after checking both
locale variants, raw HTML references, and ogImage. Remote images are permitted
but reported; they are not fetched by production builds.
