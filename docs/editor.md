# Editor

A browser editor for CFGB blogs. Open a page, choose its language, and edit it
in a rich-text editor (Milkdown) or as Markdown source (CodeMirror). An
article's title and lead are edited above its text, its other front matter in
a form beside it, and its preview has a window of its own.

The editor runs in two ways:

- **Locally**, saving to a checkout of your blog without credentials.
- **On Cloudflare Workers** behind Cloudflare Access, committing each draft to
  its own branch and pull request through a GitHub App.

The screenshots below show the local editor. On Cloudflare, the header also
has the **Draft** menu and **Open draft PR**.

## Editing

![The editor with an English article open and its settings](images/editor.png)

1. **Pages.** Articles by year, then the home page, About and the side column,
   each with the languages it is written in. Type in **Filter pages** to narrow
   the list.
2. **Languages.** A tab per configured language. A tab marked `+` has no file
   yet; open it to start that translation.
3. **Markdown source.** Switches between the rich-text editor and the Markdown
   itself, front matter included.
4. **Toolbar.** Headings, bold, italic, inline code, lists, quotes and code
   blocks for the rich-text editor. **Add image** picks an image file; images
   pasted or dropped into the page are added too. Every image goes into the
   page's `assets/` directory.
5. **Title.** The article's `title`, edited where readers see it. The line
   above it is the article's address.
6. **Lead.** The article's `lead`, with its length in words, or in characters
   for Japanese and Chinese, and the length the
   [writing guide](writing.md#the-lead) suggests.
7. **The page.** The rich-text editor, with images, link cards and diagrams
   shown in place.
8. **Settings.** The rest of the article's
   [front matter](writing.md#articles): its URL slug, publication and update
   times, topics, social image and old URLs. **Now** sets a time to the current
   time in your time zone. **Front matter YAML** at the bottom shows the YAML
   itself, for anything the form does not cover.
9. **Preview.** Opens the [preview](#preview) of the page in a new window, which
   you can keep beside the editor.
10. **Review changes.** Every edited language, image and the topics file,
    before saving them together:

    ![The review with a changed slug and update time, and the page with an edited sentence](images/editor-review.png)

    **Rendered** shows each language's changed settings, old and new, and the
    page as the preview renders it, with added words underlined in green,
    removed words struck through in red, and changed, added and removed blocks
    marked at the side. Settings are compared as text, as `cfgb build` reads
    them, so quoting a value alone is not a change. Images, tables, code and
    diagrams that changed show their old and new versions one after the
    other. Long runs of unchanged blocks are folded. Changes the rendered page
    cannot show, such as comments in the front matter, line endings or the
    topics file, are noted or shown as source. **Source** shows the Markdown
    and YAML with their syntax highlighted, the old lines above the new ones
    where they differ.
    Locally, **Save to checkout** writes the files. On Cloudflare, saving
    commits them to the [draft's branch](#drafts-on-cloudflare).

### Settings

Each setting rewrites only its own entry of the front matter YAML, keeping the
rest of the text and the comments outside that entry. Lists, such as old URLs,
are written on one line, without comments inside them. Times are written in
double quotes, and other values in double quotes when YAML could read them
otherwise. A long lead on one line is written as a folded block, broken at
spaces; a lead with line breaks is written in double quotes on one line.
Clearing a setting removes its entry when you leave the field. A time picker
writes the time once it is complete; without an offset, it takes your
browser's offset on that date. When an entry is written in a form the
settings cannot show, such as a list where text belongs, the setting is
disabled; edit it in the front matter YAML.

### Topics

A new topic needs an ID and a name per language; leave a name empty to omit
it. The picker rewrites only the `topics` entry of the front matter, as a
one-line list; comments inside that entry are not kept. A new topic is appended to the topics file
(`content.topics`) when a page that uses it is saved, in the same review and
commit. When the topics entry is written in a form the picker cannot read, edit
it in the front matter YAML. When the editor cannot read or change the topics
file, such as a symlink, edit that file in the repository.

### Preview

![The preview window showing an English article at tablet width](images/editor-preview.png)

The preview window shows the page open in the editor and follows it as you
type, switch languages or open another page, keeping your place on the page.

1. **Language.** **As edited** follows the language you are editing; another
   language shows that translation of the page while you edit. When you open
   a page without that translation, the window goes back to **As edited**.
2. **Width.** Phone, tablet or the full width of the window.
3. **Theme.** The site's light or dark theme, or your system's.

The preview stays connected when you reload the editor, in the same browser
tab. It keeps the images it has loaded; after replacing an image file in a
local checkout, reload the preview window to see it. The editor previews Markdown with the same processor as `cfgb build`,
including link cards and Mermaid diagrams. Page layout, image processing and code
highlighting differ from the published site; the draft's
[private preview](cloudflare.md#private-previews) shows the exact result.

Links to other pages use the URLs of the commit the editor loaded: a page you
create gets one after you save it and reload changed files. The editor reads a
slug as written, while the build reads an unquoted slug that YAML takes for a
number, such as `007` or `1.0`, as that number (`7`, `1`), so quote such a
slug. Articles and link cards behind symlinks have no URL or card in the
preview.

## Running locally

Use the Node.js and npm versions that
[`cfgb build`](building.md#running-a-build) needs, and CFGB built from the same
revision as the editor. The editor reads the site settings from `cfgb.yaml`,
such as the languages and the content and topics file locations, from a build
of your blog. From a CFGB checkout:

```sh
go build -o /tmp/cfgb ./cmd/cfgb
(cd /path/to/blog && /tmp/cfgb build --out dist)
npm --prefix renderer ci
npm --prefix editor ci
npm --prefix editor run build:local
npm --prefix editor run local -- --repo /path/to/blog
```

Open <http://127.0.0.1:5173/>. `--port PORT` chooses another port. The server
listens only on the local machine.

Choose a page, edit it, then select **Review changes** and **Save to checkout**.
The editor writes the Markdown and images into the checkout; review them with
Git and commit when ready. If a file changed on disk meanwhile, the editor asks
you to reload the comparison base and review again.

The editor reads the site settings from `dist/markdown-index.json` in the
checkout. `--index /absolute/path/to/markdown-index.json` names another file.
Rebuild the blog and restart the editor after changing `cfgb.yaml`. The pages'
URLs and the link cards are read from the checkout each time the editor loads,
so new articles and slugs need no rebuild. An index built by an older CFGB may
lack the topics file or link-card location; the editor then hides the topic
picker or shows no link cards.

## Drafts on Cloudflare

Opening the deployed editor starts a new draft from the production branch. The
first save creates the draft's branch, such as `edit/20261213-031245-my-article`:
the UTC time the draft started and the page's directory name. Later saves go to
the same branch. **Open draft PR** opens the draft's pull request, where the
build checks and preview run.

The **Draft** menu lists the repository's `edit/` branches, newest first;
select one to resume it. Deleting a branch deletes its draft, so enable GitHub's
automatic deletion of merged branches.

If the branch moved since you loaded it, saving reports a conflict. **Reload
changed files** refreshes the comparison base and keeps your edits; review the
diff and save again. If the draft's branch was deleted, reloading moves your
edits to a new draft. Two drafts of the same page started in the same second
get the same branch name: the second save reports a conflict, and saving again
after reloading creates its own branch.

## Deploying to Cloudflare

You need:

- A host name for the editor, such as `edit.example.com`, in a zone on your
  Cloudflare account, protected by a self-hosted Cloudflare Access application
  that admits the people who may edit. The Worker checks the Access assertion on
  every request. Its `workers.dev` and preview URLs are disabled.
- A GitHub App with **Contents** and **Pull requests** read and write
  permissions, installed on the blog repository only.
- `markdown-index.json` from a build of the blog, by CFGB from the same
  revision as the editor, for the site settings from `cfgb.yaml`. Redeploy
  after changing `cfgb.yaml`. The editor reads the pages' URLs and the link
  cards from the repository at the commit it edits, so new articles need no
  redeploy.

To list the URLs, the Worker reads the front matter of every article it has
not read since it started. On the Workers Free plan, which allows 10 ms of CPU
time a request, loading a blog of more than about a hundred articles can fail;
use the Paid plan for such a blog.

Keep the deployment settings outside the CFGB checkout, for example as
`NAME=value` lines in `~/.config/cfgb/editor.env`:

| Variable | Value |
| --- | --- |
| `CFGB_EDITOR_HOSTNAME` | The editor's host name |
| `CFGB_ACCESS_ISSUER` | The Access team URL, such as `https://team.cloudflareaccess.com` |
| `CFGB_ACCESS_AUD` | The Access application's audience tag |
| `CFGB_REPOSITORY` | The blog repository as `owner/name` |
| `CFGB_BASE_BRANCH` | The production branch, `main` by default |
| `CFGB_APP_ID` | The GitHub App ID |
| `CFGB_INSTALLATION_ID` | The App's installation ID on the repository |

The App's private key becomes the Worker secret `CFGB_APP_PRIVATE_KEY`. Put the
PEM file that GitHub downloads into a secrets file outside the checkout:

```sh
(umask 077; jq -n --rawfile key /path/to/app.private-key.pem \
  '{CFGB_APP_PRIVATE_KEY: $key}' > ~/.config/cfgb/editor-secrets.json)
```

Sign in with `cf auth login` or set `CLOUDFLARE_API_TOKEN`, then deploy from
the CFGB checkout with the editor's pinned Cloudflare CLI:

```sh
npm --prefix renderer ci
npm --prefix editor ci
set -a; . ~/.config/cfgb/editor.env; set +a
CFGB_SITE="$(jq -c '{schemaVersion, cfgbVersion, baseUrl, contentRoot, topicsFile, linkcardsDir, locales}' \
  /path/to/blog/dist/markdown-index.json)"
export CFGB_SITE
cd editor
npm run deploy -- --secrets-file ~/.config/cfgb/editor-secrets.json
```

The build stops if a setting is missing.
