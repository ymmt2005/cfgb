# Hatena Blog migration

`cfgb import hatena` moves articles from Hatena Blog into a CFGB repository, in
three steps:

1. **inventory** saves a read-only snapshot of your blogs.
2. **plan** converts the snapshot into proposed articles, guided by decision
   files you edit, without touching the repository.
3. **apply** writes the reviewed plan into the repository.

You can repeat plan and apply after a new inventory; articles you edited since
the last apply are kept.

## 1. Inventory

Get your AtomPub API key from the blog's 詳細設定 (advanced settings) page.
Name each blog with its language and its hatenablog domain, which stays the
blog's ID even when it uses a custom domain:

```sh
export CFGB_HATENA_USER=<Hatena ID>
export CFGB_HATENA_API_KEY=<API key>
cfgb import hatena inventory \
  --blog ja=example.hatenablog.com \
  --blog en=example-en.hatenablog.com \
  --out .cfgb-work/hatena/inventory
```

The command only reads, sending at most one request per second. It saves every
entry's source and Hatena's rendered HTML. The snapshot includes drafts, so only
you can read its files: keep it out of Git, for example by adding `.cfgb-work/`
to `.gitignore`. `--out` is relative to the current directory.

## 2. Plan

Run plan in the blog repository; like `build`, it needs Node.js and npm. Its
paths, and apply's `--plan`, are relative to the directory of `cfgb.yaml`:

```sh
cfgb import hatena plan \
  --input .cfgb-work/hatena/inventory \
  --decisions migration/hatena/decisions \
  --out .cfgb-work/hatena/plan
```

The plan directory holds:

| Path | Contents |
| --- | --- |
| `review.md` | Blockers, excluded drafts, and findings to review |
| `candidates.yaml` | Likely translation pairs, best first |
| `proposed/*.yaml` | Decision files filled with the current values |
| `content/` | The proposed articles |
| `plan.json` | The plan that apply reads |

Copy the files in `proposed/` to the decisions directory, edit them, and plan
again until the review is clean. Every decision file is optional:

| File | Decides |
| --- | --- |
| `pairs.yaml` | Which entries are translations of each other, and optionally their article directory |
| `categories.yaml` | Which topic each Hatena category becomes |
| `entries.yaml` | Each entry's slug, topics and lead |
| `assets.yaml` | Which images to download into the repository; the rest stay on Hatena |

Plan converts Hatena notation in Markdown entries: `[:contents]`, `[URL:title]`
and `[URL]` links, `((footnotes))`, Fotolife images and embeds. Links between
your entries become links to the new pages, including heading fragments.
Gist and SpeakerDeck scripts become links; other scripts are removed and listed
in `review.md`. HTML entries stay HTML,
and entries in other formats are kept for you to convert by hand. Unconverted
notation is listed in `review.md`.

Translation pairs have no proposed file. To pair entries, write `pairs.yaml`
with the entry IDs from `candidates.yaml`; `articleKey` optionally names the
article directory:

```yaml
schemaVersion: 1
approved:
- ja: <ja entry ID>
  en: <en entry ID>
  articleKey: 2020/2020-01-02-intro
rejected: []
```

A group under `rejected` only stops `candidates.yaml` from suggesting it.

## 3. Apply

```sh
cfgb import hatena apply --plan .cfgb-work/hatena/plan
```

Apply writes the articles, downloaded images and a `.cfgb.json` file in each
article directory recording where its languages came from, and records each
written article in `migration/hatena/manifest.json`. `--dry-run` reports what it would do.

An article is written when its file is new, or when it is unchanged since the
last apply. When you edited an article and its Hatena entry did not change,
apply keeps your edit. When both changed, apply leaves the file alone, writes
the conflict to `.cfgb-work/hatena/conflicts.json`, applies the rest, and exits
with `E_CONFLICT`. If apply is interrupted, run it again: it finishes from its
journal.

Review the result with Git and commit it. Build the site to check it, and add
leads where the review found none: deploy requires them.

## Limitations

The migration is a one-time job run by the blog's author:

- Work in a clean Git worktree, and do not edit the repository while apply
  runs.
- An article added between plan and apply with a slug the plan uses is
  reported by `build`, not by apply.
- Symbolic links that make two articles the same file are not detected.
- Hatena keyword notation and link options other than `:title` and `:embed`
  are left as written.
- Old Hatena pages are not changed or redirected.
