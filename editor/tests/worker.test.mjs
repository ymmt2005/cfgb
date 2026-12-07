import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubError } from "../src/github.mjs";
import { editorWorker } from "../src/worker.mjs";
import { joinArticle, splitArticle } from "../src/source.mjs";
import { readText } from "../src/content.mjs";

test("article envelopes preserve CRLF and whole-line delimiters", () => {
  const text = "---\r\nsummary: |\r\n  ---\r\n---\r\n\r\nbody\r\n";
  const parts = splitArticle(readText(Buffer.from("\uFEFF" + text)), true);
  assert.equal(parts.yaml, "summary: |\r\n  ---\r\n");
  assert.equal(joinArticle(parts), text);
  assert.equal(splitArticle(text, false).body, text);
  assert.equal(splitArticle("---\ntext", true).incomplete, true);
  assert.equal(splitArticle("---\r\nx\r---\r\ny", true).incomplete, true);
});

test("splitting decoded prose preserves an authored U+FEFF after the BOM", () => {
  const text = readText(Buffer.from("\uFEFF\uFEFFWelcome"));
  assert.equal(splitArticle(text, false).body, "\uFEFFWelcome");
});

test("article edits keep both frontmatter delimiters on their own lines", () => {
  for (const eol of ["\n", "\r\n"]) {
    const source = `---${eol}title: Old${eol}---`;
    const parts = splitArticle(source, true);
    assert.equal(joinArticle(parts), source);
    assert.equal(joinArticle({ ...parts, yaml: "title: New" }), `---${eol}title: New${eol}---`);
    assert.equal(joinArticle({ ...parts, body: "Body" }), source + eol + "Body");
  }
  const source = "---\r\ntitle: Old\r\n---\r";
  assert.equal(joinArticle({ ...splitArticle(source, true), body: "Body" }), source + "\nBody");
});

test("Worker authenticates UI and API, gates changes and batches a save", async () => {
  const head = "a".repeat(40);
  const draft = "b".repeat(40);
  const ja = "src/content/posts/2026/Guide/ja.md";
  const en = "src/content/posts/2026/Guide/en.md";
  const image = "src/content/posts/2026/Guide/assets/a.png";
  const index = {
    schemaVersion: 1, contentRoot: "src/content", locales: { ja: {}, en: {} },
    entries: { [ja]: { url: "/ja/posts/guide/" } },
  };
  const env = {
    CFGB_DRAFT_BRANCH: "draft", CFGB_BASE_BRANCH: "release",
    ASSETS: { fetch: (url) => String(url).endsWith("/markdown-index.json") ? Response.json(index) : new Response("editor") },
  };
  let current = head;
  const saves = [];
  const worker = editorWorker({
    async verify(request) {
      if (request.headers.get("Cf-Access-Jwt-Assertion") !== "test-signed-identity") throw new Error("denied");
    },
    async connect() {
      return {
        async head(branch) {
          if (branch === "draft" && current === head) throw new GitHubError(404, "missing draft");
          return current;
        },
        async tree() { return new Map([[ja, { path: ja, type: "blob", mode: "100755", sha: "article-sha" }]]); },
        async blob() { return { content: Buffer.from("こんにちは").toString("base64") }; },
        async save(branch, base, expected, changes, message) {
          if (expected !== current) throw new GitHubError(409, "moved");
          saves.push({ branch, base, changes, message });
          current = draft;
          return current;
        },
      };
    },
  });
  const origin = "https://editor.example.invalid";
  const request = (path, { auth = true, source = origin, body } = {}) => worker.fetch(new Request(origin + path, {
    method: body ? "POST" : "GET",
    headers: { ...(auth ? { "Cf-Access-Jwt-Assertion": "test-signed-identity" } : {}), Origin: source },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  assert.equal((await request("/", { auth: false })).status, 401);
  assert.equal((await request("/api/session", { auth: false })).status, 401);
  assert.equal(await (await request("/")).text(), "editor");
  const session = await (await request("/api/session")).json();
  assert.equal(session.head, head);
  assert.equal(session.hasDraft, false);
  assert.deepEqual(session.files, [{ path: ja, kind: "article" }]);
  assert.equal((await (await request("/api/file?" + new URLSearchParams({ head, path: ja }))).json()).text, "こんにちは");
  const body = { head, changes: [
    { path: ja, content: "記事", encoding: "utf-8" },
    { path: en, content: "Article", encoding: "utf-8" },
    { path: image, content: "AA==", encoding: "base64" },
  ], message: "Edit page" };
  assert.equal((await request("/api/save", { source: "https://elsewhere.invalid", body })).status, 403);
  for (const path of ["cfgb.yaml", "../outside.md", "src/content/posts/2026/Guide/fr.md"]) {
    const invalid = { ...body, changes: [{ path, content: "text", encoding: "utf-8" }] };
    assert.equal((await request("/api/save", { body: invalid })).status, 400);
  }
  assert.deepEqual(saves, []);
  assert.deepEqual(await (await request("/api/save", { body })).json(), { head: draft });
  assert.deepEqual(saves, [{ branch: "draft", base: "release", changes: body.changes, message: body.message }]);
  assert.equal((await request("/api/save", { body })).status, 409);
});

test("Git Data writes one child commit and never forces a branch update", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const env = {
    CFGB_APP_BROKER_URL: "https://broker.invalid/token",
    CFGB_APP_BROKER_SECRET: "deployment-secret",
    CFGB_REPOSITORY: "example/blog",
    CFGB_INSTALLATION_ID: "123",
  };
  const parent = "a".repeat(40);
  const executable = "src/content/posts/2026/guide/ja.md";
  const requests = [];
  const adapter = async (url, options) => {
    const path = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    requests.push({ path, method: options.method, body });
    if (path === "/token") {
      assert.equal(body.repository, "example/blog");
      assert.equal(body.accessAssertion, "verified-assertion");
      return Response.json({ token: "scoped-installation-token" });
    }
    assert.equal(options.headers.Authorization, "Bearer scoped-installation-token");
    if (path.endsWith("/git/ref/heads/draft")) return Response.json({ object: { sha: parent } });
    if (path.endsWith("/git/commits/" + parent)) return Response.json({ tree: { sha: "parent-tree" } });
    if (path.endsWith("/git/trees/parent-tree")) return Response.json({
      tree: [{ path: executable, type: "blob", mode: "100755", sha: "old-blob" }],
    });
    if (path.endsWith("/git/blobs")) return Response.json({ sha: "blob-sha" });
    if (path.endsWith("/git/trees")) return Response.json({ sha: "tree-sha" });
    if (path.endsWith("/git/commits")) return Response.json({ sha: "new-commit" });
    if (path.endsWith("/git/refs/heads/draft")) return Response.json({}, { status: 422 });
    throw new Error(`Unexpected GitHub API request ${path}`);
  };
  const repo = await connectRepository(env, "verified-assertion", adapter);
  const changes = ["en", "ja"].map((locale) => ({
    path: `src/content/posts/2026/guide/${locale}.md`, encoding: "utf-8", content: locale === "en" ? "\uFEFFen" : locale,
  }));
  await assert.rejects(repo.save("draft", "main", parent, changes, "Edit page"),
    (error) => error instanceof GitHubError && error.status === 409);
  assert.deepEqual(requests.filter(({ path }) => path.endsWith("/git/blobs")).map(({ body }) => body.content),
    ["\uFEFF\uFEFFen", "ja"]);
  assert.deepEqual(requests.find(({ path }) => path.endsWith("/git/trees")).body, {
    base_tree: "parent-tree",
    tree: changes.map(({ path }) => ({ path, sha: "blob-sha", type: "blob", mode: path === executable ? "100755" : "100644" })),
  });
  assert.deepEqual(requests.find(({ path }) => path.endsWith("/git/commits")).body,
    { tree: "tree-sha", parents: [parent], message: "Edit page" });
  assert.deepEqual(requests.at(-1), {
    path: "/repos/example/blog/git/refs/heads/draft",
    method: "PATCH",
    body: { sha: "new-commit", force: false },
  });
});

test("Git Data reuses the last repository tree across authorized requests", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const env = {
    CFGB_APP_BROKER_URL: "https://broker.invalid/token",
    CFGB_APP_BROKER_SECRET: "deployment-secret",
    CFGB_REPOSITORY: "example/cached-blog",
    CFGB_INSTALLATION_ID: "123",
  };
  const head = "a".repeat(40);
  const next = "b".repeat(40);
  const authorizations = [];
  const trees = [];
  let fail = false;
  const send = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/token") {
      const { repository, accessAssertion } = JSON.parse(options.body);
      authorizations.push(accessAssertion);
      return Response.json({ token: repository });
    }
    if (path.includes("/git/commits/")) return Response.json({ tree: { sha: path.split("/").at(-1) } });
    if (path.includes("/git/trees/")) {
      trees.push(path);
      if (fail) return Response.json({}, { status: 503 });
      return Response.json({ tree: [{ path: options.headers.Authorization, type: "blob" }] });
    }
    throw new Error(`Unexpected GitHub API request ${path}`);
  };
  const first = await connectRepository(env, "first assertion", send);
  const firstTree = await first.tree(head);
  const second = await connectRepository(env, "second assertion", send);
  assert.deepEqual(await second.tree(head), firstTree);
  assert.deepEqual(authorizations, ["first assertion", "second assertion"]);
  assert.equal(trees.length, 1);
  fail = true;
  await assert.rejects(second.tree(next), { status: 503 });
  fail = false;
  await second.tree(next);
  assert.equal(trees.length, 3);
  const other = await connectRepository({ ...env, CFGB_REPOSITORY: "example/other-blog" }, "other assertion", send);
  assert.ok((await other.tree(next)).has("Bearer example/other-blog"));
  assert.equal(trees.length, 4);
});
