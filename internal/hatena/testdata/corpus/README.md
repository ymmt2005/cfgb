# Synthetic Hatena migration corpus

All identifiers, origins and source entries are fictional. Reserved `.invalid`
hosts must be served by a fake transport; do not make real DNS/HTTP requests.
`input/responses.json` maps paginated Atom request URLs to responses.
`TestHatenaCorpusInventory` replays these pages through `cfgb import hatena
inventory` and checks each recorded entry's ID, locale, draft value and content
type, so update that test with any change to the pages. `TestHatenaCorpusPlan`
plans that snapshot with `decisions/` through the installed renderer and compares
the proposed articles and provenance sidecars with `expected/site/src/content/`,
the URL map with `expected/url-map.json`, and the exclusions and conversion
review entries with `expected/review-report.json`.

The first Japanese article links forward to the later Japanese article. The
English article is an explicitly approved translation pair and shares the same
asset bytes. Another entry uses raw HTML, another Hatena syntax, and a synthetic
draft must be excluded. The HTML and Hatena-syntax entries are planned and
applied with conversion review findings, but have no expected output; the draft
is never planned.

Migration makes no model calls and needs no AI credentials. Repeated pairing
candidate reports use deterministic heuristics on the same snapshot; only
explicit approved decisions form pairs. Slugs and summaries are authoring
decisions in `decisions/entries.yaml`.

`decisions/` contains the reviewed decision files `plan` reads: pairs, category
mappings, entry slugs and summaries, and image ownership. `expected/site/`
contains three expected Markdown variants, per-variant provenance, one shared
asset named by its content hash and the manifest entries of those variants; apply
also records the HTML and Hatena-syntax entries. The summaries are supplied
fixture values, not actual AI responses. Paths are outside normal `src/content` discovery.

`cases.json` describes the migration scenarios; no test reads it.
`TestHatenaCorpusApply` runs the initial import and an identical rerun, manual
and upstream edits, an occupied target and an interrupted apply through `plan`
and `apply`, with the exact bytes of `input/conflict-inputs.json`, and compares
the applied tree with `expected/site/` and each conflict report with
`expected/conflicts/`. `TestHatenaCorpusPlan` covers the forward fragment link.
Deterministic pairing without approved decisions is tested by the unit
tests, not on this corpus. No live credentials are included.

The manifest records successful applications only and has no `status` field.
Its source/target hashes are a pair from the last successful apply. Conflicts
never update either hash or create a new ownership entry. Separate reports in
`expected/conflicts/` carry observed/proposed hashes and optional last-applied
pairs; `input/conflict-inputs.json` provides their exact input bytes. Live reports
belong under `.cfgb-work/hatena/`, outside discoverable content. Preserve local
targets and provenance sidecars on conflict.
