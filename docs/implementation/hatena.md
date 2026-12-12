# Hatena migration implementation

`cfgb import hatena inventory`, `plan` and `apply` are implemented.
`hatena mark-moved` remains the design in
[the migration specification](../spec/06-migration.md).

## Inventory

```sh
export CFGB_HATENA_USER=<Hatena ID>
export CFGB_HATENA_API_KEY=<AtomPub API key from the blog's 詳細設定 (advanced settings)>
cfgb import hatena inventory --blog ja=example.hatenablog.com \
  --blog en=example-en.hatenablog.com --out .cfgb-work/hatena/inventory
```

Migration runs once, so the command reads no `cfgb.yaml`: each `--blog` names a
locale and a Hatena blog ID, and the snapshot records both for later steps. The
blog ID is the blog's hatenablog domain; Hatena keeps it as the ID after a move
to a custom domain. `--out` is required and is relative to the working
directory; the global `--config` flag is ignored. An existing entry, including
a symlink, is replaced only after the same confirmation as `build`; `--force` /
`-f` skips it. Flags and credentials are checked before the output is touched.
The snapshot holds drafts and unpublished source, so its directories are created
with mode 0700 and its files with 0600; keep it out of Git.

For each blog, the command reads the AtomPub service document at
`https://blog.hatena.ne.jp/{CFGB_HATENA_USER}/{blog ID}/atom`. A 404 there names
the blog ID and the expected ID form when the request carried credentials. The first collection in the service
document is the entry collection (Hatena lists fixed pages after it). Pages are
followed through `rel="next"`, resolved against the URL that served the page,
after any redirect.

Requests are GET only and spaced by one second across the whole run, redirect
hops included. Transport errors, response read/close errors, 429 and 5xx are
retried up to four attempts, honoring a `Retry-After` delay in seconds or an
HTTP date (at least one second away) up to five minutes and otherwise backing
off 2, 4 and 8 seconds. 401, 403, 404 and other
statuses fail immediately, as does a chain of ten or more redirects. Basic
credentials go only to HTTPS URLs on the service document's origin (scheme and
host compared case-insensitively, default port ignored). net/http copies
`Authorization` to a redirect on the same host or a subdomain regardless of
scheme and port, and never adds it to a redirect from another origin, so a
`CheckRedirect` hook sets it on each redirect to the service origin and removes
it from any other target. An HTTP error names the URL that answered, after any
redirect, and a failure to read or close its body; for 401 and 403 it points
at the credential variables only when that request carried them. Error messages carry URLs, never credentials. Go's XML decoder does not
resolve DTDs or external entities; an undefined entity is a decoding error.

### Snapshot layout

```text
<out>/
  inventory.json           written last; marks a complete snapshot
  blogs/<n>/service.xml    raw service document of the n-th --blog
  blogs/<n>/pages/0001.xml raw Atom pages, in fetch order
  objects/<sha256>         entry content and formatted HTML
```

`inventory.json` records each blog's ID and locale, service and collection URLs,
each page's requested URL (and final URL when redirected), file and SHA-256, and
per entry: ID, pages it appeared on, title, `published`/`updated`/`app:edited`
(original offsets kept), alternate and edit URLs, categories, `app:draft` and
`app:preview` values verbatim, and the content and formatted-content type,
SHA-256, byte count and object path. Hashes cover the exact UTF-8 text returned
by XML decoding (entities resolved, XML line-ending normalization applied,
nothing else). Identical bodies share one object.

AtomPub has no paid-content flag; codoc paid sections appear inside `content`.
The fixed-page collection is not captured.

### Failures

| Condition | Exit | Code |
| --- | --- | --- |
| No `--blog`, a value without `LOCALE=BLOG_ID`, missing `--out` | 2 | |
| Missing credentials | 2 | `E_HATENA_CREDENTIALS` |
| Declined output replacement | 1 | |
| Transport failure or HTTP error after retries; too many redirects | 3 | `E_HATENA_HTTP` |
| Undecodable XML (including malformed timestamps), no collection, an invalid collection or next URL, pagination loop | 1 | `E_HATENA_FEED` |
| The same entry ID with differing recorded data | 1 | `E_HATENA_DUPLICATE_ID` |
| Output or progress write failure | 3 | |

An entry ID repeated with identical recorded data is merged and lists every page
it appeared on. A differing repeat fails, so a blog edited during pagination
cannot produce an ambiguous snapshot; the user approved this rule on
2026-12-12. A failed run leaves the pages and objects it wrote, without
`inventory.json`, and says so; rerun to replace them. Resuming a partial
inventory is not implemented. Once `inventory.json` is written, a failure to
print the final message is reported without calling the snapshot incomplete.

## Plan

```sh
cfgb import hatena plan --input .cfgb-work/hatena/inventory \
  --decisions migration/hatena/decisions --out .cfgb-work/hatena/plan
```

`plan` runs in the content repository: it reads `cfgb.yaml` for the enabled
locales, the default locale, `site.baseUrl` and the content root. `--input`,
`--decisions` and `--out` are relative to the configuration directory.
`--decisions` is optional; each decision file in it is optional too. An existing
`--out` is replaced after the same confirmation as `build`. Nothing in the
content repository is written.

The snapshot is read through an `os.Root`, and every body is checked against
its recorded SHA-256. Decision files are YAML decoded directly into Go types
with unknown fields rejected, after the shared UTF-8/BOM text-input check:

| File | Contents |
| --- | --- |
| `pairs.yaml` | `approved`: groups mapping locales to source IDs, with an optional `articleKey` (`<YYYY>/<key>`); `rejected`: groups that only silence candidates |
| `categories.yaml` | `mappings`: `locale`, `category`, `topic` |
| `entries.yaml` | `entries`: `sourceId` with an optional `slug`, `topics` (replacing category topics) and `summary` |
| `assets.yaml` | `assets`: `sourceUrl` and `owned` |

A decision that names an unknown source ID, puts an entry under the wrong
locale or in two approved groups, gives an article key without its year
directory, repeats an entry, gives a slug that contains `/` or is `.` or `..`
(it names the article directory), or maps one category or image two ways fails
with `E_HATENA_DECISION`. So does a snapshot blog whose locale `cfgb.yaml` does not
enable, because no variant file could be written for it.

Planning:

- Drafts and preview entries are excluded and listed. Each approved group is
  one article; every other entry is its own article. Only approved decisions
  pair entries.
- The slug comes from `entries.yaml`, otherwise from the Hatena path: a custom
  path lowercased with other characters as single hyphens, a date path as
  `YYYYMMDD-HHMMSS`. Routes are `/<locale>/posts/<slug>/`. The article key comes
  from `pairs.yaml`, otherwise `<YYYY>/<YYYY-MM-DD>-<slug>` from the earliest
  posting date and the default locale's slug.
- In Hatena's AtomPub, `updated` is the posting date the author can set (the
  date of `/entry/YYYY/MM/DD/hhmmss` paths), `published` is when the entry was
  first saved, and `app:edited` is the last modification. Front matter has
  `title`, `slug`, `publishedAt` from `updated` (`published` when it is
  missing; the source offset kept), `updatedAt` from `app:edited` only when it
  is later, `topics` (mapped
  categories or the entry decision) and `summary` only when `entries.yaml`
  supplies one. Missing topics, unmapped categories and missing summaries are
  review findings.
- The renderer's migration script (`renderer/src/migration/`) converts each
  body, parsing Markdown with the renderer's own syntax and editing only source
  ranges. In Markdown entries it removes `[:contents]`, turns `[URL:title]`
  into a link titled from Hatena's rendering (the title escaped as literal
  text), `[URL]` into an autolink, `((text))` into a footnote numbered after
  the entry's own footnotes (with the notation inside it converted) and
  Fotolife `[f:id:...]` into the image URL Hatena rendered, also in the text of
  Hatena's `<figure>` HTML (not in comments, attribute values or literal
  elements). `[URL:embed]`
  keeps a provider's iframe (such as a SpeakerDeck player, with `https:`) and a
  tweet's blockquote text, and becomes a titled link for a Hatena web card or
  anything else. An iframe is matched to its embed by the `<cite>` Hatena
  renders after it; without one, by order among the iframes of the same site
  that the author did not write. Gist scripts (with or without a selected file)
  and SpeakerDeck scripts become links; other scripts are removed and reported.
  Notation inside code, raw HTML tags, explicit links and the inline
  `<a>`, `<code>`, `<kbd>`, `<pre>`, `<samp>`, `<script>`, `<style>` and
  `<textarea>` elements is left alone; keyword
  notation and HTTP options other than `:title` and `:embed`, such as
  `:bookmark`, are left unconverted and reported. HTML entries stay raw HTML
  with only script changes and a review finding; other formats are kept
  unchanged, URLs included, for manual conversion.
- Heading ids come from the renderer's own Markdown processor. Old ids in
  Hatena's rendering map to the new ids by heading text, in order. Ids in raw
  HTML, and the names of `<a>` elements, are kept as authored anchors.
- Every link and image URL, including a reference definition that an image
  uses, is resolved against the entry's original URL. A link to a planned entry
  (`http` or `https`, any case of host, under the blog's domain or its
  hatenablog domain after a move to a custom domain) becomes its route, with
  its fragment mapped to a heading or an authored anchor; an unmappable
  fragment is a blocker. A link to the source blog's `/entry/` path that
  matches no planned entry is a review finding. A link to a downloaded image
  opens the local copy, except in an autolink. A relative URL that names
  nothing planned becomes the absolute URL it had on the source blog. Bare
  autolinks keep their form with the absolute new URL; in a heading they
  become links that keep their text, so the heading keeps its id.
- Images decided as owned are downloaded once (a public address only, ten
  redirects, 25 MiB, a sniffed PNG, JPEG, GIF, WebP or BMP image, or an `.svg`
  URL whose first XML element is `svg`) and
  stored as `assets/<first 16 hex digits of SHA-256>.<ext>`, once per article.
  An image the client refuses (a non-public address, too many redirects, a
  redirect to another scheme) or that is unavailable stays remote with a review
  finding; another transport failure fails with `E_HATENA_HTTP`. Other images stay remote and are
  proposed for an ownership decision.
- A repeated slug in one locale and a repeated article key are blockers. So is
  a slug that an existing article at another path uses in the same locale
  (build rejects both with `E_SLUG_DUPLICATE`). Existing articles are read
  where build finds them, following symlinks inside the repository as build's
  staging does; files that are not valid articles are left to their own
  conflicts or to build. So is an entry
  whose slug or article key differs from its manifest entry: apply does not
  move applied articles. Of the groups that share an article key,
  only the first is staged; the others have no files in the plan, so no
  proposal overwrites another.
- Each variant is classified against the current target and
  `migration/hatena/manifest.json` (see [Apply](#apply)); the action, the
  observed target hash and the last applied entry are recorded in `plan.json`,
  `review.md` and the final output line. A downloaded image whose target file
  has other bytes is a review finding; apply keeps that file.

Output:

```text
<out>/
  plan.json                 written last; articles, variants, assets, URL map, blockers
  review.md                 blockers, exclusions and findings to review
  candidates.yaml           translation pair candidates, best first
  proposed/*.yaml           decision files with the current values, to copy and edit
  content/posts/<YYYY>/<key>/<locale>.md, .cfgb.json, assets/
```

`plan.json` records each variant's source ID, URL and `sha256:` source hash,
route, staged file and its SHA-256, apply action, and findings (`blocker`, `review` or
`info`). `.cfgb.json` records each variant's import provenance. The output holds
drafts' metadata and unpublished source, so it is created with the snapshot's
owner-only modes. Staged files are written through an `os.Root` of `--out`, so
a locale or key cannot place one outside it.

Pair candidates score cross-locale entry pairs from deterministic signals: a
link to the other entry, the same custom entry path, shared outbound links,
shared ASCII title words, and posting dates within seven days (only alongside
another signal). The same snapshot and decisions give the same report.

## Apply

```sh
cfgb import hatena apply --plan .cfgb-work/hatena/plan [--dry-run]
```

`apply` writes a reviewed plan into the content repository. `--plan` is
relative to the configuration directory. A plan with blockers fails with
`E_HATENA_BLOCKED`; a missing or undecodable plan, or a staged file whose bytes
differ from `plan.json`, fails with `E_HATENA_PLAN`; an undecodable manifest,
journal or sidecar fails with `E_HATENA_MANIFEST`. All exit 1 before any write.
`plan` reads the manifest and journal the same way.

`migration/hatena/manifest.json` (committed) records, per source ID, the source
and target hashes of the last successful application with its article key,
locale and route. Each variant is classified against it and the target file:

| Manifest entry | Target | Action |
| --- | --- | --- |
| none | absent | create |
| none | present: any bytes, a directory or a dangling symlink | conflict `unowned-target` |
| same source and target hashes | the proposed bytes | unchanged |
| any | the proposed bytes | record the entry |
| any | the last applied bytes | replace |
| same source hash | other bytes or absent | keep the local edit |
| different source hash | other bytes or absent | conflict `source-and-target-changed` |

Replacing a target that still has the last applied bytes also covers an
unchanged source whose proposal changed, for example after a decision or CFGB
conversion change. A deleted target with an unchanged source stays deleted. Apply then checks that every target still has the hash the plan
observed and that the manifest still has the entry the plan saw and gives the
planned action; otherwise the variant is a `concurrent-edit` conflict.

Plan and apply read and write through an `os.Root` of the repository, like
build: the content root may lie outside the configuration directory, and
symlinks inside the repository are followed, so a symlinked target or image is
compared by the bytes it points to. A symlink that leaves the repository fails
with exit 3, as in build.

Every new file is first staged as a temporary sibling and synced.
`.cfgb-work/hatena/apply-journal.json` then records each target's previous and
new hash and its manifest entry, and the staged files are renamed: images, then
targets, then sidecars, and their directories are synced. The images of a
created, replaced or recorded target are written when absent; an existing
image is kept. Sidecars keep their other records, such as summaries, and
receive the import record of every variant whose target is current. The
manifest is rewritten only when its bytes change, and the journal is removed
last. If apply stops before that, the next apply first reads the journal: a
target with the new hash is recorded, one with the previous hash was not
renamed, and anything else is a `concurrent-edit` conflict whose prior
manifest entry and sidecar record stay for this run, even if the plan would
record the edited target; the next apply decides it afresh. After every
article passes its checks, apply writes the recovered manifest and removes the
journal before its own writes, so a second interruption loses nothing and an
exit-1 error writes nothing; plan reads the journal the same way. Temporary
files that an apply stopped while staging left behind are removed by the next
apply. Applying the same plan twice changes no bytes or modification times,
conflict report included.

Conflicts leave the target, its manifest entry and its sidecar record
unchanged and are written to `.cfgb-work/hatena/conflicts.json` (the
`migration-conflicts` schema), once per entry, in the manifest's article key
and locale order. Other variants are still
applied. Apply then
exits 1 with `E_CONFLICT`; an apply without conflicts removes an earlier report.
`--dry-run` prints the same counts and exit status without writing anything.

## Limitations

The migration is a one-time import run by the blog's author. These cases are
outside what it handles, and nothing checks for them:

- Nothing else edits the content repository while `apply` runs. Edits between
  `plan` and `apply` are detected, but a file changed during `apply`'s own
  writes may be overwritten.
- Apply does not check slugs again. An article added between `plan` and
  `apply` with a slug the plan uses is reported by `build`
  (`E_SLUG_DUPLICATE`), not by `apply`.
- Git status is not checked. Work in a clean worktree, as the migration
  specification recommends, so the result can be reviewed as one diff.
- Each planned target is a distinct file. Symlinks that make two article
  directories or targets the same file are not detected: one write replaces
  the other, and the manifest may then disagree with that target.
- Conversion covers the Hatena notation listed under Planning. Other
  notation is reported or left as written, HTML entries stay raw HTML, and
  entries in other syntaxes are kept for manual conversion.

## Tests

`internal/hatena` tests use a fake `http.RoundTripper` and an injected sleep;
they make no network requests. `TestExampleHatenaInventory` replays the
`cfgb-example` Hatena fixture pages and checks that they are stored verbatim and
that each entry's locale, draft value, content type and hashes are recorded.
Planning outcomes such as draft exclusion are left to `plan`. The CI `go` job
checks out the pinned example corpus and runs it with `CFGB_REQUIRE_EXAMPLE=1`.

Plan tests stand in a canned converter for the renderer script, so they test
decisions, grouping, URL and asset resolution and output files without Node.
`renderer/tests/hatena-migration.test.mjs` tests the conversion and URL
rewriting. A stub `node` checks how converter failures are reported.
`TestExampleHatenaPlan` installs the renderer, plans the corpus with its
reviewed decisions and compares the proposed articles with the expected
migrated site. `TestExampleHatenaApply` replays the corpus restart and conflict
scenarios through plan and apply: the initial import and an identical rerun,
manual and upstream edits, an occupied target and an interrupted apply,
comparing the results with the expected site and conflict reports. The CI
`typescript` jobs run both.
