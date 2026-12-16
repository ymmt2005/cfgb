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
| `site.title` | | The site name in the header, titles and feeds, and in the [editor](editor.md)'s header and tab. |
| `site.image` | none | A logo or mark. It appears before the site name in every page's header and on generated social-sharing cards, and becomes the favicon and Apple touch icon. The [editor](editor.md) shows it in its header and tab. Any format the image pipeline reads, such as SVG or PNG. The home page, post lists, archive, topics, search and About share a card per language with the site name, the host name of `site.baseUrl` and, when set, this image. |
| `site.baseUrl` | | The public URL, including a path when the site is served below one, such as `https://example.github.io/blog/`. `cfgb build --base-url` overrides it. |
| `site.defaultLocale` | | The language for visitors whose preference CFGB does not support. One of `locales`. |
| `site.timezone` | UTC | The IANA time zone that decides which monthly archive an article belongs to. |
| `locales` | | The languages of the site and the label of each in the language menu. Supported: `ja`, `en`, `zh-Hans` and `ko`. |
| `locales.<language>.title` | `site.title` | The site name on that language's pages, feed and social-sharing cards. The 404 page that lists every language and the redirect pages of `--static` builds use `site.title`. |
| `content.root` | `src/content` | The content directory. |
| `content.topics` | `src/data/topics.yaml` | The topic names. |
| `content.linkcards` | `src/data/linkcards` | Link-card metadata. |
| `home.latestPosts` | `5` | How many recent articles the home page lists, above its link to every post. |
| `search.provider` | `pagefind` | The only search provider. |
| `deploy.productionBranch` | `main` | The Git branch that `cfgb deploy` publishes from. Other branches can only be previewed. |
| `security.previewAccess` | `true` | Previews require Cloudflare Access. With `false`, `cfgb preview` fails. |
| `editor.hostname` | none | The host name of the [browser editor](editor.md#deploying-to-cloudflare), such as `edit.example.com`. `cfgb deploy-editor` needs it and the other `editor` settings except `workerName` and those of the other `editor.github.auth`. |
| `editor.workerName` | `cfgb-editor` | The name of the editor's Worker. |
| `editor.access.issuer` | none | The Cloudflare Access team URL, such as `https://team.cloudflareaccess.com`. |
| `editor.access.audience` | none | The audience tag of the Access application that protects the editor's host name. |
| `editor.github.repository` | none | The blog repository as `owner/name`. |
| `editor.github.auth` | `installation` | How the editor reaches the repository: `installation`, with the App's installation token, or `user`, with each person's own token from [GitHub sign-in](editor.md#github-sign-in). `cfgb deploy-editor` accepts only these. |
| `editor.github.appId` | none | The GitHub App ID, for `auth: installation`. |
| `editor.github.installationId` | none | The App's installation ID on the repository, for `auth: installation`. |
| `editor.github.clientId` | none | The App's client ID, for `auth: user`. |

Unknown settings are errors. CFGB reads the language menu labels from
`locales`, and the rest of the interface text comes with CFGB for each supported
language.

## Editor support

Text editors that check YAML and JSON against a JSON Schema can complete
settings, describe them and mark mistakes as you type: Visual Studio Code with
the Red Hat YAML extension does, for example. CFGB comes with schemas for
`cfgb.yaml`, the topics file and link cards. They accept what CFGB accepts. A
file can still fail the build for a reason a schema does not know, such as an
unknown time zone. CFGB itself does not read them.

Use the schemas of the CFGB release that builds the site. Replace `<tag>` in
these URLs with it, such as `v0.13.0`, and update them with the release:

| File | Schema |
| --- | --- |
| `cfgb.yaml` | `https://raw.githubusercontent.com/ymmt2005/cfgb/<tag>/schemas/cfgb.schema.json` |
| `src/data/topics.yaml` | `https://raw.githubusercontent.com/ymmt2005/cfgb/<tag>/schemas/topics.schema.json` |
| `src/data/linkcards/*.json` | `https://raw.githubusercontent.com/ymmt2005/cfgb/<tag>/schemas/linkcard.schema.json` |

Name the schema of a YAML file in its first line:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/ymmt2005/cfgb/<tag>/schemas/cfgb.schema.json
schemaVersion: 1
```

For link cards, map the directory to the schema in the editor's settings. In
Visual Studio Code, that is `.vscode/settings.json` in the repository:

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/src/data/linkcards/*.json"],
      "url": "https://raw.githubusercontent.com/ymmt2005/cfgb/<tag>/schemas/linkcard.schema.json"
    }
  ]
}
```

## Environment variables

Credentials and account details never go in `cfgb.yaml`. The commands that
need them read environment variables, listed in [Cloudflare Workers](cloudflare.md) and
[Hatena Blog migration](hatena.md).
