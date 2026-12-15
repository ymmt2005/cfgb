# Expected results for the example corpus

The example acceptance tests build the pinned
[cfgb-example](https://github.com/ymmt2005/cfgb-example) checkout and compare
the result with these files. Change them together with the example's content
or with CFGB behavior that changes its output, and move `CFGB_EXAMPLE_REF` in
`.github/workflows/ci.yml` when the tests need a new example commit.

`articles.json` lists each article's key, language, source path, URL,
archive and translations; the tests read the rest of its metadata from the
source. `sitemap.json` fixes the sitemap index, the numbered sitemap file,
the canonical HTML URL set and article alternates. The tests parse the real
`@astrojs/sitemap` output: the index must reference every emitted file, and
their URL union must equal `canonicalPaths`, excluding the listed resources.
`site.baseUrl` is substituted for origin-relative paths, and URL sets are
compared rather than XML byte layout. Paired articles with different slugs
keep their actual alternates; unpaired articles do not gain alternates.
Rendering checks substitute `site.baseUrl` for absolute canonical metadata;
a preview origin never replaces the canonical origin.

With `CFGB_REQUIRE_SEARCH=1`, the browser acceptance runs `queries.yaml`
against the completed normal and prefixed static-site builds. It runs
Pagefind's actual language WASM, materializes result data, and exercises the
rendered search input and filter checkboxes. Expected canonical articles must
appear within `topK`; exact ranking is not fixed. `expected: []` requires no
results, including mismatched topic/year filters and queries found only in
another language. The complete article-only index and each result's title,
lead, publication timestamp, locale, topics and archive year are compared with
source metadata. Search requests and result navigation keep a static host's
URL prefix.

## Large Mermaid diagrams

The translated Markdown showcases contain a wide flowchart, a tall flowchart
with review loops, and a detailed sequence diagram. They share diagram source
while keeping the surrounding instructions localized. Check these by hand in
the generated pages: label readability, scrolling in both directions, zoom,
fit, actual size, full screen, themes, and returning to the article.
Pages without JavaScript keep the diagram source.

## Archive and reader dates

`site.timezone` controls monthly archive membership only. The example's
September UTC / October Tokyo boundary article shows it: its archive route
stays fixed while browser-local date text changes. Generated `datetime`,
JSON-LD and Pagefind timestamps remain UTC, and RSS keeps the same UTC instant.
