# Hatena migration implementation

Only `cfgb import hatena inventory` is implemented. `plan`, `apply` and
`hatena mark-moved` remain the design in [the migration specification](../spec/06-migration.md).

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

### Tests

`internal/hatena` tests use a fake `http.RoundTripper` and an injected sleep;
they make no network requests. `TestExampleHatenaInventory` replays the
`cfgb-example` Hatena fixture pages and checks that they are stored verbatim and
that each entry's locale, draft value, content type and hashes are recorded.
Planning outcomes such as draft exclusion are left to `plan`. The CI `go` job
checks out the pinned example corpus and runs it with `CFGB_REQUIRE_EXAMPLE=1`.
