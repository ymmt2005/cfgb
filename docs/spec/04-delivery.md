# GitHub and Cloudflare delivery

This is the v1 delivery contract. Production `cfgb deploy` and private
`cfgb preview` uploads are implemented; automatic PR-preview orchestration and
authoring automation remain planned. Cloudflare is an optional host; `build --static` also supports hosts without Cloudflare services.
Git is the source of truth; AI runs only during authoring. The content repository
contains Markdown, data, assets and CFGB configuration. CFGB owns and embeds the
Astro renderer, Worker, dependency lockfile and tool configuration. Builds extract
these into a disposable workspace; they never scaffold framework files into the
content repository. Node.js is a documented build prerequisite.

## Workers Builds command boundaries

The Build command bootstraps a reviewed, pinned CFGB binary under
`$HOME/.local/bin/cfgb` before running the build. Deploy/Preview use the same
verified executable by absolute path; PATH exports need not survive command
shells. The [build runtime contract](10-build-runtime.md) defines the exact release
asset, independent SHA-256 pin, install sequence and retained toolchain session. CFGB
pins its renderer dependencies and Wrangler in its embedded lockfile; Worker
Previews require Wrangler **4.135.0 or newer**. Verify platform compatibility when
implementation starts and when upgrading the pinned toolchain.

| Workers Builds setting | Command | Responsibility |
| --- | --- | --- |
| Build command | Bootstrap block, then `"$HOME/.local/bin/cfgb" build --force --out dist` | Validate, render with Astro, build Pagefind, run integration checks, write the artifact manifest |
| Deploy command | Recheck binary hash, then `"$HOME/.local/bin/cfgb" deploy --from dist` | Check required files, runtime compatibility, and the publication gate; upload the supplied production Worker/assets |
| Preview command | Recheck binary hash, then `"$HOME/.local/bin/cfgb" preview --from dist` | Check required files, runtime compatibility, and the private-preview gate; upload the supplied branch preview |

The build command never uploads or invokes a deployment command. Deploy and
preview consume the supplied build artifact without rebuilding. Neither
command generates summaries, fetches link cards, or imports Hatena content.
After dependency installation, rendering and indexing must work with network
access denied. Assets, content and link metadata all come from Git.

The artifact contains `site/`, `worker/index.js`, `build-manifest.json` and
`markdown-index.json`. The Markdown index supports the optional editor. The
manifest records CFGB, schema, and toolchain versions, successful build checks,
the publication snapshot, toolchain requirements and observations, and the
workspace basename. Source commit, branch, build UUID, and provenance provider
are optional diagnostics. Workers Builds supplies those values when they are
present, including a branch name for a detached checkout. A missing or differing
value stays in the manifest only as a diagnostic and leaves the command
successful. The manifest carries no configuration, input, or output hashes.
npm >= 12 is
the default installer. `NODE_VERSION` must be Node 24.15.0 or newer on the Node
24 line, or Node 26.0.0 or newer. Node 25 is outside that set. These releases
bundle npm 11, so the build environment installs npm >= 12 separately. `PNPM_VERSION` applies only when `CFGB_PACKAGE_MANAGER=pnpm`, and that pnpm must be >= 11.
The selected package manager is checked at runtime. Node itself is not pinned by
the lockfile. The workspace is a fresh `cfgb-build-*` directory. Its basename is
`toolchainSessionId`. The installed Wrangler survives through the same build's
upload command, which finds the directory by joining `os.TempDir()` with that
basename, and the workspace is excluded from the deployable artifact. Actual upload
removes the workspace when it finishes or fails; preflight failures and dry runs
retain it.
Upload accepts the supplied artifact, including one from a dirty checkout and
one whose site bytes were edited after the build. Generated output stays out of
the dirty record. CFGB uploads those bytes without rebuilding or changing them.
Required files, artifact format, and the runtime versions needed for Wrangler
remain checks.

CFGB v1 treats CI artifact storage, transfer, and the deployment environment as
operator-trusted. The operator may publish an artifact they edited after the
build. An external digest or CI attestation may accompany that artifact; CFGB
does not require or interpret one for site files. Transferred artifacts use the
same required-file, runtime, publication, and target checks. Verification of the
CFGB executable remains the release and setup-Action contract.

Build uses default validation, which permits future publication timestamps; it
must still reject missing summaries. Production deploy checks
publication timestamps from the artifact snapshot against the current time. The
current invocation's branch must equal `deploy.productionBranch`
(default `main`). A future-dated change can have a private preview while its final
`validate --publish` merge check fails. Preview requires a non-production branch.
Use the trusted environment variables defined in the CLI specification for the
Cloudflare account, Worker target and upload token. Do not commit credentials or
account-specific deployment configuration. CFGB generates temporary Wrangler
configuration for the reviewed deployment target; authors do not run Astro,
Pagefind or Wrangler directly.
The generated config uses release-pinned `workerCompatibilityDate` as its
top-level `compatibility_date` and always includes `workers_dev: false` and
`previews: {}`. Production deployment sets `preview_urls: false`. Private
preview enables Preview/Version URLs only after the mandatory Access verification
below.
Assets remain top-level. See the runtime contract for the required fields;
the date is never derived from the build/deploy clock, and an empty Preview
object does not replace the Access checks below.

The configured production origin is canonical. For an apex deployment, redirect
`www` at the host/zone layer while preserving path/query, and disable
the alternate production workers.dev origin through the explicit config setting.
Preview/Version URLs remain disabled in the current production uploader. When
the private-preview command enables `preview_urls`, Access protection
must cover both Preview and Version URLs independently of the production domain.
Do not redirect previews to production. Deployed source-commit metadata is
diagnostic. Retain platform rollback to the last good Worker version. Runtime has no AI or Hatena credentials.

## GitHub Action setup

Use `ymmt2005/cfgb-action` once per GitHub job to install a verified CLI and
register it on PATH. Pin the Action to a full commit SHA and its `cfgb-version`
input to the same exact CLI release used by Workers Builds.
The Action selects the runner asset and verifies the immutable release and its
GitHub release attestation before execution. Workers
Builds retains its independent `CFGB_SHA256` pin for the Linux/amd64 asset.
Execute preparation, summary generation, validation and build directly in workflow `run` steps.
See the [Action documentation](https://github.com/ymmt2005/cfgb-action#readme) and [usage examples](https://github.com/ymmt2005/cfgb-action/blob/main/docs/usage.md).
Caller workflows own checkout, job permissions, trusted configuration, runtime
prerequisites, concurrency, bot commits and latest-head merge checks. CLI step
failures must fail the corresponding required checks. The Action only installs
CFGB and provides verified version/path outputs.

Workers Builds continues to deploy in the default architecture and invokes CFGB
directly. If upload ownership is explicitly moved to GitHub, use direct CLI `run`
steps with the same artifact/publication/Access gates. Do not enable both deployment
owners for the same target.

## Trust boundary and PR lifecycle

Direct pushes to any same-repository branch are restricted to trusted maintainers
and narrowly scoped automation acting for them. This is a security boundary:
Workers Builds executes the pushed branch before any later PR approval. Review
configuration, workflow and tool-version changes before pushing them to an
automatically built branch. PR branch protection alone is not a deployment gate.
This boundary concerns who may cause credentialed build/deployment execution.
Site artifacts are uploaded as the operator supplied them.

External contributors use fork PRs. Fork jobs are read-only, receive no privileged
credentials and create no automatic preview. A maintainer can review and transfer
a change to a trusted same-repository branch before previewing it. If untrusted
same-repository push access is needed later, change this trust model first and
use a gated deployment pipeline, such as GitHub Actions with a protected
Environment; do not assume the automatic Workers Builds setup enforces that gate.

1. Run read-only `validate --authoring` checks on the PR head with `contents: read`,
   no secrets and no persisted checkout credentials. Summary checks use the
   decoded Go string; decoder failures are errors, and missing/empty summaries
   are warnings in this mode. Do not impose a separate raw-YAML type gate.
2. For trusted authoring automation, use a reviewed pinned CFGB release and
   trusted configuration. Generate only eligible summaries; protect human edits.
   Use trusted base-branch configuration/prompts, never PR scripts. Restrict writes
   to selected variants' summaries, sidecars and link-card caches. Re-read the head
   before writing, cancel on concurrent changes, and push normally without force.
   Commit the generated diff using a scoped GitHub App token. Do not assume
   `GITHUB_TOKEN`-generated activity automatically reruns checks.
3. Guard against stale heads and bot loops. A generated commit changes the head,
   so final required checks must run on that new commit. Uploading an artifact
   does not require its recorded commit to equal that head.
4. Final required checks include default validation, `validate --publish` and
   build integration checks. Production publication uploads the artifact supplied
   by the build when the current invocation's branch equals
   `deploy.productionBranch`. Other branches use the Preview
   command and Access gate. Align Workers Builds' production-branch setting and
   protected Git branch with this reviewed configuration (default `main`).

Workers Builds owns the timing of deployment, using the separate commands above.
GitHub checks protect merging; they do not silently gate every branch build.
Require `content-validation` and the actually observed Cloudflare preview check
context on the latest head; do not guess its display name. Use per-PR concurrency
and cancel stale jobs. Provider failures preserve files; unchanged bot output ends
the loop. Require review of generated diffs as appropriate. No independent time
scheduler publishes future timestamps. Never execute fork code with secrets via
`pull_request_target`.
Cloudflare upload credentials and AI credentials belong to separate, least-scope
trusted jobs. Content files and PR-controlled configuration cannot choose tokens,
provider endpoints or deployment targets outside the trusted allowlist.

## Mandatory private preview

`security.previewAccess` is `true` in v1, including when omitted. `false` is a
configuration error, not an option for a public preview. The setting asserts a
requirement; it does not automatically provision Cloudflare Access policies.

The standard configuration is Worker-level previews-only Access: a self-hosted
Access application with destination `type: preview_worker` and the actual target
`worker_id`. Provision the Worker identity and reviewed Access policy before the
first draft upload. This covers its Preview/deployment URLs across workers.dev
and custom Preview hosts, including future URLs; a Preview URL need not already
exist for the preflight to verify the Worker-level policy. Keep production public.

Before an upload that enables Preview/Version URLs or creates a private preview,
resolve the target Worker in the trusted account and verify the
Access application's destination and effective reviewed policies, including the
absence of a public bypass. `CFGB_CF_ACCESS_API_TOKEN` supplies read-only Access
application/policy inspection; it is separate from the upload token and never a
runtime secret. Missing coverage, wrong Worker identity, unsafe policy or inability
to inspect it fails with `E_PREVIEW_ACCESS` before upload. An Access policy on the
production hostname alone is insufficient. CFGB verifies but does not provision
or modify Access policies.

The implemented command reads all application/policy pages and checks any
hostname/path applications that can override Worker-level coverage, including
future preview names. Public path overrides, bypass policies and unverifiable
policies fail closed. Service Auth must require verifiable token or certificate
credentials, directly or through inspected groups; a network-only or Everyone
rule cannot prove authentication. Human Allow policies retain Access sign-in.
Worker-scoped coverage must also have a Service Auth path compatible with the
readiness service token; human-only, deny-only, certificate-only and definitively
mismatched/excluded-token coverage fail before URL changes or upload. Explicit
token-ID policies use a read-only service-token metadata lookup to map the
configured client ID to the policy token ID. A definite Include alternative or
a separate compatible policy can satisfy the requirement without that lookup.
Include alternatives do not waive Require or Exclude checks. Group Include/Require/Exclude rules
are inspected too. Client-secret validity, network/device conditions and actual
hostname overrides remain post-upload request checks. A private policy on an
unrelated future hostname does not require a readiness-token grant.
The read-only inspector never provisions or changes Access resources.

`CFGB_CF_ACCESS_CLIENT_ID` and `CFGB_CF_ACCESS_CLIENT_SECRET` provide a dedicated
Access service token for readiness checks. They are build-time secrets, not
Worker bindings. `preview --dry-run` performs the same metadata inspection and
local Wrangler validation with no URL-setting change or upload. A real preview
then enables the Worker's Preview URL setting through the Worker API while
keeping production `workers.dev` disabled. Production deploy still disables
Preview/Version URLs, so a later preview repeats the gate before enabling them.

Hostname-specific policies remain advanced configurations, requiring proof that
all prospective Preview/deployment/alternate hosts and all paths are protected
before upload. If future URL coverage cannot be established, refuse preview and
use Worker-level protection. Do not print an unprotected URL as a ready preview.

After upload, check that anonymous requests are denied and authorized requests
succeed for HTML, images, feeds and Pagefind assets on every exposed hostname.
Report readiness only after these checks pass. If post-upload verification fails,
attempt to delete the deployment tagged for this upload attempt, return failure and
report cleanup failure separately. The pre-upload gate remains mandatory.
Earlier branch deployments are retained; automatic closed-PR cleanup is not yet
implemented. Verification uses HTTPS without following redirects or forwarding
service credentials to a different origin. It checks generated published files
(excluding Static Assets control files and special 404 pages), including HTML,
images, feeds and Pagefind, against the supplied bytes. The Worker entry path
(including its slashless prefixed form) must return a locale-home 302; generated
same-site aliases must return their recorded 301 destination. These redirects
are verified without following them and still require anonymous denial. Static
fallback entry/alias documents are not mistaken for byte-serving routes.
Ready URLs include the artifact's escaped mount path and trailing slash.
Production is public; preview visibility never changes canonical URLs or makes
content committed to public Git private. Clean up previews for closed PRs;
noindex and URL obscurity are not access control. Credentials and private drafts must not
be committed to a public content repository.

## Locale Worker and Static Assets

CFGB's embedded Worker handles only locale negotiation. Generated Wrangler
configuration uses selective `run_worker_first` for `/` and `/__locale`, binds
`ASSETS`, sets `html_handling = "auto-trailing-slash"` and
`not_found_handling = "404-page"`. All other requests use Static Assets routing;
if a request reaches Worker code it delegates to `ASSETS.fetch(request)`
unchanged. Prefixed deployments mount files at their public URL paths, so
delegation must preserve the hosting prefix. Both the slashless and
slash-terminated prefixed roots use Worker-first locale negotiation.

- `/` is a runtime route, with no generated root `index.html`. It returns a **302**
  redirect to `/<locale>/`: valid locale cookie first, then supported
  `Accept-Language` ranges by descending quality (exclude `q=0`; the parameter
  name is case-insensitive, so `Q=0` is the same exclusion), then configured
  default locale. Browser ranges such as `en-US` may negotiate the configured
  content language `en`; this does not add `en-US` to the supported catalog.
  Explicit language selections and cookie values require an exact, case-sensitive
  configured identifier. Preserve deterministic tie handling. Emit `Cache-Control:
  private, no-store` and `Vary: Cookie, Accept-Language` so negotiation is not
  shared-cached. No cookie is set merely by negotiation. Locale URLs are never
  redirected according to browser preference.
- `GET /__locale?lang=<configured-locale>&next=<local-path>` validates a configured locale, sets
  the `cfgb_locale` cookie and returns **303**. This release configures `ja` and `en` only. Cookie attributes are `Secure`,
  `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age=31536000`. Reject unsupported
  methods/locales; invalid or absent `next` falls back to the selected locale
  home. Accept only a same-site absolute path beginning with a single `/`;
  reject schemes, network-path URLs, backslashes and control characters. Require
  the path to resolve to a local route registered in the selected locale;
  otherwise use its home. The header selector uses GET links and works without JS.
  These responses also use `Cache-Control: no-store`.
- Static Assets resolves localized 404 pages using the nearest generated
  `/ja/404.html`, `/en/404.html` or bilingual `/404.html`, returning **404**.
  Fallback pages contain localized home and search links. Do not implement a
  second Worker locale-404 algorithm or SPA fallback.

Test browser navigation separately from fetch/curl requests. Static Assets'
non-navigation miss behavior can reach the Worker; `ASSETS.fetch` must preserve
its response and status. Missing images or scripts must not become successful
HTML pages. Verify HEAD returns the correct status and headers without a body.

`tests/expected/static-routes.json` lists emitted public routes, including feeds,
search and sitemap resources. `worker-routes.json` describes runtime endpoints;
`fallbacks.json` describes generated 404 assets and miss behavior. Alias redirects
are separate. Runtime endpoints, error pages, aliases and search pages are not
article canonical URLs and are excluded from the sitemap as specified in the
content contract. Preview metadata always uses configured production canonical
origin, never the temporary preview origin.

## Headers and browser behavior

CFGB generates `_headers` for static responses and `_redirects` for approved
same-site aliases. Worker redirects/errors set their own headers; static
`_headers` does not apply to them. Set nosniff, strict-origin-when-cross-origin,
DENY framing and disabled camera/microphone/geolocation. Apply a CSP consistent with local fonts,
assets, code-copy, Pagefind and Mermaid behavior; no content-time remote scripts
or fonts. Image sources are the site itself, data URLs, and HTTPS, so a remote
article image that the build does not fetch can still load. Frame sources are
likewise the site itself and HTTPS, so a reviewed iframe embed of another HTTPS
site in authored HTML can render; a page of the site itself still cannot be
framed, because of the framing rule below. Scripts remain limited to the site. "DENY framing" above means the
site itself cannot be framed (`X-Frame-Options: DENY`, `frame-ancestors 'none'`). Specify permitted inline-script/style handling during renderer
implementation, prefer generated script hashes, and test both themes, keyboard
access and no-JS fallbacks. No tracking cookies or analytics by default; analytics
is a future explicit opt-in.

The renderer and generated Worker share the release's baseline header definition
in `renderer/src/lib/security-headers.json`. Every Worker-created response uses
that policy, including redirects and method/locale/not-found errors, while
retaining endpoint-specific cache, cookie, `Vary`, `Location` and `Allow` headers.
Responses delegated to Static Assets are returned unchanged; their `_headers`
rules apply there.

Cloudflare Access enforcement and ordinary cache/security headers are separate
checks. Validate all exposed preview hosts rather than assuming asset, feed or
search URLs inherit protection from the first HTML request.
