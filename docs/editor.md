# Editor

A browser editor for CFGB blogs. Open a page, choose its language, and edit it
in a rich-text editor (Milkdown) or as Markdown source (CodeMirror). An
article's title is edited above its text, its other front matter in a form
beside it, and its preview has a window of its own.

The editor runs in two ways:

- **Locally**, saving to a checkout of your blog without credentials.
- **On Cloudflare Workers** behind Cloudflare Access, committing each draft to
  its own branch and pull request through a GitHub App, either as the App or
  as each person, who [signs in to GitHub](#github-sign-in).

The header and the browser tab show your blog's `site.title` and, when set,
its `site.image`. The editor shows the image file itself when it is a regular
file, not a symlink, that the browser can display; an SVG needs the `.svg`
extension. Otherwise it keeps its own mark. The screenshots below show the
local editor. On Cloudflare, the header also has the **Draft** menu and
**Open draft PR**.

## Editing

![The editor with an English article open and its settings](images/editor.png)

1. **New article.** Starts an article in a new folder under `posts/<year>/`.
   The folder name starts with today's date in UTC; add the subject after it
   and choose the language. The article opens with its URL slug set to the
   folder name without the date and its publication time set to now, and is
   saved with your other changes.
2. **Pages.** Articles by year, newest first, then the home page, About and the
   side column, each with the languages it is written in. Only the current
   year is open at first; click a year to open or close it. Type in **Filter
   pages** to narrow the list to the pages whose path or name contains the
   text, in every year.
3. **Languages.** A tab per configured language. A tab marked `+` has no file
   yet; open it to start that translation, or
   [translate the article](#translation) into it.
4. **Markdown source.** Switches between the rich-text editor and the Markdown
   itself, front matter included. With Workers AI, **Check Markdown** beside it
   [finds Markdown mistakes](#markdown-check).
5. **Toolbar.** Undo and redo; the text style (text or a heading); bold,
   italic, strikethrough, inline code and links; lists, task lists, quotes,
   code blocks, tables and dividers; **Image**, which picks an image file;
   and **Find**. Each button's tooltip names its keyboard shortcut, if it has one. See
   [Rich-text editing](#rich-text-editing).
6. **Title.** The article's `title`, edited where readers see it. The line
   above it is the article's address.
7. **The page.** The rich-text editor, with images, link cards and diagrams
   shown in place.
8. **Settings.** The rest of the article's
   [front matter](writing.md#articles): its lead, with its length in words,
   or in characters for Japanese and Chinese, and the length the
   [writing guide](writing.md#the-lead) suggests, and
   [**Suggest a lead**](#lead-suggestions); its URL slug, publication
   and update times, topics, social image and old URLs. **Now** sets a time to
   the current time in your time zone. **Front matter YAML** at the bottom
   shows the YAML itself, for anything the form does not cover.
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

### Rich-text editing

- **Selected text** shows a bubble with bold, italic, strikethrough, inline
  code and **Link**. Typing text between backticks, such as `` `make` ``,
  also makes inline code; with a Japanese input method on, the backtick key
  may type the full-width `｀`, so use `</>` or Ctrl+E (⌘E) instead.
- **Links.** **Link** or Ctrl+K (⌘K) opens the link editor at the selection:
  the address, and the text to show when nothing is selected. It suggests the
  site's other articles by the address of their Markdown file, relative to
  the page, as [links to other articles](writing.md#links) use them. Editing
  the page closes the link editor. With the
  cursor in a link, the bubble shows its address, **Edit** and **Remove**.
  Pasting a web address over selected text links the text.
- **Blocks.** Type `/` in an empty paragraph to choose a block to insert:
  headings, lists, a task list, a quote, a note, tip, important, warning or
  caution [alert](writing.md#markdown), a code block, a Mermaid diagram, a
  table, a divider or an image. Type after the slash to narrow the list; Enter
  inserts and Escape keeps the slash. Beside the block under the pointer,
  **+** opens the same list for a new block below, or a new item below a list
  item, and dragging **⠿** moves the block.
- **Code blocks** have a field for their language above them, suggesting the
  languages the build highlights, and `mermaid` for a diagram. The title of a
  code block, such as `title="main.go"`, is shown beside it; edit it in the
  Markdown source.
- **Tables.** With the cursor in a table, a second toolbar adds rows and
  columns, aligns the column, and deletes the row, the column or the table.
  Tab moves to the next cell. The header row cannot be deleted alone.
- **Find and replace.** **Find** or Ctrl+F (⌘F) in the editor opens the find
  bar, which marks every match. Enter goes to the next match and Shift+Enter
  to the previous one; **Replace** changes the selected match and
  **Replace all** every one. It works in the Markdown source too.
- **Length.** Under the page, the length of its text in words, or in
  characters for Japanese and Chinese, without its Markdown markup.

#### Images

**Image** picks an image file, and images pasted or dropped into the page are
added too: each goes after the paragraph at the cursor or where it was
dropped, or in place of an empty paragraph, and into the page's `assets/`
directory. In a table cell, it goes into the cell. In the Markdown source,
an image goes after the block at the cursor or where it was dropped, such as
a paragraph, a whole list or a code block, or at the end of the page from the
front matter. An image you delete from the page again is neither reviewed nor
saved; undo the deletion to keep it.

Click an image to edit it:

- **Alt text** describes the image for readers who cannot see it.
- **Caption** is the image's title, shown under an image alone in its
  paragraph, which the site [centers as a figure](writing.md#images).
- **Width** and **Resize** scale a PNG, JPEG or WebP image to that many
  pixels wide, keeping its proportions and format, such as a screenshot
  taken at twice the screen's resolution. The resized image is a new file
  for this image; an original that you added in this draft and the page no
  longer uses is not saved, and one in the repository stays for the pages
  and languages that use it. SVG and GIF images are not resized, and a
  resized animated PNG or WebP image keeps only its first frame.
- **Replace…** puts another image file in its place, keeping its alt text
  and caption. **Remove** deletes the image from the page.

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

### Writing aids

With Cloudflare Workers AI, the editor suggests leads, checks the Markdown of
a page and translates articles. Each aid changes the page only when you ask it
to, and you review every change before saving it.

The editor uses DeepSeek V4.1 Flash
(`@cf/deepseek-ai/deepseek-v4.1-flash-1214`) at low reasoning effort, which
answers in seconds, or for a long translation in a minute or two. Workers AI
bills the Cloudflare account the editor uses; this model needs the Workers
Paid plan or prepaid AI Gateway credits. See
[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).
The deployed editor uses its Worker's AI binding. The local editor offers the
aids only when it has an [API token](#workers-ai-in-the-local-editor).

#### Lead suggestions

**Suggest a lead** asks Workers AI to write a lead for the open
article, in its language and in your voice. It sends Workers AI the article's
title and Markdown, with the leads of up to four other articles in the same
language as examples of how you write them. These come from the last article
folders in name order, as the page list shows them, so a folder named for its
creation date counts by that date, not by its publication time. The
suggestion appears under the field: **Use it** replaces the lead, **Try again**
asks for another and **Dismiss** keeps your lead. Nothing changes until you
use a suggestion; edit it like any lead before saving.

#### Markdown check

**Check Markdown** sends the Markdown of the open page, without its front
matter, and lists what will not render as you meant: for example an unclosed
link or code fence, a heading without a space after `##`, a table row with
more cells than its header, leftover Hatena notation, or emphasis that does
not work next to Japanese, such as `_強調_` or `**重要。**と`. Each finding
shows its line, the text and its correction. **Fix** makes that change in the
page, and **Ignore** drops the finding. The findings are the model's
judgement: it can miss mistakes, and a correction can be wrong, so review
each one. The findings are for the page as it was checked: after you edit it
yourself, **Fix** drops them, and you check again. Opening another page drops
them too.

#### Translation

When you open a new translation of an article, a `+` tab with nothing written
yet, **Translate from** each language the article has fills it with the
article translated by Workers AI. It sends the article's title, lead and
Markdown, with the lead and first paragraphs of up to two other articles you
wrote in the new language, chosen as for lead suggestions, as samples of your
style. Code, URLs, link and image destinations, raw HTML and diagrams are kept
as they are, so a link to another article still points at its file in the
original language. The translation gets the title and lead from the model,
the original's slug, topics and social image, and the current time as its
publication time; old URLs are not copied. A new translation in which you
have already written is not replaced. Read the translation through and edit
it before saving.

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
including link cards, code highlighting and Mermaid diagrams. Page layout and
image processing differ from the published site; the draft's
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
revision as the editor. The editor gets the site settings from your blog's
`cfgb.yaml`, such as the languages and the content and topics file locations,
by running `cfgb editor-settings` in the checkout. From a CFGB checkout:

```sh
go build -o /tmp/cfgb ./cmd/cfgb
npm --prefix renderer ci
npm --prefix editor ci
npm --prefix editor run build:local
npm --prefix editor run local -- --repo /path/to/blog --cfgb /tmp/cfgb
```

Open <http://127.0.0.1:5173/>. Without `--cfgb PATH`, the editor runs the
`cfgb` on your `PATH`. `--config FILE`, relative to the checkout, selects
another configuration file, and `--port PORT` another port. The server listens
only on the local machine.

Choose a page, edit it, then select **Review changes** and **Save to checkout**.
The editor writes the Markdown and images into the checkout; review them with
Git and commit when ready. If a file changed on disk meanwhile, the editor asks
you to reload the comparison base and review again.

Restart the editor after changing `cfgb.yaml`. The pages' URLs and the link
cards are read from the checkout each time the editor loads, so new articles
and slugs need no restart.

### Workers AI in the local editor

To use the [writing aids](#writing-aids) locally, start the editor with a
Cloudflare API token that may use Workers AI, such as one from the **Workers
AI** token template, and the account to bill:

```sh
export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account ID>
npm --prefix editor run local -- --repo /path/to/blog --cfgb /tmp/cfgb
```

Without both variables, the editor works without the writing aids.

## Drafts on Cloudflare

Opening the deployed editor starts a new draft from the production branch. The
first save creates the draft's branch, such as `edit/20261213-031245-my-article`:
the UTC time the draft started and the page's directory name. Later saves go to
the same branch. **Open draft PR** opens the draft's pull request, where the
build checks and preview run.

The commits and pull requests are the GitHub App's, or with
[GitHub sign-in](#github-sign-in) those of the person who signed in, whose
account the header shows.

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

`cfgb deploy-editor` deploys the editor of the CFGB release that runs it. It
first reads the deployed editor's settings and host name from Cloudflare and
does nothing if that editor already runs this release with the settings in
`cfgb.yaml` at its host name, so it can run after every production deploy.
The editor reads the pages' URLs and the link cards from the repository at the
commit it edits, so new articles need no redeploy.

You need:

- A host name for the editor, such as `edit.example.com`, in a zone on your
  Cloudflare account, protected by a self-hosted Cloudflare Access application
  that admits the people who may edit. The Worker checks the Access assertion on
  every request. Its `workers.dev` and preview URLs are disabled.
- A GitHub App with **Contents** and **Pull requests** read and write
  permissions, installed on the blog repository only.
- A Cloudflare API token like the [deploy token](cloudflare.md#api-tokens),
  with Zone → Workers Routes → Edit for the editor's zone. The first deploy
  creates the editor's Worker and its custom domain, so it needs Workers →
  Admin.

The editor's Worker has a Workers AI binding for the
[writing aids](#writing-aids), billed to the account it runs on.

To list the URLs, the Worker reads the front matter of every article it has
not read since it started. On the Workers Free plan, which allows 10 ms of CPU
time a request, loading a blog of more than about a hundred articles can fail;
use the Paid plan for such a blog.

Add the deployment to the blog's `cfgb.yaml`; none of these values is secret:

```yaml
editor:
  hostname: edit.example.com
  # workerName: cfgb-editor
  access:
    issuer: https://team.cloudflareaccess.com
    audience: <the Access application's audience tag>
  github:
    repository: owner/blog
    appId: 123456
    installationId: 12345678
```

The editor saves drafts against `deploy.productionBranch`, and it reads the
content, topics and link-card locations and the languages from the same file.
[Configuration](configuration.md) describes each setting.

The App's private key becomes the Worker secret `CFGB_APP_PRIVATE_KEY`. Keep
the PEM file that GitHub downloads outside the repository, and deploy the
first time from the blog's checkout with it:

```sh
cfgb deploy-editor --private-key ~/Downloads/app.private-key.pem
```

The command asks for the API token unless `CLOUDFLARE_API_TOKEN` is set. Unless
`CLOUDFLARE_ACCOUNT_ID` is set, it deploys to the Cloudflare account the token
reaches, and asks you to set the variable if the token reaches several or
Cloudflare refuses to list them for it. With
[CFGB's container image](building.md#building-in-a-container) in place of an
installed `cfgb`, run it in a terminal and mount the key:

```sh
docker run --rm -it --user "$(id -u):$(id -g)" --volume "$PWD:/blog" \
  --mount type=bind,source="$HOME/Downloads/app.private-key.pem",target=/run/app.pem,readonly \
  ghcr.io/ymmt2005/cfgb:<tag> deploy-editor --private-key /run/app.pem
```

Later deploys keep the key, so they need no `--private-key`; the command asks
for one when the Worker has no key. Passing a key deploys even an up-to-date
editor and replaces the key. After deploying, the command reads the settings
back and fails if the Worker lacks the key. `--dry-run` checks the upload with
the Cloudflare CLI without publishing.

To update the editor with each release, run the command after `cfgb deploy` in
the [production deploy job](github-actions.md#cloudflare-workers):

```sh
cfgb build --force --out dist && cfgb deploy --from dist && cfgb deploy-editor
```

The command deploys again when the release or a setting changed: the editor's
host name, Access application, repository, App, GitHub authentication,
production branch, content locations, languages, base URL, site title or site
image path. The deployed editor shows the title from its last deploy, and reads
the image from the commit it edits. A new `editor.workerName` is a new Worker,
which needs `--private-key` (or `--client-secret`), and where people sign in to
GitHub again; delete the old Worker in the Cloudflare dashboard.

The editor's Worker declares a Durable Object for [GitHub sign-in](#github-sign-in),
whichever GitHub authentication it uses. Once a CFGB release with GitHub sign-in
has deployed the editor, Cloudflare refuses to deploy it from an older release
or to roll it back to an earlier version: update CFGB instead, or delete the
Worker and deploy it again.

The Cloudflare CLI moves `editor.hostname` to the editor's Worker even when
another Worker, such as the blog's, serves that host name, so give the editor a
host name of its own.

### GitHub sign-in

By default, the editor reaches the repository with the GitHub App's
installation token, so every draft is committed by the App for whoever Access
admits. With `editor.github.auth: user`, each person signs in to GitHub
instead, and the editor commits and opens pull requests as them, with the App's
user access token: it reaches only the repositories where the App is
installed, with the permissions that both the App and the person have. A person
who cannot push to the repository cannot save drafts. Cloudflare Access still
decides who opens the editor.

In the App's settings on GitHub:

- Add the **Callback URL** `https://<editor.hostname>/api/auth/callback`.
- Keep **Expire user authorization tokens** on, as GitHub recommends. The
  editor refreshes a token when its eight hours are about to run out.
- Generate a **client secret**, and note the **Client ID**.

Then set the mode and the client ID in `cfgb.yaml`, in place of `appId` and
`installationId`:

```yaml
editor:
  github:
    repository: owner/blog
    auth: user
    clientId: Iv23liExampleClientId
```

The client secret becomes the Worker secret `CFGB_CLIENT_SECRET`. Save it to a
file outside the repository and deploy with it, as with the private key:

```sh
cfgb deploy-editor --client-secret ~/cfgb-client-secret.txt
```

Later deploys keep it. Switching from the default mode needs
`--client-secret` once, and `--private-key` is refused with
`auth: user`, as is `--client-secret` without it. The Worker keeps the other
mode's secret, so switching back to `installation` reuses the private key it
had, or asks for `--private-key` when it has none.

The editor sends people to GitHub when they open it without a session. The
Worker keeps each person's token in a Durable Object for their Access
identity, so one sign-in serves all their tabs and browsers, and signing in
again replaces it. That object refreshes the token when it is about to expire,
for one request at a time, as GitHub's refresh tokens work once. Each refresh
brings a new refresh token, so the session ends only when the person has not
used the editor for six months, when GitHub revokes the token, or when the
editor is deployed with another `clientId`. If it ends while they edit,
such as when GitHub revokes the token, the status bar links to a sign-in in a
new tab, and the edits stay in the page; try the action again after signing
in.

If Access also signs people in with GitHub, that is a separate sign-in:
Access does not give the editor a GitHub token. Once a person has authorized
the App, GitHub returns them to the editor without asking again. The editor
does not compare the two accounts; it commits as the GitHub account that
signed in to the editor.
