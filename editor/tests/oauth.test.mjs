import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { GitHubError } from "../src/github.mjs";
import { GitHubSession } from "../src/oauth.mjs";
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
const MINUTE = 60;
const HOUR = 60 * MINUTE;

// The synchronous key-value storage of a Durable Object, in memory. Values
// are copied, as the storage keeps them serialized.
function storage() {
  const values = new Map();
  return {
    values,
    get: (key) => values.has(key) ? structuredClone(values.get(key)) : undefined,
    put: (key, value) => { values.set(key, structuredClone(value)); },
    delete: (key) => values.delete(key),
  };
}

// A Worker in user mode with a fake GitHub and a GitHubSession for each
// Access identity. GitHub's token endpoint issues ghu_<n> and ghr_<n>, the
// first token with firstExpiresIn seconds and the others with GitHub's eight
// hours, or tokens that do not expire, and it accepts each refresh token
// once; answer, when given, replaces its reply to a refresh. The repository
// records the token of each request; refuse lists the tokens it answers with
// 401, and repoError fails every request.
function harness({ firstExpiresIn = 8 * HOUR, answer, repoError, refuse = [], expiring = true } = {}) {
  const exchanges = [];
  const used = [];
  const spent = new Set();
  const stores = new Map();
  let issued = 0;
  const tokens = () => {
    issued++;
    if (!expiring) return { access_token: `ghu_${issued}`, token_type: "bearer", scope: "" };
    return {
      access_token: `ghu_${issued}`, expires_in: issued === 1 ? firstExpiresIn : 8 * HOUR,
      refresh_token: `ghr_${issued}`, refresh_token_expires_in: 15897600,
    };
  };
  async function send(url, init) {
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
      // Let other requests run while GitHub answers.
      await new Promise((resolve) => setImmediate(resolve));
      return Response.json(tokens());
    }
    if (url === "https://api.github.com/user") {
      assert.match(init.headers.Authorization, /^Bearer ghu_\d+$/);
      return Response.json({ login: "octocat" });
    }
    throw new Error(`unexpected request ${url}`);
  }
  const sessions = new Map();
  const worker = editorWorker({
    async verify(request) {
      const subject = request.headers.get("X-Test-Subject");
      if (!subject) throw new Error("denied");
      return subject;
    },
    async connect(_, { token }) {
      const check = async () => {
        used.push(token);
        if (repoError) throw repoError;
        if (refuse.includes(token)) throw new GitHubError(401, "GET");
      };
      return {
        async head() {
          await check();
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
        async blob() {
          await check();
          return { content: "AA==" };
        },
      };
    },
    sessions(workerEnv, _, subject) {
      if (!sessions.has(subject)) {
        stores.set(subject, storage());
        sessions.set(subject, new GitHubSession(stores.get(subject), workerEnv, send));
      }
      return sessions.get(subject);
    },
  });
  // Requests of the Access identity subject.
  const browser = (subject = "writer", workerEnv = env) => (path, init = {}) => worker.fetch(new Request(origin + path, {
    ...init, headers: { "X-Test-Subject": subject, Origin: origin, ...init.headers },
  }), workerEnv, {});
  // Sign in through GitHub with send, returning the callback's response.
  async function signIn(send, back = "/") {
    const start = await send("/api/auth/login?" + new URLSearchParams({ return: back }));
    assert.equal(start.status, 302);
    const target = new URL(start.headers.get("Location"));
    return send("/api/auth/callback?" + new URLSearchParams({ code: "code-1", state: target.searchParams.get("state") }));
  }
  // Move the stored token's expiry to seconds from now.
  function expireIn(subject, seconds) {
    const values = stores.get(subject).values;
    values.get("session").expires = Date.now() + seconds * 1000;
  }
  return { browser, signIn, exchanges, used, expireIn, stores };
}

const assetPath = "/api/asset?" + new URLSearchParams({ head, path: image });

test("installation mode has no GitHub sign-in", async () => {
  const { browser } = harness();
  const send = browser("writer", { ...env, CFGB_GITHUB_AUTH: "installation" });
  assert.equal((await send("/api/auth/login")).status, 404);
});

test("GitHub sign-in sends the browser to GitHub with state and PKCE, and returns signed in", async () => {
  const { browser, exchanges, used } = harness();
  const send = browser();
  // Without a session, the editor asks the person to sign in.
  const anonymous = await send("/api/session");
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: "Sign in to GitHub to continue.", signIn: true });
  assert.deepEqual(used, []);

  const start = await send("/api/auth/login?" + new URLSearchParams({ return: "/?draft=edit/20260101-000000-guide" }));
  assert.equal(start.status, 302);
  assert.equal(start.headers.get("Set-Cookie"), null);
  const target = new URL(start.headers.get("Location"));
  assert.equal(target.origin + target.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(target.searchParams.get("client_id"), "Iv23client");
  assert.equal(target.searchParams.get("redirect_uri"), origin + "/api/auth/callback");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");

  // A callback that this person did not start is refused.
  const forged = await send("/api/auth/callback?code=code-1&state=forged");
  assert.equal(forged.status, 400);
  assert.match(await forged.text(), /did not start here/);
  assert.deepEqual(exchanges, []);

  const done = await send("/api/auth/callback?" + new URLSearchParams({ code: "code-1", state: target.searchParams.get("state") }));
  assert.equal(done.status, 302);
  assert.equal(done.headers.get("Location"), "/?draft=edit/20260101-000000-guide");
  assert.equal(exchanges.length, 1);
  const { code, client_id: client, client_secret: secret, redirect_uri: redirect, code_verifier: verifier } = exchanges[0];
  assert.deepEqual([code, client, secret, redirect], ["code-1", "Iv23client", "client-secret", origin + "/api/auth/callback"]);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), target.searchParams.get("code_challenge"));

  // Replies use the person's token and name their account.
  const session = await send("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.headers.get("CFGB-GitHub-User"), "octocat");
  assert.deepEqual(used, ["ghu_1"]);
  // A used sign-in cannot be finished again.
  assert.equal((await send("/api/auth/callback?code=code-1&state=" + target.searchParams.get("state"))).status, 400);
});

test("GitHub sign-in returns only to the editor's own pages", async () => {
  const { browser, signIn } = harness();
  for (const back of ["https://elsewhere.invalid/", "//elsewhere.invalid/x", "relative",
    "/.//elsewhere.invalid/x", "/..//elsewhere.invalid/x", "/%2e//elsewhere.invalid/x", "/./\\elsewhere.invalid/x"])
    assert.equal((await signIn(browser(), back)).headers.get("Location"), "/", back);
  assert.equal((await signIn(browser(), "/a/../?draft=x")).headers.get("Location"), "/?draft=x");
});

test("a session belongs to the Access identity that signed in, in every browser of theirs", async () => {
  const { browser, signIn, used } = harness();
  await signIn(browser("writer"));
  assert.equal((await browser("other")("/api/session")).status, 401);
  assert.equal((await browser("writer")("/api/session")).status, 200);
  assert.deepEqual(used, ["ghu_1"]);
});

test("a sign-in started by one Access identity cannot be finished by another", async () => {
  const { browser, exchanges } = harness();
  const start = await browser("writer")("/api/auth/login");
  const state = new URL(start.headers.get("Location")).searchParams.get("state");
  assert.equal((await browser("other")("/api/auth/callback?code=code-1&state=" + state)).status, 400);
  assert.deepEqual(exchanges, []);
});

test("a token about to expire is refreshed once for requests that come together, image loads included", async () => {
  const { browser, signIn, exchanges, used, expireIn } = harness();
  const send = browser();
  await signIn(send);
  expireIn("writer", 4 * MINUTE);
  const paths = ["/api/session", assetPath, assetPath, "/api/session"];
  const replies = await Promise.all(paths.map((path) => send(path)));
  assert.deepEqual(replies.map(({ status }) => status), [200, 200, 200, 200]);
  assert.deepEqual(used, ["ghu_2", "ghu_2", "ghu_2", "ghu_2"]);
  assert.equal(exchanges.length, 2);
  assert.deepEqual(exchanges[1], { client_id: "Iv23client", client_secret: "client-secret", grant_type: "refresh_token", refresh_token: "ghr_1" });
  // A token with more time left is kept.
  assert.equal((await send(assetPath)).status, 200);
  assert.equal(exchanges.length, 2);
});

test("an expired token is refreshed", async () => {
  const { browser, signIn, used } = harness({ firstExpiresIn: 0 });
  const send = browser();
  await signIn(send);
  assert.equal((await send(assetPath)).status, 200);
  assert.deepEqual(used, ["ghu_2"]);
});

test("a token that GitHub refuses is refreshed, and the request tried again once", async () => {
  const { browser, signIn, used, exchanges } = harness({ refuse: ["ghu_1"] });
  const send = browser();
  await signIn(send);
  const response = await send("/api/session");
  assert.equal(response.status, 200);
  assert.deepEqual(used, ["ghu_1", "ghu_2"]);
  assert.equal(exchanges.length, 2);
});

test("a token that GitHub refuses after a refresh asks to sign in", async () => {
  const { browser, signIn, used } = harness({ repoError: new GitHubError(401, "GET") });
  const send = browser();
  await signIn(send);
  const refused = await send("/api/session");
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).signIn, true);
  assert.deepEqual(used, ["ghu_1", "ghu_2"]);
});

test("a refresh token that GitHub refuses asks to sign in, and forgets the session", async () => {
  const { browser, signIn, stores } = harness({ firstExpiresIn: 0, answer: () => Response.json({ error: "bad_refresh_token" }) });
  const send = browser();
  await signIn(send);
  const refused = await send("/api/session");
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).signIn, true);
  assert.ok(!stores.get("writer").values.has("session"));
});

test("a refresh that fails keeps a token that still works, and fails for one that does not", async () => {
  for (const answer of [() => new Response("unavailable", { status: 503 }), () => Response.json({ error: "unsupported_grant_type" })]) {
    const working = harness({ answer });
    const send = working.browser();
    await working.signIn(send);
    working.expireIn("writer", 4 * MINUTE);
    assert.equal((await send("/api/session")).status, 200);
    assert.deepEqual(working.used, ["ghu_1"]);

    const expired = harness({ firstExpiresIn: 0, answer });
    const other = expired.browser();
    await expired.signIn(other);
    assert.equal((await other("/api/session")).status, 502);
  }
});

test("a token that does not expire is used without refreshing", async () => {
  const { browser, signIn, exchanges, used } = harness({ expiring: false });
  const send = browser();
  await signIn(send);
  assert.equal((await send("/api/session")).status, 200);
  assert.deepEqual(used, ["ghu_1"]);
  assert.equal(exchanges.length, 1);
});

test("signing in again replaces the session", async () => {
  const { browser, signIn, used } = harness();
  const send = browser();
  await signIn(send);
  await signIn(send);
  assert.equal((await send("/api/session")).status, 200);
  assert.deepEqual(used, ["ghu_2"]);
});

test("a cancelled sign-in says so, and the page after a sign-in in another tab names the account", async () => {
  const { browser, signIn } = harness();
  const send = browser();
  const start = await send("/api/auth/login?return=%2F%3Fdraft%3Dx");
  const state = new URL(start.headers.get("Location")).searchParams.get("state");
  const cancelled = await send("/api/auth/callback?error=access_denied&state=" + state);
  assert.equal(cancelled.status, 403);
  assert.match(cancelled.headers.get("Content-Security-Policy"), /default-src 'none'/);
  assert.match(await cancelled.text(), /cancelled.*href="\/api\/auth\/login\?return=%2F%3Fdraft%3Dx"/s);

  const fresh = browser("fresh");
  assert.equal((await fresh("/api/auth/done")).status, 401);
  const back = await signIn(fresh, "/api/auth/done");
  assert.equal(back.headers.get("Location"), "/api/auth/done");
  const done = await fresh("/api/auth/done");
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Signed in to GitHub as @octocat/);
});

test("without the client secret, sign-in fails", async () => {
  const { browser, signIn } = harness();
  const { CFGB_CLIENT_SECRET: _, ...unset } = env;
  const send = browser("writer", unset);
  const start = await send("/api/auth/login");
  const state = new URL(start.headers.get("Location")).searchParams.get("state");
  assert.equal((await send("/api/auth/callback?code=code-1&state=" + state)).status, 502);
  assert.ok(signIn);
});

test("a refused token is refreshed once, even while another request reads the token", async () => {
  const store = storage();
  store.put("session", { login: "octocat", token: "ghu_1", expires: Date.now() + HOUR * 1000, refresh: "ghr_1", refreshExpires: null });
  let refreshes = 0;
  const session = new GitHubSession(store, env, async () => {
    refreshes++;
    await new Promise((resolve) => setImmediate(resolve));
    return Response.json({ access_token: `ghu_${refreshes + 1}`, expires_in: 8 * HOUR, refresh_token: `ghr_${refreshes + 1}` });
  });
  // The last request joins the read before the refresh, and its request
  // is tried again if GitHub then refuses the token.
  const results = await Promise.all([session.token(), session.token("ghu_1"), session.token("ghu_1"), session.token()]);
  assert.deepEqual(results.map(({ token }) => token), ["ghu_1", "ghu_2", "ghu_2", "ghu_1"]);
  assert.equal((await session.token("ghu_1")).token, "ghu_2");
  assert.equal(refreshes, 1);
});
