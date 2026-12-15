# CFGB — Git-based Blog on Cloudflare

**A static site generator for multilingual technical blogs.** Write articles in
Markdown, keep them in Git, and run one command to get a fast static site for
GitHub Pages, Cloudflare or any web server. When you want more, add private
previews of every branch and an online editor, both on Cloudflare.

![An article of the example blog in the light and dark themes, and on a phone](docs/images/readme-site.png)

See it live: [the example blog](https://ymmt2005.github.io/cfgb-example/), built
from [cfgb-example](https://github.com/ymmt2005/cfgb-example).

CFGB is an independent open-source project, not affiliated with Cloudflare, Inc.

## Why CFGB

- **One executable, no framework to maintain.** CFGB embeds its own renderer,
  so your blog repository holds only articles, images and one settings file.
  Upgrading is one download, or one container image tag.
- **Static pages, nothing to run.** No database, no server-side rendering, no
  tracking. Search runs in the reader's browser, and reading works without
  JavaScript.
- **Made for technical writing.** GitHub Flavored Markdown with footnotes and
  alerts, syntax highlighting with file names and marked lines, Mermaid
  diagrams, link cards, and raw HTML when you need it.
- **Multilingual from the start.** Write each article in Japanese, English,
  Simplified Chinese or Korean, keep its translations side by side, and every
  page links to the others. On Cloudflare, visitors to `/` get their preferred
  language.
- **Everything a blog needs.** Light and dark themes, a table of contents,
  monthly archives, topic pages, an RSS feed per language, sitemaps, generated
  social-sharing images, and redirects from old URLs.
- **Git is the source of truth.** Review articles as pull requests, like code.
  Every release is immutable and attested, and comes as a container image too.

| Full-text search in the browser | Every translation one click away |
| --- | --- |
| ![Search results for "schema", with filters by language, topic and year](docs/images/readme-search.png) | ![An article with links to its translations and the language menu open](docs/images/readme-languages.png) |

## Start static, add more when you need it

| Step | What you get | What it needs |
| --- | --- | --- |
| **Static site** | `cfgb build` makes the whole site: pages, search, feeds and images | Node.js and npm; any static host, such as GitHub Pages |
| **Cloudflare Workers** | `cfgb deploy` publishes it, with each visitor's language chosen at `/` | A Cloudflare account |
| **Private previews** | `cfgb preview` puts each branch at its own URL, behind Cloudflare Access, so you can read a draft as it will be published | Cloudflare Access |
| **Online editor** | Write and preview in the browser; each draft becomes a pull request | A host name in a Cloudflare zone, Cloudflare Access and a GitHub App |

Everything after the static site is optional. You can stop at GitHub Pages
and never touch Cloudflare. Previews need the site on Cloudflare Workers, but
the editor does not: it works for a blog published anywhere, and also runs
locally.

### The online editor

![The editor with an article and the Markdown check's findings: an unclosed link, a heading without a space and a leftover Hatena link, each with Fix and Ignore](docs/images/readme-editor.png)

- **Write the way you like.** A rich-text editor with images, link cards and
  diagrams in place, or the Markdown itself. Paste or drop images, and they go
  next to the article.
- **See it as readers will.** The preview window shows the page as published,
  as a phone, a tablet or full width, in either theme.
- **Review before saving.** The changes to every language and image, rendered
  or as highlighted diffs.
- **Drafts are pull requests.** On Cloudflare, behind Cloudflare Access, the
  editor saves each draft to its own branch and pull request through a GitHub
  App, so your usual review and checks apply. It also runs locally against a
  checkout, without any credentials.
- **Writing aids, if you want them.** With Workers AI on your Cloudflare
  account, the editor suggests a lead in your voice, finds Markdown that will
  not render as you meant, and drafts a translation in your style. AI stays in
  the editor: builds, the published site and its visitors never call a model.

See the [editor guide](docs/editor.md).

### Moving from Hatena Blog

`cfgb import hatena` brings a Hatena blog over with its translations, images
and internal links, in steps you review: an inventory, a plan, then the
changes. See [Hatena Blog migration](docs/hatena.md).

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

Or skip the installation: the container image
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
