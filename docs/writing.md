# Writing

A CFGB blog repository holds Markdown, images and settings. These are the
default locations; [configuration](configuration.md) can move the content and
data directories.

```text
cfgb.yaml                      site settings
src/
├── content/
│   ├── posts/<YYYY>/<article>/
│   │   ├── en.md              one file per language
│   │   ├── ja.md
│   │   └── assets/            images shared by the article's languages
│   ├── home/<locale>.md       optional introduction on the home page
│   ├── pages/about/<locale>.md  the About page
│   └── aside/<locale>.md      optional side column on every page
└── data/
    ├── topics.yaml            topic names
    └── linkcards/*.json       link-card metadata
```

## Articles

An article is a directory under `posts/<YYYY>/`. Name it after its creation
date and subject, such as `2026-12-13-hello`. The directory name identifies the
article and its translations; the URL comes from the slug, and the date from
the front matter. Keep the directory name once the article is published: the
URLs of images in raw HTML include it.

Each language is a Markdown file named after its language: `en.md`, `ja.md`,
`zh-Hans.md` or `ko.md`. Translations of an article live in the same directory
and are linked from a box above its title. Any other Markdown file in the
directory, such as `README.md` or one for a language that `cfgb.yaml` does not
configure, fails the build with `E_TRANSLATION_GROUP`, and so does a
subdirectory other than `assets/`. Files of other types are left out. The language choice in
the header switches the whole site: it goes to each language's top page.

Every article starts with YAML front matter:

```markdown
---
title: Reading a Protocol Buffers schema
slug: protobuf-schema-guide
publishedAt: "2026-09-19T13:12:40+09:00"
updatedAt: "2026-10-02T08:00:00+09:00"
topics: [protobuf, oss]
lead: >-
  A small schema is enough to see how messages, field numbers and type
  references fit together. This article walks through one and points out the
  checks worth making before changing it.
ogImage: ./assets/schema.svg
aliases: [/en/posts/old-protobuf-guide/]
---
```

| Field | Meaning |
| --- | --- |
| `title` | The article title. |
| `slug` | The URL: `/<locale>/posts/<slug>/`. Each slug is used once per language; translations may have different slugs. A slug of `index.html` collides with the post list and fails the build. |
| `publishedAt` | Publication time in RFC 3339 with a time zone offset. Quote it. It orders the lists and places the article in a monthly archive in `site.timezone`. Production deploys refuse articles dated in the future; previews allow them. |
| `updatedAt` | Optional last update, used in page metadata and the sitemap. It does not change the order. |
| `topics` | Optional topic IDs from `topics.yaml`. |
| `lead` | One paragraph introducing the article. Required to deploy or preview. |
| `ogImage` | Optional image under `./assets/` for social sharing. Without it, CFGB generates a card from the title. |
| `aliases` | Optional old paths of this article, such as `/en/posts/old-slug/`. They redirect to the current URL. |

Other keys are errors.

### The lead

The lead appears under the title in post lists and feeds, and as the page
description for search engines and social sharing. The article page itself
does not show it: the article starts with its body, right after the title.
Write it to make readers want to open the article: introduce
the problem or story in your own voice and say what they will find, without
giving away every conclusion. About 160–320 characters in Japanese or 50–100
words in English reads well.

## Topics

`src/data/topics.yaml` names each topic in every configured language:

```yaml
protobuf:
  ja: Protocol Buffers
  en: Protocol Buffers
oss:
  ja: オープンソース
  en: Open Source
```

Each topic used by an article gets a page at `/<locale>/topics/<id>/`, which
lists that language's articles with the topic; an article's topics link
there. The header's **Posts** page lists the topics of that language's
articles in the order of their names, each with its number of articles,
beside the posts on wide screens and as a collapsed list above them on
narrower ones. Pressing topics narrows the list to the articles that have all
of them, and the address, such as `/en/posts/?topic=protobuf&topic=oss`, keeps
the selection to share. Without JavaScript, each topic links to its page. An
article with a topic that the file does not list fails the build with
`E_TOPIC`. A topic without a name in some language shows its ID there.

## Home, About and the side column

`home/<locale>.md`, `pages/about/<locale>.md` and `aside/<locale>.md` are plain
Markdown without front matter. The home file is shown above the latest posts,
and the About page is linked from the header. The aside is shown beside every
page of its language; without the file, pages have no side column. Their
images go in an `assets/` directory next to them.

## Markdown

CFGB supports GitHub Flavored Markdown: tables, task lists, strikethrough and
autolinks. The title is the page's only `#` heading, so start sections at `##`.
The table of contents lists `##` and `###` headings.

Footnotes:

```markdown
Footnotes are supported.[^one]

[^one]: A note at the end of the article.
```

Alerts: `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]` and
`> [!CAUTION]`, as on GitHub.

### Code

Code blocks are highlighted and have a copy button and line numbers. Add a file
name, line marks and text marks after the language:

````markdown
```go title="main.go" {4-6} /Println/
package main
```
````

Add `showLineNumbers=false` to hide the line numbers of one block.

### Diagrams

A `mermaid` code block becomes a diagram that follows the page theme. Readers
can expand it to fill the window and zoom. Without JavaScript the source stays
visible.

### Links

Link to another article by the relative path of its Markdown file. CFGB turns
the path into the article's URL and keeps the heading fragment:

```markdown
See the [Markdown showcase](../2026-09-20-markdown-showcase/en.md#code).
```

A paragraph that holds only a bare `https://` URL becomes a link card when
`src/data/linkcards/` has metadata for that URL. Add a JSON file of any name
there:

```json
{
  "url": "https://github.com/ymmt2005/pbschema-lens",
  "title": "pbschema-lens",
  "description": "A browser for Protocol Buffers schemas.",
  "siteName": "GitHub"
}
```

### Images

Put images in the article's `assets/` directory and refer to them as
`./assets/<file>`. Markdown images are converted for the web and get their
dimensions. Images in raw HTML are published as they are, at a URL that
includes the article's directory name. A local image path names a file, so it takes no
query string or fragment. Remote images are left as they are.

An image alone in its paragraph, or alone in a link there, is a figure,
centered in the column. Its title is the caption shown under it:

```markdown
![The editor with an article open](./assets/editor.png "Editing an article")
```

An image beside text in a paragraph stays in the line, and its title is
only a tooltip. Markdown has no size for an image: an image is shown at its
own size, or narrower to fit the column, so make the file the size it should
appear. The [editor](editor.md#images) resizes images.

### Raw HTML

Raw HTML is allowed and published as written. On Cloudflare Workers, the
site's content security policy blocks scripts from articles, so script-based
embeds do not run; iframes from HTTPS sites do. Static hosts that ignore
`_headers`, such as GitHub Pages, apply no such policy.

## Dates

Pages show dates in the reader's time zone when JavaScript runs, and in UTC
otherwise. Monthly archives always use `site.timezone`.
