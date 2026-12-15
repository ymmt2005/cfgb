# Synthetic Hatena migration corpus

All identifiers, origins and source entries are fictional. Reserved `.invalid`
hosts must be served by a fake transport; do not make real DNS/HTTP requests.
No live credentials are included.

`input/responses.json` maps paginated Atom request URLs to responses.
`TestHatenaCorpusInventory` replays these pages through `cfgb import hatena
inventory` and checks each recorded entry's ID, locale, draft value and content
type, so update that test with any change to the pages.

The first Japanese article links forward to the later Japanese article. The
English article is an explicitly approved translation pair and shares the same
asset bytes. Another entry uses raw HTML, another Hatena syntax, and a synthetic
draft must be excluded. The HTML and Hatena-syntax entries are planned and
applied with conversion review findings, but have no expected output; the draft
is never planned.

`decisions/` holds the reviewed decision files that `plan` reads: pairs,
category mappings, entry slugs and leads, and image ownership.
`TestHatenaCorpusPlan` plans the snapshot with them through the installed
renderer and compares the result with `expected/site/src/content/`,
`expected/url-map.json` and `expected/review-report.json`.

`TestHatenaCorpusApply` runs the initial import and an identical rerun, manual
and upstream edits, an occupied target and an interrupted apply, with the
inputs in `input/conflict-inputs.json`. It compares the applied tree with
`expected/site/` and each conflict report with `expected/conflicts/`. Pairing
without approved decisions is covered by the unit tests, not by this corpus.
