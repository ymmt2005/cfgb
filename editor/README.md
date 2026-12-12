# CFGB Editor

The editor runs on a local checkout or as an optional Cloudflare Worker. Open a page,
select its language and edit in Milkdown or CodeMirror. Article frontmatter is
available as raw YAML. Compare another language in the read-only preview pane.
Images added by file picker, paste or drop go into the page's shared `assets/`
directory. Review the diff and commit to save the page's edited languages and
images together. Each draft is its own branch and pull request.

The preview uses the shared CFGB Markdown processor and the last build's route
and link-card index. It reads original images from the draft and renders Mermaid
with Pele. Published layout, image processing and Expressive Code run in Astro.
Use the existing draft build and private-preview workflow for an exact preview.
The editor labels a missing draft route or a version mismatch as approximate.
The pull request's checks handle content validation.

## Run locally

Use Node and npm from the [CFGB build requirements](../README.md). Build your
blog once with CFGB from the same revision to produce its Markdown index. From
the CFGB source checkout:

```sh
go build -o /tmp/cfgb ./cmd/cfgb
(cd /path/to/blog && /tmp/cfgb build --out dist)
npm --prefix renderer ci
npm --prefix editor ci
npm --prefix editor run build:local
npm --prefix editor run local -- --repo /path/to/blog
```

Open `http://127.0.0.1:5173/` on the machine running the editor. Set
`--port PORT` to choose another port. The server needs no Access or GitHub App
credentials and listens on IPv4 loopback. Run it from your own machine for a
local browser session.

Choose a page, edit it, then select **Review changes** and **Save to checkout**.
The editor writes Markdown and images to the selected checkout. Review the
results with Git and commit them when ready. If a file changed on disk, reload
the comparison base and review your edits again before saving. Local editing
uses regular files and directories within the checkout.

The editor reads `dist/markdown-index.json` under the checkout by default.
Pass `--index /absolute/path/to/markdown-index.json` when your build output is
elsewhere. Rebuild the site and restart the editor to refresh its route index
after changing slugs, languages, or other site settings.

## Drafts

The Worker edits one draft at a time. Opening the editor starts a new draft from
the publication branch. The first commit creates its branch, such as
`edit/20261213-031245-my-article`: the UTC time the draft started and the page's
directory name, keeping only ASCII letters, digits, `.`, `_` and `-`. Later
commits go to the same branch. Two new drafts of the same page whose first
commits land in the same second get the same name: the second reports a
conflict, and committing again after **Reload changed files** creates its own
branch. **Open draft PR** opens the draft's pull request,
or links the one already open. The branch's build checks and preview run there.

The **Draft** menu lists every `edit/` branch in the repository, newest first.
Select one to resume it; the page address keeps the selected draft. Deleting a
branch removes its draft. Enable GitHub's automatic deletion of head branches so
merged drafts leave the menu.

## Build and deploy the Worker

Use CFGB and the editor from the same revision. Build a content repository to
produce `dist/markdown-index.json`. The index carries the configured content root
and languages, plus the routes and link cards published at that revision.
Refresh the editor's copy and redeploy when you want current routes.

Bind the Worker to a hostname you protect with a self-hosted Cloudflare Access
application. Configure the approved people in Access. The Worker checks the
signed Access assertion for both UI assets and API requests. Its deployment
configuration disables workers.dev and Preview URLs.

Create a GitHub App with Contents and Pull requests read/write permissions and
install it on the content repository only. The Worker requests installation
tokens scoped to that repository. Saves use a non-force branch update and report
a conflict after a concurrent move. Use **Reload changed files** after a
conflict to refresh the comparison base while retaining your edited text.
If the draft's branch was deleted, reloading moves your edits to a new draft.
Review the new diff before committing again.

`cloudflare.config.ts` reads each deployment's values from the environment, and
the build stops when one is missing. Keep them outside the CFGB checkout, for
example as `NAME=value` lines in `~/.config/cfgb/editor.env`.

| Variable | Value |
| --- | --- |
| `CFGB_EDITOR_HOSTNAME` | Hostname protected by Access, such as `edit.example.com` |
| `CFGB_ACCESS_ISSUER` | Team URL such as `https://team.cloudflareaccess.com` |
| `CFGB_ACCESS_AUD` | Application audience from Cloudflare Access |
| `CFGB_REPOSITORY` | Content repository in `owner/name` form |
| `CFGB_BASE_BRANCH` | Publication branch, default `main` |
| `CFGB_APP_ID` | GitHub App ID |
| `CFGB_INSTALLATION_ID` | The App's installation ID on the repository |

The App's private key is the Worker secret `CFGB_APP_PRIVATE_KEY`. Put it in a
JSON secrets file outside the checkout; `cf deploy` uploads it with the version.
Use the PEM file GitHub downloads unchanged:

```sh
(umask 077; jq -n --rawfile key /path/to/app.private-key.pem \
  '{CFGB_APP_PRIVATE_KEY: $key}' > ~/.config/cfgb/editor-secrets.json)
```

From the CFGB checkout, sign in with `cf auth login` or set
`CLOUDFLARE_API_TOKEN`, then deploy with the editor's pinned `cf`.

```sh
npm --prefix renderer ci
npm --prefix editor ci
mkdir -p editor/public
cp /path/to/blog/dist/markdown-index.json editor/public/
set -a; . ~/.config/cfgb/editor.env; set +a
cd editor
npm run deploy -- --secrets-file ~/.config/cfgb/editor-secrets.json
```

## Verify

```sh
npm --prefix editor test
npm --prefix editor run build:local
cd editor
npm exec -- cf deploy --dry-run
```

The dry run builds and validates the Worker without credentials or uploads. It
needs the deployment variables, which may be placeholders.
The browser suite uses the repository's Playwright installation and the local
build.

```sh
CFGB_EXAMPLE=/path/to/cfgb-example node --test editor/tests/browser.mjs
```

The browser suite covers unedited corpus round trips, targeted alert and fenced
code edits, the draft diff, a multi-language save, and starting and resuming
drafts. Local tests exercise the Git Data request sequence, draft branch names
and branch conflicts. Provision a development Access application and App
installation to verify a deployed Worker against live services.
