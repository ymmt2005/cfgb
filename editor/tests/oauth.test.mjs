import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GitHubError } from "../src/github.mjs";
import { editorWorker } from "../src/worker.mjs";
import { cookieJar } from "./cookies.mjs";

const origin = "https://editor.example.invalid";
const head = "a".repeat(40);
const article = "src/content/posts/2026/guide/ja.md";
const image = "src/content/posts/2026/guide/assets/a.png";
const site = { schemaVersion: 1, contentRoot: "src/content", locales: { ja: {} } };
const env = {
  CFGB_GITHUB_AUTH: "user", CFGB_CLIENT_ID: "Iv23client", CFGB_CLIENT_SECRET: "client-secret",
  CFGB_REPOSITORY: "example/blog", CFGB_SITE: JSON.stringify(site), ASSETS: { fetch: () => new Response("editor") },
};
const HOUR = 60 * 60;

// A Worker in user mode with a fake GitHub. Its token endpoint issues
// ghu_<n> and ghr_<n>, the first token with firstExpiresIn seconds and the
// others with GitHub's eight hours, or tokens that do not expire, and it
// accepts each refresh token once; answer, when given, replaces its reply to
// a refresh. The repository records the token of each request and fails
// with repoError.
function harness({ firstExpiresIn = 8 * HOUR, answer, repoError, expiring = true } = {}) {
  const exchanges = [];
  const used = [];
  const spent = new Set();
  let issued = 0;
  const tokens = () => {
    issued++;
    if (!expiring) return { access_token: `ghu_${issued}`, token_type: "bearer", scope: "" };
    return {
      access_token: `ghu_${issued}`, expires_in: issued === 1 ? firstExpiresIn : 8 * HOUR,
      refresh_token: `ghr_${issued}`, refresh_token_expires_in: 15897600,
    };
  };
  const worker = editorWorker({
    async verify(request) {
      const subject = request.headers.get("X-Test-Subject");
      if (!subject) throw new Error("denied");
      return subject;
    },
    async connect(_, { token }) {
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
        if (params.grant_type === "refresh_token") {
          if (answer) return answer(params);
          if (spent.has(params.refresh_token)) return Response.json({ error: "bad_refresh_token" });
          spent.add(params.refresh_token);
        }
        return Response.json(tokens());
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
    const cookies = cookieJar();
    const send = async (path, init = {}) => {
      const header = cookies.header();
      const response = await worker.fetch(new Request(origin + path, {
        ...init, headers: { "X-Test-Subject": subject, Origin: origin, ...(header ? { Cookie: header } : {}), ...init.headers },
      }), env);
      for (const line of cookies.keep(response)) {
        const attributes = line.split("; ");
        assert.ok(["Secure", "HttpOnly", "Path=/", "SameSite=Lax"].every((item) => attributes.includes(item)), line);
      }
      return response;
    };
    return { send, jar: cookies.jar, refresh: () => send("/api/auth/refresh", { method: "POST" }) };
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

const assetPath = "/api/asset?" + new URLSearchParams({ head, path: image });
const filePath = "/api/file?" + new URLSearchParams({ head, path: article });

test("installation mode has no GitHub sign-in", async () => {
  const { worker } = harness();
  const installation = { ...env, CFGB_GITHUB_AUTH: "installation" };
  for (const [path, method] of [["/api/auth/login", "GET"], ["/api/auth/refresh", "POST"]]) {
    const response = await worker.fetch(new Request(origin + path, { method, headers: { "X-Test-Subject": "writer", Origin: origin } }), installation);
    assert.equal(response.status, 404);
  }
});

test("GitHub sign-in sends the browser to GitHub with state and PKCE, and returns signed in", async () => {
  const { browser, exchanges, used } = harness();
  const b = browser();
  // Without a session, the editor asks the person to sign in.
  const anonymous = await b.send("/api/session");
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: "Sign in to GitHub to continue.", signIn: true });
  assert.equal((await b.refresh()).status, 401);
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

  // The session uses the person's token, names their account and says how
  // long the token lasts.
  const session = await b.send("/api/session");
  assert.equal(session.status, 200);
  const body = await session.json();
  assert.equal(body.user, "octocat");
  assert.ok(body.expiresIn > 8 * HOUR - 5 && body.expiresIn <= 8 * HOUR, body.expiresIn);
  assert.deepEqual(used, ["ghu_1"]);
  // A used sign-in cannot be finished again.
  assert.equal((await b.send("/api/auth/callback?code=code-1&state=" + target.searchParams.get("state"))).status, 400);
});

test("GitHub sign-in returns only to the editor's own pages", async () => {
  const { browser, signIn } = harness();
  for (const back of ["https://elsewhere.invalid/", "//elsewhere.invalid/x", "relative",
    "/.//elsewhere.invalid/x", "/..//elsewhere.invalid/x", "/%2e//elsewhere.invalid/x", "/./\\elsewhere.invalid/x"])
    assert.equal((await signIn(browser(), back)).headers.get("Location"), "/", back);
  assert.equal((await signIn(browser(), "/a/../?draft=x")).headers.get("Location"), "/?draft=x");
});

test("a session belongs to the Access identity that signed in", async () => {
  const { browser, signIn, used } = harness();
  const writer = browser("writer");
  await signIn(writer);
  const other = browser("other");
  for (const [name, value] of writer.jar) other.jar.set(name, value);
  assert.equal((await other.send("/api/session")).status, 401);
  assert.equal((await other.refresh()).status, 401);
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

test("requests never refresh the token, so requests in flight together all use it", async () => {
  const { browser, signIn, exchanges, used } = harness({ firstExpiresIn: HOUR / 2 });
  const b = browser();
  await signIn(b);
  const replies = await Promise.all([filePath, filePath, filePath, assetPath].map((path) => b.send(path)));
  assert.deepEqual(replies.map(({ status }) => status), [200, 200, 200, 200]);
  assert.deepEqual(used, ["ghu_1", "ghu_1", "ghu_1", "ghu_1"]);
  assert.equal(exchanges.length, 1);
});

test("the editor's refresh renews a token within the hour, and keeps a longer one", async () => {
  const later = harness({ firstExpiresIn: 2 * HOUR });
  const b = later.browser();
  await later.signIn(b);
  const early = await b.refresh();
  assert.equal(early.status, 200);
  assert.ok((await early.json()).expiresIn > HOUR);
  assert.equal(early.headers.get("Set-Cookie"), null);
  assert.equal(later.exchanges.length, 1);

  const soon = harness({ firstExpiresIn: HOUR / 2 });
  const c = soon.browser();
  await soon.signIn(c);
  const refreshed = await c.refresh();
  assert.equal(refreshed.status, 200);
  assert.ok((await refreshed.json()).expiresIn > 7 * HOUR);
  assert.deepEqual(soon.exchanges[1], { client_id: "Iv23client", client_secret: "client-secret", grant_type: "refresh_token", refresh_token: "ghr_1" });
  assert.equal((await c.send("/api/session")).status, 200);
  assert.deepEqual(soon.used, ["ghu_2"]);
  // Another tab that asks next finds the new token and leaves it.
  assert.equal((await c.refresh()).status, 200);
  assert.equal(soon.exchanges.length, 2);
});

test("an expired token needs a refresh, which renews it", async () => {
  const { browser, signIn, used } = harness({ firstExpiresIn: 0 });
  const b = browser();
  await signIn(b);
  assert.equal((await b.send(assetPath)).status, 401);
  assert.equal((await b.send("/api/session")).status, 401);
  assert.equal((await b.refresh()).status, 200);
  assert.equal((await b.send("/api/session")).status, 200);
  assert.deepEqual(used, ["ghu_2"]);
});

test("a refresh token that GitHub refuses asks to sign in", async () => {
  const { browser, signIn } = harness({ firstExpiresIn: HOUR / 2, answer: () => Response.json({ error: "bad_refresh_token" }) });
  const b = browser();
  await signIn(b);
  const refused = await b.refresh();
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).signIn, true);
});

test("a refresh that fails keeps a token that still works, and fails for one that does not", async () => {
  for (const answer of [() => new Response("unavailable", { status: 503 }), () => Response.json({ error: "unsupported_grant_type" })]) {
    const working = harness({ firstExpiresIn: HOUR / 2, answer });
    const b = working.browser();
    await working.signIn(b);
    const kept = await b.refresh();
    assert.equal(kept.status, 200);
    assert.ok((await kept.json()).expiresIn <= HOUR / 2);
    assert.equal(kept.headers.get("Set-Cookie"), null);
    assert.equal((await b.send("/api/session")).status, 200);
    assert.deepEqual(working.used, ["ghu_1"]);

    const expired = harness({ firstExpiresIn: 0, answer });
    const c = expired.browser();
    await expired.signIn(c);
    assert.equal((await c.refresh()).status, 502);
  }
});

test("a token that does not expire is used without refreshing", async () => {
  const { browser, signIn, exchanges, used } = harness({ expiring: false });
  const b = browser();
  await signIn(b);
  const session = await b.send("/api/session");
  assert.equal(session.status, 200);
  assert.equal((await session.json()).expiresIn, null);
  const refreshed = await b.refresh();
  assert.deepEqual(await refreshed.json(), { expiresIn: null });
  assert.deepEqual(used, ["ghu_1"]);
  assert.equal(exchanges.length, 1);
});

test("a token that GitHub refuses asks to sign in, and the refresh needs this editor's origin", async () => {
  const { browser, signIn } = harness({ repoError: new GitHubError(401, "GET") });
  const b = browser();
  await signIn(b);
  const refused = await b.send("/api/session");
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).signIn, true);
  assert.equal((await b.send("/api/auth/refresh", { method: "POST", headers: { Origin: "https://elsewhere.invalid" } })).status, 403);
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
