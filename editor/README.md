# CFGB Editor

The editor runs on a local checkout or as an optional Cloudflare Worker. Open a page,
select its language and edit in Milkdown or CodeMirror. Article frontmatter is
available as raw YAML. Compare another language in the read-only preview pane.
Images added by file picker, paste or drop go into the page's shared `assets/`
directory. Review the diff and commit to save the page's edited languages and
images together. Open or revisit the branch's draft pull request from the editor.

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
npm --prefix editor run build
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

## Build and configure the Worker

Use CFGB and the editor from the same revision. Build a content repository to
produce `dist/markdown-index.json`. The index carries the configured content root
and languages, plus the routes and link cards published at that revision.
Refresh the editor's copy after the next build when you want current routes.

From the CFGB checkout:

```sh
npm --prefix renderer ci
npm --prefix editor ci
mkdir -p editor/public
cp /path/to/blog/dist/markdown-index.json editor/public/
npm --prefix editor run build
```

Bind the Worker to the hostname you protect with a self-hosted Cloudflare Access
application. Configure the approved people in Access. The Worker checks the
signed Access assertion for both UI assets and API requests. Its deployment
configuration disables workers.dev and Preview URLs.

Set the following Worker variables for the editor deployment.

| Variable | Value |
| --- | --- |
| `CFGB_ACCESS_ISSUER` | Team URL such as `https://team.cloudflareaccess.com` |
| `CFGB_ACCESS_AUD` | Application audience from Cloudflare Access |
| `CFGB_REPOSITORY` | Selected repository in `owner/name` form |
| `CFGB_BASE_BRANCH` | Publication branch, default `main` |
| `CFGB_DRAFT_BRANCH` | Separate branch used by this editor deployment |
| `CFGB_EXACT_PREVIEW_URL` | Optional HTTPS link to the built draft preview |
| `CFGB_INSTALLATION_ID` | GitHub App installation ID |

Choose either GitHub App setup below. Keep private keys and broker secrets in
Cloudflare Worker secrets. The GitHub App needs Contents and Pull requests
read/write permissions. Install it on the chosen repository. Use the draft
branch protection and existing checks for your publication workflow. Save
uses a non-force branch update and reports a conflict after a concurrent move.
Use **Reload changed files** after a conflict to refresh the comparison base
while retaining your edited text. Review the new diff before committing again.

### Bring your own GitHub App

Set `CFGB_APP_ID` and store `CFGB_APP_PRIVATE_KEY` with Wrangler secret commands.
The Worker requests installation tokens scoped to the configured repository.

### Use a shared GitHub App

Set `CFGB_APP_BROKER_URL` to the operator's HTTPS `/token` endpoint and put the
deployment grant secret in `CFGB_APP_BROKER_SECRET`. The App operator can use
`wrangler.broker.jsonc` to deploy the broker separately with the App ID and
private key. The broker authorizes each request against the deployment grant
and the verified Access identity. App installation and grant provisioning are
operator-managed.

Store `CFGB_BROKER_GRANTS` on the **broker** as JSON keyed by each deployment
secret's lowercase SHA-256 digest. For each grant, set `repository`,
`installation` as a string, Access `issuer`, Access `audience`, and `subjects`
as the authorized Access subject IDs. Use a random secret per deployment and
remove its grant to revoke access. The private key stays on the broker.

## Verify

```sh
npm --prefix editor test
npm --prefix editor run build
cd editor
npm exec -- wrangler deploy --dry-run
npm exec -- wrangler deploy --config wrangler.broker.jsonc --dry-run
```

The browser suite uses the repository's Playwright installation.

```sh
CFGB_EXAMPLE=/path/to/cfgb-example node --test editor/tests/browser.mjs
```

The browser suite covers unedited corpus round trips, targeted alert and fenced
code edits, the draft diff and a multi-language save. Local tests exercise the
Git Data request sequence and branch conflicts. Provision a development Access
application and App installation to verify a deployed Worker against live services.
