# Renderer design and review boundaries

CFGB embeds the renderer and supplies it with a staged content snapshot and a
normalized metadata index. Public media is copied from that same staged content
root, so later edits/deletions in the live repository cannot change one renderer
input independently. Content repositories contain Markdown and assets.
The renderer does not parse front matter again or infer article identity from a
collection ID or an absolute filesystem path.

After configuration/toolchain checks, an existing output entry triggers a warning
with its resolved path and a stdin confirmation. Only `y`/`yes` proceeds;
cancellation leaves the entry untouched. Missing output needs no confirmation.
`--force` / `-f` bypasses confirmation for automation. Replacement still uses
`os.RemoveAll` on the selected entry, including when it overlaps inputs or is a
symlink. Failed-build cleanup starts only after confirmation and output reset.

Astro's content/image cache and Vite's dependency cache both live under the
invocation's `.astro/` directory. Vite has its own `cacheDir`; setting only
Astro's cache does not isolate it. Test workspaces may share installed dependencies
through symlinks, but they must not write a shared `node_modules/.vite` cache.
Actual renderer builds verify workspace-local Vite cache creation while running
in parallel.

## Hosting paths and static delivery

The path in `site.baseUrl` is the hosting prefix; `--base-url` can override it for
a build. Domain routes stay independent of the prefix. Shared URL helpers apply
it to emitted links/media and strip it when matching sitemap routes. Astro uses
the same base for processed images and bundled scripts; Pagefind receives it for
its bundle and result URLs. `--static` emits entry/alias redirect documents and
uses direct language links. The default mode still uses the locale Worker.
Browser tests serve only the prefixed mount, so accidental origin-root requests
fail. They exercise navigation, images, search, scripts and no-JavaScript redirects.

## Input boundary

Go isolates the front-matter block with a line reader and unmarshals it directly
into `frontmatter.Metadata`. Its fields are strings, string slices and Go time
values; all Go metadata consumers use those typed fields. Topics decode directly
into a typed topic/language/label map. The Markdown body goes to Astro after UTF-8 validation.
There is no YAML AST/map projection, document/tag policy or mandatory JSON Schema
validation in either loader. The optional article schema is a standalone/editor
aid, not the runtime definition of what a YAML loader may accept. The Astro shape
supplies collection types without adding nonempty/minimum-length gates.

The opening/closing `---` lines identify the front-matter block, including a BOM
before the opening delimiter. The YAML library handles decoding, conversions
and syntax errors. A shared text-input boundary rejects malformed UTF-8 before
YAML decoding or JSON serialization. A file-start UTF-8 BOM is removed; interior
U+FEFF characters and line endings remain. This explicitly requested encoding
check applies to configuration, topics, article front matter/body and all prose. Content failures carry a typed diagnostic (`E_SCHEMA`,
`E_SLUG_DUPLICATE`, or `E_TRANSLATION_GROUP`) and make `build` exit 1;
reader/filesystem errors remain I/O failures with exit 3. Other unverified restrictions are listed in the
[PR #3 policy audit](../reviews/pr-3-policy-audit.md); they are not evidence of
human approval. New correctness rules require explicit human confirmation under
`AGENTS.md`.

Go derives each post's `archive: {year, month}` with `site.timezone` and normalizes
publication/update timestamps to UTC. This keeps historical offsets containing
seconds out of machine timestamp serialization. Archive routes use those derived
fields, independently of visible dates. Static HTML renders a UTC fallback in
`time[data-cfgb-date]`; the shared browser/server date formatter then updates only
its text in the reader's timezone. Machine `datetime`, JSON-LD, Pagefind metadata
and RSS retain UTC instants. JavaScript never receives the site timezone.

The normalized index owns group identity, locale, source filename, and article
route. `content.ts` joins collection entries to that index. `content-urls.mjs`
uses the same index for source-to-route and source-to-media mappings. Home,
about, and aside have explicit media scopes.
Article keys are literal filesystem directory names, not public slugs. Media
URLs and Astro's stored importer paths encode each component so spaces, Unicode,
`#` and `%` retain their filename meaning. The source index and logical IDs keep
the original names.

## Markdown transformations

The shared Markdown package lives in `renderer/src/markdown`. Astro configures
its processor through `markdown.processor`. The browser editor bundles the same
package and remark versions. Syntax transforms annotate GitHub alert quotes and
Mermaid code fences while retaining markers, code meta and source URLs. Both
clients use the same CommonMark/GFM grammar. The editor serializes its document
before running the output pipeline in an isolated preview frame.

The shared output transform has three ordered stages:

1. Expand image and link references into independent consumers. CommonMark
   identifier matching and first-definition precedence apply. Preserve titles,
   children, author-supplied node data, and source positions.
2. Normalize consumer URLs. Article links resolve through source metadata.
   Asset links and raw HTML use public media URLs. Markdown images use safe
   workspace imports and Astro's image pipeline. Definitions themselves do not
   need URL rewriting once their consumers have been expanded.
3. Transform blocks: alerts, Mermaid fences, and cached cards. These transforms
   see already-resolved children, including reference-form links. Traversal
   follows replacement nodes, never detached subtrees.

The build writes `markdown-index.json` beside `build-manifest.json`. It contains
the CFGB version, configured locales, base URL, repository content root,
source-to-route and media entries, canonical routes and link cards. The index
uses the captured build data and repository-relative source paths. Astro maps
staged paths back to those keys and supplies its image-import adapter. The
editor supplies branch asset URLs and surfaces unresolved draft links as
diagnostics. The build artifact keeps the index outside the public site.

Local `./assets/...` references are file paths and reject query/fragment
suffixes. Decode filename components once, check containment, and encode the
public path once. Percent-encoded filename punctuation is supported. Heading
fragments on relative article links, and remote or public URLs, retain their
normal URL meaning. Unused definitions do not cause image imports.

Raw HTML `srcset` and preload `imagesrcset` use the same media URL policy for
every URL token as `src`, including local suffix/path rejection. A small URL-span
tokenizer follows the HTML srcset splitting rules, preserving descriptors,
spacing and comma-containing URLs (including data URLs). Descriptor validation
remains with the browser; the rewrite does not add or repair descriptors.
The existing HTML attribute editor handles entity decoding/re-escaping and
quote styles. Article, home, about and aside scopes share source metadata.
Language UI and date metadata come from the shared catalog for Japanese, English,
Simplified Chinese and Korean. The header uses a non-interactive label for a single
language, a segmented toggle for a language pair, and a native disclosure for a
larger language list. Article notices show all actual translations. Both work without JavaScript, while
browser enhancement adds Escape and outside-focus/click dismissal. Browser tests
exercise narrow layouts, native-language search and direct static-host destinations.

Tests inspect the actual built candidate URLs/files and Chromium's selected
images at different device pixel ratios and picture media-query breakpoints.

`image-paths.mjs` isolates a necessary Astro/Vite import adaptation: some valid
asset filenames cannot be used directly as Vite import specifiers. Copy image
bytes to safe names under the build-owned workspace. Astro then supplies
processed URLs and dimensions. These temporary imports are outside the content
repository and outside the deployable artifact. No final HTML rewrite is needed.
This adapter does not maintain an image-extension allowlist. Format support and
format errors belong to the installed Astro image pipeline; removing the CFGB
list does not promise additional formats beyond that pipeline.

## HTML and page assembly

`html-attributes.mjs` parses attributes with parse5 and edits only their source
value spans. It is shared by URL rewriting and aside ID namespacing. Avoid
serializing raw Markdown HTML fragments: an opening tag may be represented
separately from its visible text and closing tag. Preserve comments and literal
examples, quote styles, entities, namespaced attributes, and template contents.

Aside is rendered independently and its IDs and internal ID references receive
`aside-`. Article anchors remain stable. Layout-owned controls use `cfgb-` IDs
so ordinary heading IDs do not shadow the skip link or theme controls. Authored
HTML is trusted; this transformation is not a sanitizer. Full URL and ID
validation is still part of the later semantic validation milestone.

Astro's sitemap integration owns sitemap XML. The renderer supplies canonical
route membership and translation groups. Alias redirects exist only in
`_redirects`; no alias HTML is generated. Pagefind indexes title, summary, and
Markdown content on canonical articles. Navigation, TOC, aside, non-article
pages, and fallback pages are excluded. Publication metadata comes from the
`time` element's `datetime`, not a literal in Pagefind's attribute syntax.

## Browser behavior

Persisted theme choices are members of an explicit `Set`; inherited JavaScript
object properties cannot become theme values. The theme listbox is named by its
button and supports focus movement, selection, and Escape back to the button.
Storage failures do not prevent a visitor from changing the current page theme.
Pointer clicks outside the menu and keyboard focus leaving it dismiss the popup
without moving focus back to its trigger. Native fragment navigation has scroll
padding below the sticky masthead; mobile pages with a static masthead omit it.

The scroll observer groups desktop and mobile TOC links by heading ID in a
`Map`. It updates the stored elements directly instead of constructing a CSS
selector from authored anchors. Ordinary heading IDs such as `constructor` and
`__proto__` do not collide with JavaScript object prototypes.

## Tests and scope

Fast tests cover URL resolution and rejection, image staging, HTML attribute
edits, ID associations, locale mapping, and theme/search helpers. Parser tests exercise the actual Go struct decoder, tagged/scalar/list values,
reader errors and byte-preserved bodies. Optional schemas are separate from
loading; tests must not turn their constraints into implicit runtime rules.

Astro build tests inspect generated DOM, image dimensions and emitted files,
article and asset destinations, heading targets, cached-card behavior, layout
and aside composition, translations, and literal examples. The URL matrix also
builds a real Pagefind index and checks canonical article membership and
searchable title/summary text. The pinned example corpus goes through the actual
Go CLI, embedded extraction, dependency installation, Astro, and Pagefind.

Both the normal and prefixed static CLI builds consume the example's article
and sitemap expectation fixtures. Acceptance parses the complete sitemap index
and every referenced file, compares canonical URL sets and translation links,
checks source-based modification dates, and verifies the robots sitemap URL.
RSS is parsed for each configured locale and compared with source titles,
summaries, publication instants and ordering. Article HTML is parsed with Parse5;
canonical/alternate links, OpenGraph, Twitter and JSON-LD are checked against
the fixture URLs and source metadata. Sharp decodes the published PNGs and
compares declared dimensions with the explicit source image or fallback card size.
OpenGraph locale is compared with the retained renderer's language catalog;
each image URL must match its article's source identity through that renderer's
shared route function. Corruption cases include incorrect locale metadata and
swapped fallback-image URLs with otherwise consistent metadata and dimensions.
Deliberate mutations of the completed artifact prove that these checks reject
missing/duplicate/unexpected entries, incorrect dates/alternates, malformed
XML/JSON and inconsistent metadata. The metadata helper uses dependencies from
the build's retained toolchain, without requiring an installed source renderer.

With `CFGB_REQUIRE_SEARCH=1`, those same completed normal and prefixed static
artifacts are served with their generated security headers. The Go helper decodes
the pinned corpus's `tests/search/queries.yaml` and passes source metadata to
`renderer/tests/browser/corpus-search.mjs`. Chromium runs the real language WASM,
materializes every result, checks expected top-k inclusion or an empty result
set, and compares the complete article-only index and result metadata with
source. The rendered input, topic/year checkboxes and real result navigation are
also exercised. UI waits require the completed result list and materialized
results, including empty searches; a loading message containing the query is not
completion. Failure diagnostics include the query, message, available filters and
result URLs, together with browser runtime/resource errors even when an action
throws. A native-browser regression holds a real index response to exercise this
boundary. Checks fail on runtime/resource errors, CSP violations, remote
requests, incorrect locale selection or lost hosting prefixes. This is mandatory
in the `typescript` CI job, which installs the pinned browser dependencies.

To run corpus search locally from this checkout after browser setup:

```sh
CFGB_EXAMPLE=/path/to/cfgb-example CFGB_REQUIRE_EXAMPLE=1 CFGB_REQUIRE_SEARCH=1 \
  go test ./internal/build -run '^TestExample(Corpus|StaticHost)$' -count=1
```

`renderer/tests/browser/` builds a small actual site and serves its generated
HTML and scripts with the generated security headers, then builds the real
Pagefind index. Playwright covers theme, storage and scroll-observer behavior,
pre-interaction theme paint, real Pele SVG rendering of Mermaid syntax and native system-theme
changes, invalid-diagram recovery, native
Unicode clipboard copy, Japanese/English WASM search and result/fragment
navigation, empty-result recovery, skip-link keyboard navigation, native TOC
collapse/reflow, footnote round trips and menu focus departure. Desktop and
mobile viewports, reduced motion and JavaScript-disabled article navigation are
covered. Native popover and dialog command targets in authored aside HTML are
also exercised with JavaScript disabled; `itemref`, `popovertarget` and
`commandfor` follow namespaced IDs. Tests await observable state rather than fixed sleeps, and new cases
fail on runtime/resource errors or CSP violations. Browser APIs and libraries
are not replaced with test doubles. CI runs this Chromium suite on the Node
24/npm job; a mobile viewport is not a Safari/WebKit compatibility claim. The
browser-test package has its own pinned npm
lockfile and is not embedded or installed by `cfgb build`.

Mermaid fences render through the pinned, locally bundled Pele library, loaded
only on pages with diagrams. The synchronous render API keeps natural dimensions
and authored direction; label measurement uses the page's prose font after fonts
are ready. Pele's CSS properties map to the shared page palette, so system and
explicit theme changes update the existing SVG without a render queue. Source
stays available when JavaScript is disabled or rendering fails.

Rendered Mermaid diagrams have a localized expand control. A native modal fills
the viewport and provides zoom, fit, actual size, and native full-screen controls
where permitted. The toolbar shows controls without a generic diagram heading;
the dialog and scrollable area retain localized accessible names.
SVGs open at no less than natural size for readable labels;
fit is an explicit overview. The viewer moves the existing render target rather
than duplicating SVG IDs; source and CSS theme colors stay attached to that element.
Closing returns the target and keyboard focus to the article and exits any full
screen owned by the viewer. Browser acceptance exercises large-diagram scrolling, zoom and resize,
native full-screen entry/exit, theme changes during viewing, focus containment and
restoration, mobile layouts and localization, independent diagrams, and the
expanded fallback under a real fullscreen permissions policy. Invalid diagrams
and disabled JavaScript retain source without expansion controls.

Run the browser suite after installing renderer dependencies:

```sh
cd renderer/tests/browser
npm ci
npx --no-install playwright install --with-deps chromium
node --test *.test.mjs
```

Supported scenarios are based on the authoring contract. Local asset request
suffixes and an artificial Windows path supplied to a Linux renderer are not
positive conformance cases. Native paths continue to use Node's platform-aware
`path` implementation.

## Social images and icons

Article pages and static PNG endpoints share `social-images.mjs`. An explicit
`ogImage` is read from the captured content tree through the existing local-asset
resolver and converted to PNG by the pinned Sharp dependency, including SVG
rasterization and EXIF orientation. Missing or undecodable explicit sources fail
with article context rather than falling back to a generated card.

Without an explicit image, Sharp renders a title/branding card using the bundled
Noto Sans CJK JP font and optional `site.image`. Long text wraps and shrinks to
fit; title/branding text is escaped before Pango markup rendering. The font and
its SIL OFL license are embedded source assets, never published web fonts.
Font provenance and its checksum are recorded in `renderer/src/lib/fonts/`.
Building social images requires no font or image downloads.

`site.image` is captured through `os.Root` before rendering; the renderer receives
only its snapshot path. The same image produces square PNG favicon and Apple
touch icons with transparent padding. Omission keeps text-only cards and emits
no generated icons. The example's branding option is commented until consumers
select a release supporting the new setting; its CLI/release pins stay independent.

OpenGraph and Twitter cards share canonical image URLs, dimensions and alt text.
Article publication/modification metadata and BlogPosting image metadata use the
same normalized article data. Tests parse actual generated HTML, decode emitted
PNGs, inspect SVG/raster pixels and fallback branding, and verify prefixed icon
links, title/summary escaping, source errors and long multilingual text.

## Optional Cloudflare deployment

`cfgb deploy --from DIR` consumes the existing Worker and static assets without
rerendering. `--from` resolves from the invocation's working directory; global
`--config` selects the current deployment configuration. The current Git branch
must equal `deploy.productionBranch`; a detached Workers Builds checkout uses
`WORKERS_CI_BRANCH`. Artifact source diagnostics do not select the target or
require a matching commit/clean worktree.

Deployment checks the manifest format, completed render/Pagefind checks,
publication snapshot, actual Node runtime, and exact installed `cf`. Staging
rejects any symbolic link in `site/` with `E_ARTIFACT` before upload. The
snapshot requires summaries and rejects future publication/update timestamps.
It uses `CFGB_CF_WORKER_NAME`, `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN`, stages private temporary `cf` Build Output (the Worker
module unchanged, the site as assets, and the Worker settings), and calls the
retained session's `cf` through Node with `deploy --prebuilt --force` in that
directory. `--force` replaces remote changes made to the Worker outside CFGB.
The current site's hostname becomes a custom domain. The Build Output binds `ASSETS`,
uses release-pinned compatibility, selective Worker-first locale routes,
trailing-slash handling and nearest-directory 404s, disables production
`workers.dev` and Preview/Version URLs. Enabling Preview/Version URLs requires
the private-preview Access preflight below.

The build manifest now records its effective `baseUrl`. For a hosting prefix,
deployment stages byte-preserving copies under that path while retaining
`_headers` and `_redirects` at the Static Assets root. Root-hosted assets are
copied unchanged. Both slashless and slash-terminated prefixed
roots invoke locale negotiation. Worker delegation preserves the original
request URL, including the prefix, so it matches the mounted files. Upload
staging is always cleaned up. Actual
upload consumes the toolchain on success/failure; failed preflight and
`--dry-run` preserve it for retry. The original temporary filesystem and a compatible Node
runtime are required; transferred-toolchain recreation remains planned.

Corpus acceptance executes the real pinned `cf`'s dry run against normal
and prefixed artifacts with operator-edited HTML, checks the selected files and
verifies the entire supplied artifact stays unchanged. Unit tests cover
production/publication gates, runtime/session checks, asset mount layout, and
success/failure cleanup without a remote upload. The staged Build Output is also
served by the Miniflare that the pinned `cf` installs, which exercises locale redirects, operator-edited HTML, Pagefind
assets and non-navigation missing-page/media 404 responses on both mount layouts.
The `typescript` CI job requires Playwright navigation against that local
Miniflare server, verifies the actual `Sec-Fetch-Mode: navigate` request header,
and checks the response status and localized 404 body. Node fetch covers CORS
requests only; manually setting its header does not produce navigation.
Prefixed coverage includes a Worker build without a static root
index, slashless GET/HEAD entry, and an explicit test-only Worker-first routing
override to exercise asset delegation through the real runtime. These tests do not establish
that a live Cloudflare account/custom domain has been deployed.

`cfgb preview --from DIR [--dry-run]` shares artifact/runtime/session handling.
Its branch gate rejects production and accepts future timestamps with summaries.
It resolves the existing Worker identity, inspects paginated Access applications
and effective policies using a separate read-only API token, and requires a
previews-only Worker destination. It checks higher-precedence hostname/path
coverage, public overrides and bypasses; Service Auth paths must prove token or
certificate authentication, including inspected groups when present. Worker
coverage additionally needs a token-compatible Service Auth path before mutations.
It checks Include/Require/Exclude compatibility and resolves explicit token IDs
using a conditional read-only service-token lookup. Human-only/deny-only and
certificate-only coverage fail this readiness preflight. Unrelated private future
hostname policies do not need service-token access; actual hostname overrides,
network/device conditions and secret validity remain request checks.

A real upload enables Preview URLs only after that gate and keeps production
workers.dev off. The preview Build Output names no production domain and
records `isPreview`; `cf previews deploy --prebuilt` receives the original
branch as `--preview-name` and prints JSON. `cf` has no option to ignore a
dashboard Preview base configuration. Output is captured until HTTPS probes on
every returned branch/deployment host show anonymous denial and authenticated
published bytes, including media, feeds and Pagefind assets. Locale entry 302s
and generated alias 301s are checked against expected same-site destinations,
including for static artifacts with fallback redirect HTML. They retain anonymous
denial checks. Printed entry URLs include the artifact's escaped hosting prefix. Probes do not follow
redirects or send credentials to hosts outside the verified Worker coverage.
Failure cleanup deletes only the deployment whose ID `cf` reported. When `cf`
fails before reporting an ID, or its output cannot be read, the deployment
cannot be identified and is left in place. Cleanup preserves prior deployments and reports cleanup failures
with the original error.

Preview dry runs perform read-only inspection and a local `cf previews deploy
--dry-run`, which checks only its arguments; production dry runs validate the
Build Output and remain credential-free. Corpus acceptance runs both with the
real pinned `cf` on normal and prefixed artifacts.
Local HTTPS provider tests cover preflight ordering, policy/group inspection,
anonymous leaks, authenticated response bytes, host/redirect handling and cleanup.
Corpus acceptance also runs the readiness plan against Miniflare's Static
Assets/Worker routing for both default and static artifacts.
These tests do not claim a live Cloudflare Access deployment has been exercised.
Automatic PR orchestration, closed-PR cleanup, transferred-toolchain recreation
and full semantic validation remain planned.

## Generated-site link checks

CI builds the pinned example with the CLI and runs lychee over every generated
HTML file. `aqua.yaml` pins the registry and lychee versions; committed
`aqua-checksums.json` locks their downloaded bytes on supported platforms.
Checksum enforcement is enabled in the workflow, and aqua-installer is pinned
to a full commit SHA. The link check is a dependency of the `required` status.

`scripts/check-links.mjs` supplies CFGB routing to lychee. It maps same-origin
absolute URLs to the local output, resolves aliases through generated
`_redirects`, and preserves fragments at their canonical targets. Directory
links require an actual `index.html`. Only the two Worker endpoints `/` and
`/__locale` are excluded from filesystem checks; Worker tests cover them.
The routing test uses the real pinned lychee and verifies that missing pages,
images, fragment IDs, index pages, and alias targets are rejected.

After building the corpus, run:

```sh
aqua install
node scripts/check-links.mjs path/to/dist/site https://example.invalid --config .github/lychee.toml
```

Add `--online --output external-links.md` to also check external HTTP links.
This enables lychee's cache; the config limits concurrency and supplies retry
and timeout settings. External availability is reported separately from the
required offline renderer check. `cfgb-example` owns that scheduled/manual
check against its current content. Its negative input fixtures are not scanned.

To update the tool, review the exact version/ref changes and run
`aqua update-checksum -prune`. Commit the config and generated checksums together;
normal CI must not regenerate the lock.
