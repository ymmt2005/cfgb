# CFGB — Git-based Blog on Cloudflare

CFGB turns a Git repository of Markdown articles into a multilingual static
blog. You write articles in Markdown, review them as pull requests, and publish
with one command to Cloudflare Workers or to any static host.

CFGB is a single executable. It embeds its own renderer, so a blog repository
holds only articles, images and one settings file. Visitors get static pages
with local full-text search: no database, no server-side rendering, no tracking.

CFGB is an independent open-source project, not affiliated with Cloudflare, Inc.

## Features

- **Multilingual.** Write an article in Japanese, English, Simplified Chinese or
  Korean, and keep its translations side by side. Pages link to their
  translations, and on Cloudflare, visitors to `/` get their preferred
  language.
- **Markdown for technical writing.** GitHub Flavored Markdown with footnotes
  and alerts, syntax highlighting with file names and line marks, Mermaid
  diagrams, link cards, and raw HTML when you need it.
- **Search, feeds and sharing.** Pagefind full-text search that runs in the
  browser, an RSS feed per language, sitemaps, generated social-sharing images,
  and redirects from old URLs.
- **Reading experience.** Light and dark themes, a table of contents, monthly
  archives and topic pages. Reading works without JavaScript.
- **Hosting.** Cloudflare Workers with private branch previews behind
  Cloudflare Access, or GitHub Pages and other static hosts.
- **Browser editor.** An optional [editor](docs/editor.md) that saves each
  draft to its own branch and pull request.
- **Hatena Blog migration.** Import a Hatena blog with its translations,
  images and internal links.

See [cfgb-example](https://github.com/ymmt2005/cfgb-example) for a complete
blog repository, published at <https://ymmt2005.github.io/cfgb-example/>.

## Quick start

CFGB needs Node.js 26.12.0 or newer and npm 12 or newer. Node 26 ships with
npm 11, so update npm first:

```sh
npm install --global npm@12
```

Download the executable for your platform from
[Releases](https://github.com/ymmt2005/cfgb/releases), rename it `cfgb`
(`cfgb.exe` on Windows), make it executable with `chmod +x cfgb`, and put it on
your `PATH`. Each release is immutable and attested; you can check a download
with `gh release verify-asset <tag> <file> --repo ymmt2005/cfgb`.

Or skip the installation: from v0.8.2, the container image
`ghcr.io/ymmt2005/cfgb:<tag>` bundles CFGB with Node.js, npm and the renderer's
packages. See [Building in a container](docs/building.md#building-in-a-container).

A minimal blog:

```text
my-blog/
├── cfgb.yaml
└── src/
    ├── content/posts/2026/2026-12-13-hello/en.md
    └── data/topics.yaml
```

`cfgb.yaml`:

```yaml
schemaVersion: 1
site:
  title: My Blog
  baseUrl: https://blog.example.com
  defaultLocale: en
  timezone: Asia/Tokyo
locales:
  en:
    label: English
```

`src/data/topics.yaml`:

```yaml
notes:
  en: Notes
```

`src/content/posts/2026/2026-12-13-hello/en.md`:

```markdown
---
title: Hello, world
slug: hello-world
publishedAt: "2026-12-13T09:00:00+09:00"
topics: [notes]
lead: The first post on this blog, and what to expect from the ones that follow.
---
## Why a blog

Articles are Markdown files in Git.
```

Build the site and look at it locally:

```sh
cfgb build --static --out dist --base-url http://localhost:8000/
python3 -m http.server 8000 --directory dist/site
```

Then open <http://localhost:8000/>. To publish it, see
[static hosts](docs/building.md#static-hosts) or
[Cloudflare Workers](docs/cloudflare.md).

## Documentation

| Guide | Contents |
| --- | --- |
| [Writing](docs/writing.md) | Repository layout, front matter, Markdown, images, translations |
| [Configuration](docs/configuration.md) | `cfgb.yaml` settings |
| [Building](docs/building.md) | Building, static hosts, the container image, exit codes |
| [Cloudflare Workers](docs/cloudflare.md) | Setting up, API tokens, deploying, private previews |
| [GitHub Actions](docs/github-actions.md) | Workflows for GitHub Pages, deploys and previews |
| [Workers Builds](docs/workers-builds.md) | Deploys and previews from Cloudflare's builds |
| [Editor](docs/editor.md) | Editing in the browser, running and deploying the editor |
| [Hatena Blog migration](docs/hatena.md) | Importing a blog from Hatena |
| [Development](docs/development.md) | Building and testing CFGB, releasing |

## License

[Apache License 2.0](LICENSE). The bundled social-image font is under the SIL
Open Font License; see [its notice](renderer/src/lib/fonts/README.md).
