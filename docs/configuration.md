# Configuration

`cfgb.yaml` at the root of the blog repository holds the site settings. CFGB
commands look for it in the current directory and its parents, up to the root
of the Git repository; outside a Git repository, only in the current
directory. `--config PATH` selects another file. Paths in it are relative to its directory.

```yaml
schemaVersion: 1
site:
  title: CFGB Example
  image: src/assets/site.svg
  baseUrl: https://example.com
  defaultLocale: ja
  timezone: Asia/Tokyo
locales:
  ja:
    label: 日本語
  en:
    label: English
    title: CFGB Example in English
home:
  latestPosts: 5
deploy:
  productionBranch: main
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `schemaVersion` | | Always `1`. |
| `site.title` | | The site name in the header, titles and feeds. |
| `site.image` | none | A logo or mark. It appears before the site name in every page's header and on generated social-sharing cards, and becomes the favicon and Apple touch icon. Any format the image pipeline reads, such as SVG or PNG. The home page, post lists, archive, topics, search and About share a card per language with the site name, the host name of `site.baseUrl` and, when set, this image. |
| `site.baseUrl` | | The public URL, including a path when the site is served below one, such as `https://example.github.io/blog/`. `cfgb build --base-url` overrides it. |
| `site.defaultLocale` | | The language for visitors whose preference CFGB does not support. One of `locales`. |
| `site.timezone` | UTC | The IANA time zone that decides which monthly archive an article belongs to. |
| `locales` | | The languages of the site and the label of each in the language menu. Supported: `ja`, `en`, `zh-Hans` and `ko`. |
| `locales.<language>.title` | `site.title` | The site name on that language's pages, feed and social-sharing cards. The 404 page that lists every language and the redirect pages of `--static` builds use `site.title`. |
| `content.root` | `src/content` | The content directory. |
| `content.topics` | `src/data/topics.yaml` | The topic names. |
| `content.linkcards` | `src/data/linkcards` | Link-card metadata. |
| `home.latestPosts` | `5` | How many recent articles the home page lists. |
| `search.provider` | `pagefind` | The only search provider. |
| `deploy.productionBranch` | `main` | The Git branch that `cfgb deploy` publishes from. Other branches can only be previewed. |
| `security.previewAccess` | `true` | Previews require Cloudflare Access. With `false`, `cfgb preview` fails. |
| `editor.hostname` | none | The host name of the [browser editor](editor.md#deploying-to-cloudflare), such as `edit.example.com`. `cfgb deploy-editor` needs it and the other `editor` settings except `workerName`. |
| `editor.workerName` | `cfgb-editor` | The name of the editor's Worker. |
| `editor.access.issuer` | none | The Cloudflare Access team URL, such as `https://team.cloudflareaccess.com`. |
| `editor.access.audience` | none | The audience tag of the Access application that protects the editor's host name. |
| `editor.github.repository` | none | The blog repository as `owner/name`. |
| `editor.github.appId` | none | The GitHub App ID. |
| `editor.github.installationId` | none | The App's installation ID on the repository. |

Unknown settings are errors. CFGB reads the language menu labels from
`locales`, and the rest of the interface text comes with CFGB for each supported
language.

## Editor support

`schemas/cfgb.schema.json` and `schemas/article.schema.json` describe
`cfgb.yaml` and article front matter for editors that validate YAML with JSON
Schema. CFGB itself does not need them.

## Environment variables

Credentials and account details never go in `cfgb.yaml`. The commands that
need them read environment variables, listed in [Cloudflare Workers](cloudflare.md) and
[Hatena Blog migration](hatena.md).
