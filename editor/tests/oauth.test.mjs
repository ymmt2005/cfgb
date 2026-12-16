import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GitHubError } from "../src/github.mjs";
import { editorWorker } from "../src/worker.mjs";

const origin = "https://editor.example.invalid";
const head = "a".repeat(40);
const article = "src/content/posts/2026/guide/ja.md";
const image = "src/content/posts/2026/guide/assets/a.png";
const site = { schemaVersion: 1, contentRoot: "src/content", locales: { ja: {} } };
const env = {
  CFGB_GITHUB_AUTH: "user", CFGB_CLIENT_ID: "Iv23client", CFGB_CLIENT_SECRET: "client-secret",
  CFGB_REPOSITORY: "example/blog", CFGB_SITE: JSON.stringify(site), ASSETS: { fetch: () => new Response("editor") },
};

// A Worker in user mode whose GitHub is github: the token endpoint answers
// with tokens(params), and the repository records the token of each request.
function harness({ tokens, repoError } = {}) {
  const exchanges = [];
  const used = [];
  let issued = 0;
  const reply = tokens ?? (() => {
    issued++;
    return { access_token: `ghu_${issued}`, expires_in: 28800, refresh_token: `ghr_${issued}`, refresh_token_expires_in: 15897600 };
  });
  const worker = editorWorker({
    async verify(request) {
      const subject = request.headers.get("X-Test-Subject");
      if (!subject) throw new Error("denied");
      return subject;
    },
    async connect(_, token) {
      used.push(token);
      return {
        async head() {
          if (repoError) throw repoError;
          return head;
        },
        async tree() {
          return new Map([
            [article, { path: article, type: "blob", mode: "100644", sha: "article" }],
            [image, { path: image, type: "blob", mode: "100644", sha: "image" }],
          ]);
        },
        async texts(shas) { return shas.map(() => "---\nslug: guide\n---\n"); },
        async branches() { return []; },
        async blob() { return { content: "AA==" }; },
      };
    },
    async send(url, init) {
      if (url === "https://github.com/login/oauth/access_token") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Accept, "application/json");
        const params = Object.fromEntries(init.body);
        exchanges.push(params);
        return Response.json(reply(params));
      }
      if (url === "https://api.github.com/user") {
        assert.match(init.headers.Authorization, /^Bearer ghu_\d+$/);
        return Response.json({ login: "octocat" });
      }
      throw new Error(`unexpected request ${url}`);
    },
  });
  // A browser of the Access identity subject, keeping the cookies the
  // Worker sets.
  function browser(subject = "writer") {
    const jar = new Map();
    const send = async (path, init = {}) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const response = await worker.fetch(new Request(origin + path, {
        ...init, headers: { "X-Test-Subject": subject, Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...init.headers },
      }), env);
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split("; ");
        const [name, value] = pair.split("=");
        assert.ok(attributes.includes("Secure") && attributes.includes("HttpOnly") && attributes.includes("Path=/") &&
          attributes.includes("SameSite=Lax"), line);
        if (attributes.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, value);
      }
      return response;
    };
    return { send, jar };
  }
  // Sign in through GitHub as browser b, returning the callback's response.
  async function signIn(b, back = "/") {
    const start = await b.send("/api/auth/login?" + new URLSearchParams({ return: back }));
    assert.equal(start.status, 302);
    const target = new URL(start.headers.get("Location"));
    return b.send("/api/auth/callback?" + new URLSearchParams({ code: "code-1", state: target.searchParams.get("state") }));
  }
  return { worker, browser, signIn, exchanges, used };
}

test("installation mode has no GitHub sign-in", async () => {
  const { worker } = harness();
  const installation = { ...env, CFGB_GITHUB_AUTH: "installation" };
  const response = await worker.fetch(new Request(origin + "/api/auth/login", { headers: { "X-Test-Subject": "writer" } }), installation);
  assert.equal(response.status, 404);
});

test("GitHub sign-in sends the browser to GitHub with state and PKCE, and returns signed in", async () => {
  const { browser, exchanges, used } = harness();
  const b = browser();
  // Without a session, the editor asks the person to sign in.
  const anonymous = await b.send("/api/session");
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: "Sign in to GitHub to continue.", signIn: true });
  assert.deepEqual(used, []);

  const start = await b.send("/api/auth/login?" + new URLSearchParams({ return: "/?draft=edit/20260101-000000-guide" }));
  assert.equal(start.status, 302);
  const target = new URL(start.headers.get("Location"));
  assert.equal(target.origin + target.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(target.searchParams.get("client_id"), "Iv23client");
  assert.equal(target.searchParams.get("redirect_uri"), origin + "/api/auth/callback");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  assert.ok(b.jar.has("__Host-cfgb-sign-in"));

  // A callback that another sign-in started, or none, is refused.
  const forged = await b.send("/api/auth/callback?code=code-1&state=forged");
  assert.equal(forged.status, 400);
  assert.match(await forged.text(), /did not start here/);
  assert.deepEqual(exchanges, []);

  const done = await b.send("/api/auth/callback?" + new URLSearchParams({ code: "code-1", state: target.searchParams.get("state") }));
  assert.equal(done.status, 302);
  assert.equal(done.headers.get("Location"), "/?draft=edit/20260101-000000-guide");
  assert.equal(exchanges.length, 1);
  const { code, client_id: client, client_secret: secret, redirect_uri: redirect, code_verifier: verifier } = exchanges[0];
  assert.deepEqual([code, client, secret, redirect], ["code-1", "Iv23client", "client-secret", origin + "/api/auth/callback"]);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), target.searchParams.get("code_challenge"));
  assert.ok(!b.jar.has("__Host-cfgb-sign-in"));
  assert.ok(b.jar.has("__Host-cfgb-github"));

  // The session uses the person's token and names their account.
  const session = await b.send("/api/session");
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user, "octocat");
  assert.deepEqual(used, ["ghu_1"]);
  // A used sign-in cannot be finished again.
  assert.equal((await b.send("/api/auth/callback?code=code-1&state=" + target.searchParams.get("state"))).status, 400);
});

test("GitHub sign-in returns only to the editor's own pages", async () => {
  const { browser, signIn } = harness();
  for (const back of ["https://elsewhere.invalid/", "//elsewhere.invalid/x", "relative"])
    assert.equal((await signIn(browser(), back)).headers.get("Location"), "/");
});

test("a session belongs to the Access identity that signed in", async () => {
  const { browser, signIn, used } = harness();
  const writer = browser("writer");
  await signIn(writer);
  const other = browser("other");
  for (const [name, value] of writer.jar) other.jar.set(name, value);
  assert.equal((await other.send("/api/session")).status, 401);
  // An altered cookie is no session either.
  const value = writer.jar.get("__Host-cfgb-github");
  writer.jar.set("__Host-cfgb-github", value.slice(0, -2) + (value.endsWith("AA") ? "BB" : "AA"));
  assert.equal((await writer.send("/api/session")).status, 401);
  assert.deepEqual(used, []);
});

test("a sign-in started by one Access identity cannot be finished by another", async () => {
  const { browser, exchanges } = harness();
  const writer = browser("writer");
  const start = await writer.send("/api/auth/login");
  const other = browser("other");
  for (const [name, value] of writer.jar) other.jar.set(name, value);
  const state = new URL(start.headers.get("Location")).searchParams.get("state");
  assert.equal((await other.send("/api/auth/callback?code=code-1&state=" + state)).status, 400);
  assert.deepEqual(exchanges, []);
});

test("requests sent one at a time refresh a token early; image loads use it as it is", async () => {
  let issued = 0;
  const { browser, signIn, exchanges, used } = harness({
    tokens() {
      issued++;
      // The first token expires within the hour that requests refresh early.
      return { access_token: `ghu_${issued}`, expires_in: issued === 1 ? 1800 : 28800, refresh_token: `ghr_${issued}`, refresh_token_expires_in: 15897600 };
    },
  });
  const b = browser();
  await signIn(b);
  const asset = await b.send("/api/asset?" + new URLSearchParams({ head, path: image }));
  assert.equal(asset.status, 200);
  assert.deepEqual(used, ["ghu_1"]);
  assert.equal(exchanges.length, 1);

  const session = await b.send("/api/session");
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user, "octocat");
  assert.deepEqual(used, ["ghu_1", "ghu_2"]);
  assert.deepEqual(exchanges[1], { client_id: "Iv23client", client_secret: "client-secret", grant_type: "refresh_token", refresh_token: "ghr_1" });
  // The refreshed token stays in the cookie.
  await b.send("/api/session");
  assert.deepEqual(used, ["ghu_1", "ghu_2", "ghu_2"]);
  assert.equal(exchanges.length, 2);
});

test("an expired token needs a sign-in for image loads and a refresh for other requests", async () => {
  let issued = 0;
  const { browser, signIn, used } = harness({
    tokens() {
      issued++;
      return issued === 1
        ? { access_token: "ghu_1", expires_in: 0, refresh_token: "ghr_1", refresh_token_expires_in: 15897600 }
        : { error: "bad_refresh_token" };
    },
  });
  const b = browser();
  await signIn(b);
  assert.equal((await b.send("/api/asset?" + new URLSearchParams({ head, path: image }))).status, 401);
  const session = await b.send("/api/session");
  assert.equal(session.status, 401);
  assert.equal((await session.json()).signIn, true);
  assert.deepEqual(used, []);
});

test("a token that does not expire is used without refreshing", async () => {
  const { browser, signIn, exchanges, used } = harness({ tokens: () => ({ access_token: "ghu_1", token_type: "bearer", scope: "" }) });
  const b = browser();
  await signIn(b);
  assert.equal((await b.send("/api/session")).status, 200);
  assert.deepEqual(used, ["ghu_1"]);
  assert.equal(exchanges.length, 1);
});

test("a refreshed token's cookie comes with an error reply, and a refused token asks to sign in", async () => {
  let issued = 0;
  const tokens = () => {
    issued++;
    return { access_token: `ghu_${issued}`, expires_in: issued === 1 ? 1800 : 28800, refresh_token: `ghr_${issued}`, refresh_token_expires_in: 15897600 };
  };
  const failing = harness({ tokens, repoError: new GitHubError(503, "GET") });
  const b = failing.browser();
  await failing.signIn(b);
  const before = b.jar.get("__Host-cfgb-github");
  const response = await b.send("/api/session");
  assert.equal(response.status, 502);
  assert.notEqual(b.jar.get("__Host-cfgb-github"), before);

  issued = 0;
  const revoked = harness({ tokens, repoError: new GitHubError(401, "GET") });
  const c = revoked.browser();
  await revoked.signIn(c);
  const refused = await c.send("/api/session");
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).signIn, true);
});

test("a cancelled sign-in says so, and the page after a sign-in in another tab names the account", async () => {
  const { browser, signIn } = harness();
  const b = browser();
  await b.send("/api/auth/login");
  const cancelled = await b.send("/api/auth/callback?error=access_denied");
  assert.equal(cancelled.status, 403);
  assert.match(cancelled.headers.get("Content-Security-Policy"), /default-src 'none'/);
  assert.match(await cancelled.text(), /cancelled.*href="\/api\/auth\/login\?return=%2F"/s);

  const fresh = browser();
  assert.equal((await fresh.send("/api/auth/done")).status, 401);
  const back = await signIn(fresh, "/api/auth/done");
  assert.equal(back.headers.get("Location"), "/api/auth/done");
  const done = await fresh.send("/api/auth/done");
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Signed in to GitHub as @octocat/);
});

test("without the client secret, sign-in fails rather than sealing cookies with no key", async () => {
  const { worker } = harness();
  const { CFGB_CLIENT_SECRET: _, ...unset } = env;
  const response = await worker.fetch(new Request(origin + "/api/auth/login", { headers: { "X-Test-Subject": "writer" } }), unset);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("Set-Cookie"), null);
});
