// Runs the built editor Worker in workerd, the Workers runtime, as Cloudflare
// would: with the deployment's compatibility settings, and with Access and
// GitHub answered by fakes. Build it first with scripts/editor-archive.sh.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SignJWT, exportJWK } from "jose";

const editor = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = path.join(editor, ".cloudflare/output/v1/workers/default");
// The Miniflare that the pinned cf CLI uses, with its workerd.
const { Miniflare } = createRequire(path.join(editor, "node_modules/cf/package.json"))("miniflare");

const issuer = "https://team.example.invalid";
const audience = "editor-audience";
const head = "a".repeat(40);
const treeSHA = "b".repeat(40);
const article = "c".repeat(40);
const card = "d".repeat(40);
const commit = "e".repeat(40);
const articlePath = "src/content/posts/2026/Guide/ja.md";
const cardPath = "src/data/linkcards/example.json";
const texts = new Map([
  [article, "---\ntitle: Guide\nslug: guide\n---\n\nこんにちは\n"],
  [card, JSON.stringify({ url: "https://example.org/", title: "Example card" })],
]);

// GitHub's REST and GraphQL answers for one repository, example/blog, whose
// main branch holds one article and one link card, to requests with token.
function github(request, body, calls, token = "installation-token") {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}${url.search}`;
  calls.push(route);
  const repo = "/repos/example/blog";
  if (route === "POST /app/installations/123/access_tokens") return Response.json({ token: "installation-token" }, { status: 201 });
  assert.equal(request.headers.get("Authorization"), `Bearer ${token}`);
  if (route === "GET /user") return Response.json({ login: "octocat" });
  if (route === `GET ${repo}/git/ref/heads/main`) return Response.json({ ref: "refs/heads/main", object: { sha: head } });
  if (route === `GET ${repo}/git/commits/${head}`) return Response.json({ tree: { sha: treeSHA } });
  if (route === `GET ${repo}/git/trees/${treeSHA}?recursive=1`) {
    return Response.json({
      truncated: false,
      tree: [
        { path: articlePath, mode: "100644", type: "blob", sha: article },
        { path: cardPath, mode: "100644", type: "blob", sha: card },
      ],
    });
  }
  if (route === "POST /graphql") {
    const repository = {};
    for (const [, name, sha] of body.query.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/g))
      repository[name] = { text: texts.get(sha), isTruncated: false };
    return Response.json({ data: { repository } });
  }
  if (route === `GET ${repo}/git/matching-refs/heads/edit/`) return Response.json([]);
  if (route === `GET ${repo}/git/blobs/${article}`)
    return Response.json({ content: Buffer.from(texts.get(article)).toString("base64"), encoding: "base64" });
  if (route === `POST ${repo}/git/blobs`) return Response.json({ sha: "f".repeat(40) }, { status: 201 });
  if (route === `POST ${repo}/git/trees`) return Response.json({ sha: "1".repeat(40) }, { status: 201 });
  if (route === `POST ${repo}/git/commits`) return Response.json({ sha: commit }, { status: 201 });
  if (route === `POST ${repo}/git/refs`) return Response.json({ ref: body.ref }, { status: 201 });
  if (request.method === "GET" && url.pathname === `${repo}/pulls`) return Response.json([]);
  if (route === `POST ${repo}/pulls`) return Response.json({ html_url: "https://github.com/example/blog/pull/1" }, { status: 201 });
  return new Response("unexpected request", { status: 500 });
}

test("the built Worker serves a session, a page, a save and a pull request in workerd", async (t) => {
  const config = JSON.parse(await readFile(path.join(output, "worker.config.json"), "utf8"));
  const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = { keys: [{ ...(await exportJWK(access.publicKey)), kid: "access", alg: "RS256", use: "sig" }] };
  const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const calls = [];
  // The deployed configuration, with this test's settings in place of the
  // build's placeholders. The App key is a secret when deployed; the Worker
  // reads it as the same string.
  const text = (value) => ({ type: "text", value });
  const mf = new Miniflare({
    workers: [{
      config: {
        ...config,
        domains: [],
        manifest: {
          mainModule: config.manifest.mainModule,
          modules: { [config.manifest.mainModule]: { type: "esm", contents: await readFile(path.join(output, "bundle", config.manifest.mainModule), "utf8") } },
        },
        assets: { ...config.assets, directory: path.join(output, "assets"), hasUserWorker: true },
        env: {
          ...config.env,
          CFGB_ACCESS_ISSUER: text(issuer),
          CFGB_ACCESS_AUD: text(audience),
          CFGB_REPOSITORY: text("example/blog"),
          CFGB_BASE_BRANCH: text("main"),
          CFGB_APP_ID: text("7"),
          CFGB_INSTALLATION_ID: text("123"),
          CFGB_APP_PRIVATE_KEY: text(appKey),
          CFGB_SITE: text(JSON.stringify({
            schemaVersion: 1, cfgbVersion: "v0.0.0", baseUrl: "https://blog.example.invalid",
            contentRoot: "src/content", linkcardsDir: "src/data/linkcards", locales: { ja: { label: "日本語" } },
          })),
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: async (request) => {
            if (request.url === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
            const body = request.method === "POST" ? await request.text() : "";
            return github(request, body ? JSON.parse(body) : undefined, calls);
          },
        },
      },
    }],
  });
  t.after(() => mf.dispose());

  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "access" })
    .setIssuer(issuer).setAudience(audience).setSubject("writer")
    .setIssuedAt().setExpirationTime("5m")
    .sign(access.privateKey);
  const origin = "https://edit.example.invalid";
  const send = (pathname, init = {}) => mf.dispatchFetch(origin + pathname, {
    ...init, headers: { "Cf-Access-Jwt-Assertion": assertion, Origin: origin, ...init.headers },
  });
  const json = async (response) => {
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  };

  const anonymous = await mf.dispatchFetch(origin + "/api/session");
  assert.equal(anonymous.status, 401, await anonymous.clone().text());
  assert.match(await (await send("/")).text(), /CFGB Editor/);

  const session = await json(await send("/api/session"));
  assert.equal(session.head, head);
  assert.deepEqual(session.files, [{ path: articlePath, kind: "article" }]);
  assert.equal(session.index.entries[articlePath].url, "/ja/posts/guide/");
  assert.equal(session.index.linkcards["https://example.org/"].title, "Example card");

  const page = await json(await send(`/api/file?${new URLSearchParams({ path: articlePath, head })}`));
  assert.equal(page.text, texts.get(article));

  const saved = await json(await send("/api/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      draft: null, head, message: "Edit the guide",
      changes: [{ path: articlePath, content: texts.get(article) + "追記\n", encoding: "utf-8" }],
    }),
  }));
  assert.equal(saved.head, commit);
  assert.match(saved.branch, /^edit\/\d{8}-\d{6}-Guide$/);

  const pull = await json(await send("/api/pull-request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draft: saved.branch, title: "Edit the guide" }),
  }));
  assert.equal(pull.url, "https://github.com/example/blog/pull/1");
  assert.ok(calls.includes("POST /repos/example/blog/git/refs"), calls.join("\n"));
});

test("the built Worker signs a person in to GitHub and uses their token in workerd", async (t) => {
  const config = JSON.parse(await readFile(path.join(output, "worker.config.json"), "utf8"));
  const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = { keys: [{ ...(await exportJWK(access.publicKey)), kid: "access", alg: "RS256", use: "sig" }] };
  const calls = [];
  const exchanges = [];
  const text = (value) => ({ type: "text", value });
  // As cfgb deploy-editor stages it for editor.github.auth: user.
  const env = { ...config.env };
  for (const name of ["CFGB_APP_ID", "CFGB_INSTALLATION_ID", "CFGB_APP_PRIVATE_KEY"]) delete env[name];
  const mf = new Miniflare({
    workers: [{
      config: {
        ...config,
        domains: [],
        manifest: {
          mainModule: config.manifest.mainModule,
          modules: { [config.manifest.mainModule]: { type: "esm", contents: await readFile(path.join(output, "bundle", config.manifest.mainModule), "utf8") } },
        },
        assets: { ...config.assets, directory: path.join(output, "assets"), hasUserWorker: true },
        env: {
          ...env,
          CFGB_ACCESS_ISSUER: text(issuer),
          CFGB_ACCESS_AUD: text(audience),
          CFGB_REPOSITORY: text("example/blog"),
          CFGB_BASE_BRANCH: text("main"),
          CFGB_GITHUB_AUTH: text("user"),
          CFGB_CLIENT_ID: text("Iv23client"),
          CFGB_CLIENT_SECRET: text("client-secret"),
          CFGB_SITE: text(JSON.stringify({
            schemaVersion: 1, cfgbVersion: "v0.0.0", baseUrl: "https://blog.example.invalid",
            contentRoot: "src/content", linkcardsDir: "src/data/linkcards", locales: { ja: { label: "日本語" } },
          })),
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: async (request) => {
            if (request.url === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
            if (request.url === "https://github.com/login/oauth/access_token") {
              exchanges.push(Object.fromEntries(new URLSearchParams(await request.text())));
              return Response.json({ access_token: "ghu_person", expires_in: 28800, refresh_token: "ghr_person", refresh_token_expires_in: 15897600 });
            }
            const body = request.method === "POST" ? await request.text() : "";
            return github(request, body ? JSON.parse(body) : undefined, calls, "ghu_person");
          },
        },
      },
    }],
  });
  t.after(() => mf.dispose());

  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "access" })
    .setIssuer(issuer).setAudience(audience).setSubject("writer")
    .setIssuedAt().setExpirationTime("5m")
    .sign(access.privateKey);
  const origin = "https://edit.example.invalid";
  const cookies = new Map();
  const send = async (pathname) => {
    const response = await mf.dispatchFetch(origin + pathname, {
      redirect: "manual",
      headers: { "Cf-Access-Jwt-Assertion": assertion, Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") },
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0].split("=");
      if (line.includes("Max-Age=0")) cookies.delete(name);
      else cookies.set(name, value);
    }
    return response;
  };

  const anonymous = await send("/api/session");
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).signIn, true);
  const start = await send("/api/auth/login?return=%2F");
  assert.equal(start.status, 302, await start.clone().text());
  const state = new URL(start.headers.get("Location")).searchParams.get("state");
  const back = await send("/api/auth/callback?" + new URLSearchParams({ code: "code-1", state }));
  assert.equal(back.status, 302, await back.clone().text());
  assert.equal(back.headers.get("Location"), "/");
  assert.equal(exchanges[0].code, "code-1");
  const session = await send("/api/session");
  assert.equal(session.status, 200, await session.clone().text());
  const body = await session.json();
  assert.equal(body.user, "octocat");
  assert.equal(body.head, head);
  assert.ok(!calls.includes("POST /app/installations/123/access_tokens"), calls.join("\n"));
});
