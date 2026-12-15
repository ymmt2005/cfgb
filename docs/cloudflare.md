# Cloudflare Workers

On Cloudflare, the site is served by Workers Static Assets with a small Worker:

- `/` redirects each visitor to their language, from the language menu's cookie
  or the browser's preferences.
- Missing pages get the 404 page of their language.
- Aliases are redirects, and pages carry security headers.
- The site is served on the host name of `site.baseUrl`. The Worker's
  `workers.dev` address stays disabled.

Publishing there takes these steps:

1. [Set up](#setting-up) the domain, an [API token](#api-tokens) and the Worker
   name.
2. [Deploy](#deploying) the production branch.
3. Optionally, [set up Access](#setting-up-access) and upload other branches as
   [private previews](#private-previews).

Run the commands by hand, from
[GitHub Actions](github-actions.md#cloudflare-workers) or from
[Workers Builds](workers-builds.md). They exit with the
[codes](building.md#exit-codes) that `cfgb build` uses.

## Setting up

1. Add the domain of `site.baseUrl` to your Cloudflare account.
2. Create a Cloudflare [API token](#api-tokens) that can deploy Workers.
3. Choose a Worker name. The first deploy creates the Worker and attaches the
   host name of `site.baseUrl` as its custom domain, with its DNS record.

`cfgb deploy` reads these environment variables:

| Variable | Value |
| --- | --- |
| `CFGB_CF_WORKER_NAME` | The Worker name |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` | The API token |

## API tokens

Create custom API tokens rather than starting from Cloudflare's templates,
which grant much more. Workers Builds accepts only user tokens, created at
**My Profile → API Tokens**; elsewhere, such as in GitHub Actions, an account
token from **Manage Account → Account API Tokens** also works. Do not use the
token that Workers Builds offers to create, which can edit every zone, KV and
R2.

| Token | Permissions |
| --- | --- |
| Deploy (`CLOUDFLARE_API_TOKEN`) | Account → Workers → Edit, and Zone → Workers Routes → Edit for the site's zone. The first deploy creates the Worker and its custom domain, so it needs Workers → Admin instead of Edit; lower it to Edit afterwards. |
| Preview upload (`CLOUDFLARE_API_TOKEN` in the `preview` environment of [GitHub Actions](github-actions.md#cloudflare-workers)) | Account → Workers → Edit. It lacks the deploy token's zone permission, but it can still deploy the Worker; see [who can use it](github-actions.md#repository-settings). |
| Access check (`CFGB_CF_ACCESS_API_TOKEN`) | Account → Access: Apps and Policies → Read. Add Access: Groups → Read when a Service Auth policy uses a group, and Access: Service Tokens → Read when a policy names the service token by ID. |

Workers → Edit replaces the legacy Workers Scripts → Edit. Grant it on the
whole account rather than on selected Workers: a Worker can be selected only
once it exists, and Cloudflare's per-Worker roles do not cover custom domains.
Limit zone permissions to the site's zone.

Keep tokens in the secret store of whatever runs the command; never commit them
or put them in `cfgb.yaml`.

## Deploying

On the production branch (`deploy.productionBranch`, `main` by default):

```sh
cfgb build --force --out dist
cfgb deploy --from dist --dry-run
cfgb deploy --from dist
```

`--dry-run` checks the upload without publishing. It needs no API token, but
`CFGB_CF_WORKER_NAME` and `CLOUDFLARE_ACCOUNT_ID` must be set; placeholders
work.
`--from` is relative to the current directory.

Deploy uploads the built output as it is, including any change you made to it
after the build. Before uploading, it checks that:

- the current Git branch is the production branch;
- every article has a lead;
- no article's `publishedAt` or `updatedAt` is in the future;
- the output matches the toolchain of this CFGB release. Rebuild after
  upgrading CFGB.

Run `deploy` in the same environment as `build`, soon after it: the build
leaves its upload tools in a temporary directory, and the upload removes them.
Copying `dist/` to another machine and deploying there is not supported.

## Private previews

`cfgb preview` uploads a branch as a Worker preview and refuses to do so unless
Cloudflare Access protects it. The Worker must already exist, so deploy the
production site first, and it needs a `workers.dev` subdomain or a custom
preview domain for the preview URLs. A preview before the first production
deploy fails with `E_PREVIEW_ACCESS`. Each branch keeps its own preview URL.
Previews allow articles dated in the future, and still require leads.

### Setting up Access

CFGB checks Access but does not configure it. In Cloudflare Zero Trust:

1. Create an Access service token for CFGB's checks.
2. Create a self-hosted Access application whose destination is the Worker's
   previews (the `preview_worker` destination type, for this Worker). In the
   dashboard, add a Workers destination, select the Worker, and choose its
   preview URLs.
3. Give it an Allow policy for the people who review drafts, and a Service
   Auth policy that accepts the service token. Do not add Bypass policies.
4. Save the application. Until it is saved, previews fail with
   `E_PREVIEW_ACCESS`.

Previews then need three more secrets:

| Variable | Value |
| --- | --- |
| `CFGB_CF_ACCESS_API_TOKEN` | An API token that reads Access applications and policies |
| `CFGB_CF_ACCESS_CLIENT_ID` | The service token's client ID |
| `CFGB_CF_ACCESS_CLIENT_SECRET` | The service token's client secret |

### Previewing

On any branch other than the production branch:

```sh
cfgb build --force --out dist
cfgb preview --from dist --dry-run
cfgb preview --from dist
```

The dry run reads the Worker and its Access application and policies through
the Cloudflare API, so it needs the API token and all three Access secrets. It
changes nothing, and its local `cf` dry run checks only the upload's
arguments. A real preview enables the Worker's
preview URLs, uploads, and checks that every preview host refuses anonymous
requests and serves the site to the service token. Cloudflare takes a while to
serve a new upload, so for up to two minutes it retries a host that does not
serve it yet. A new branch's preview host can answer HTTP 404 before Access
protects it, so within the same two minutes it also retries an anonymous HTTP
404 until Access denies the request; any other anonymous response that Access
does not deny fails at once. It prints the preview URLs only after those checks pass. A later
production deploy disables preview URLs again, and the next preview re-enables
them after the same checks.

When the checks fail, `cfgb preview` leaves the upload as the branch's latest
preview, which the branch URL serves until the branch's next preview. If Access
did not deny an anonymous request, the upload is public. The error prints the
command that [removes the preview](#removing-a-preview); run it when the upload
must not stay.

A preview prints two kinds of URL:

```text
Private preview of branch my-draft: https://my-draft-my-blog.example.workers.dev/
Private preview of this upload: https://1a2b3c4d-my-blog.example.workers.dev/
```

The branch URL stays the same and serves the branch's latest preview. The
upload URL serves only this upload, and the next push gets another one.

Previews of merged or deleted branches are not cleaned up automatically;
[remove them](#removing-a-preview) when they are no longer needed.

### Removing a preview

`cf previews delete` removes a branch's preview with all of its uploads; `cf`
has no command that removes one upload. Deleting a preview needs a token with Workers Admin, Workers Scripts Write, or Individual Workers Editor or Admin
for the site's Worker. Workers Editor can upload a preview but cannot delete
one, so the preview upload token may be refused. Run the `cf` version that CFGB
pins in `renderer/package.json`:

```sh
CLOUDFLARE_ACCOUNT_ID=<account ID> CLOUDFLARE_API_TOKEN=<token> \
  npx cf@<version> previews delete <preview> --worker <worker>
```

A failed `cfgb preview` prints this command with the version, its preview ID
and the Worker. `<preview>` can also be the branch name. The command asks for
confirmation; `--force` skips it.
