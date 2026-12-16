import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubError } from "../src/github.mjs";
import { draftName, editorWorker } from "../src/worker.mjs";
import { delta, events } from "./sse.mjs";
import { joinArticle, splitArticle } from "../src/source.mjs";
import { readText } from "../src/content.mjs";
import { generateKeyPairSync } from "node:crypto";

// GitHub downloads App keys in PKCS#1 form.
const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const appEnv = (repository) => ({
  CFGB_APP_ID: "7", CFGB_APP_PRIVATE_KEY: appKey, CFGB_REPOSITORY: repository, CFGB_INSTALLATION_ID: "123",
});
const tokenPath = "/app/installations/123/access_tokens";

test("article envelopes preserve CRLF and whole-line delimiters", () => {
  const text = "---\r\nlead: |\r\n  ---\r\n---\r\n\r\nbody\r\n";
  const parts = splitArticle(readText(Buffer.from("\uFEFF" + text)), true);
  assert.equal(parts.yaml, "lead: |\r\n  ---\r\n");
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

test("Worker authenticates UI and API, gates changes and saves each draft on its own branch", async () => {
  const head = "a".repeat(40);
  const draft = "b".repeat(40);
  const ja = "src/content/posts/2026/Guide/ja.md";
  const en = "src/content/posts/2026/Guide/en.md";
  const image = "src/content/posts/2026/Guide/assets/a.png";
  const card = "src/data/linkcards/example.json";
  const mark = "brand/mark.png";
  const site = {
    schemaVersion: 1, cfgbVersion: "v1.2.3", title: "Example Blog", image: mark, baseUrl: "https://example.invalid/", contentRoot: "src/content",
    linkcardsDir: "src/data/linkcards", locales: { ja: {}, en: {} },
  };
  const env = {
    CFGB_BASE_BRANCH: "release", CFGB_SITE: JSON.stringify(site),
    ASSETS: { fetch: () => new Response("editor") },
  };
  const texts = new Map([["article-sha", "---\nslug: guide\n---\nこんにちは"], ["card-sha", '{"url":"https://example.org/","title":"Example"}']]);
  const refs = new Map([["release", head], ["edit/20260101-000000-Older", head]]);
  const saves = [];
  const pulls = [];
  const worker = editorWorker({
    async verify(request) {
      if (request.headers.get("Cf-Access-Jwt-Assertion") !== "test-signed-identity") throw new Error("denied");
    },
    async connect() {
      return {
        async head(branch) {
          if (!refs.has(branch)) throw new GitHubError(404, "missing branch");
          return refs.get(branch);
        },
        async branches(prefix) {
          assert.equal(prefix, "edit/");
          return [...refs.keys()].filter((name) => name.startsWith(prefix));
        },
        async tree() {
          return new Map([
            [ja, { path: ja, type: "blob", mode: "100755", sha: "article-sha" }],
            [card, { path: card, type: "blob", mode: "100644", sha: "card-sha" }],
            [mark, { path: mark, type: "blob", mode: "100644", sha: "mark-sha" }],
          ]);
        },
        async blob() { return { content: Buffer.from("こんにちは").toString("base64") }; },
        async texts(shas) { return shas.map((sha) => texts.get(sha)); },
        async save(branch, expected, changes, message, create) {
          if (create ? refs.has(branch) : expected !== refs.get(branch)) throw new GitHubError(409, "moved");
          saves.push({ branch, expected, changes, message, create });
          refs.set(branch, draft);
          return draft;
        },
        async pullRequest(branch, base, title) {
          pulls.push({ branch, base, title });
          return { html_url: "https://github.com/example/blog/pull/1" };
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
  assert.equal(session.base, "release");
  assert.equal(session.branch, null);
  assert.deepEqual(session.drafts, ["edit/20260101-000000-Older"]);
  assert.deepEqual(session.files, [{ path: ja, kind: "article" }]);
  // The index comes from the commit: the article's slug and the link cards.
  assert.deepEqual({ ...session.index.entries }, { [ja]: { url: "/ja/posts/guide/", media: "/media/2026/Guide/" } });
  assert.deepEqual(Object.keys(session.index.linkcards), ["https://example.org/"]);
  // Without an AI binding, the editor offers no writing aids.
  assert.equal(session.ai, false);
  assert.equal(session.index.cfgbVersion, "v1.2.3");
  // The site image is served as an asset, wherever it is; it is not editable.
  assert.equal(session.index.title, "Example Blog");
  const markResponse = await request("/api/asset?" + new URLSearchParams({ head, path: mark }));
  assert.equal(markResponse.status, 200);
  assert.equal(markResponse.headers.get("Content-Type"), "image/png");
  assert.equal((await request("/api/file?" + new URLSearchParams({ head, path: mark }))).status, 404);
  for (const name of ["release", "main", "edit/", "edit/missing"])
    assert.equal((await request("/api/session?" + new URLSearchParams({ draft: name }))).status, 404);
  assert.equal((await (await request("/api/file?" + new URLSearchParams({ head, path: ja }))).json()).text, "こんにちは");
  const body = { draft: null, head, changes: [
    { path: ja, content: "記事", encoding: "utf-8" },
    { path: en, content: "Article", encoding: "utf-8" },
    { path: image, content: "AA==", encoding: "base64" },
  ], message: "Edit page" };
  assert.equal((await request("/api/save", { source: "https://elsewhere.invalid", body })).status, 403);
  for (const path of ["cfgb.yaml", "../outside.md", "src/content/posts/2026/Guide/fr.md"]) {
    const invalid = { ...body, changes: [{ path, content: "text", encoding: "utf-8" }] };
    assert.equal((await request("/api/save", { body: invalid })).status, 400);
  }
  const markChange = { ...body, changes: [{ path: mark, content: "AA==", encoding: "base64" }] };
  assert.equal((await request("/api/save", { body: markChange })).status, 400);
  for (const name of ["release", "main", "edit/", 1])
    assert.equal((await request("/api/save", { body: { ...body, draft: name } })).status, 400);
  assert.deepEqual(saves, []);
  const saved = await (await request("/api/save", { body })).json();
  assert.equal(saved.head, draft);
  assert.match(saved.branch, /^edit\/\d{8}-\d{6}-Guide$/);
  assert.deepEqual(saves, [{ branch: saved.branch, expected: head, changes: body.changes, message: body.message, create: true }]);
  // Saving from a stale head conflicts instead of moving the draft.
  assert.equal((await request("/api/save", { body: { ...body, draft: saved.branch } })).status, 409);
  const resumed = await (await request("/api/session?" + new URLSearchParams({ draft: saved.branch }))).json();
  assert.equal(resumed.branch, saved.branch);
  assert.equal(resumed.head, draft);
  assert.deepEqual(resumed.drafts, [saved.branch, "edit/20260101-000000-Older"]);
  assert.deepEqual(await (await request("/api/save", { body: { ...body, draft: saved.branch, head: draft } })).json(),
    { branch: saved.branch, head: draft });
  assert.equal((await request("/api/pull-request", { body: { draft: null, title: "Edit" } })).status, 400);
  assert.equal((await request("/api/pull-request", { body: { draft: "release", title: "Edit" } })).status, 400);
  assert.deepEqual(await (await request("/api/pull-request", { body: { draft: saved.branch, title: "Edit" } })).json(),
    { url: "https://github.com/example/blog/pull/1" });
  assert.deepEqual(pulls, [{ branch: saved.branch, base: "release", title: "Edit" }]);
});

test("draft branch names carry the UTC start time and a ref-safe page name", () => {
  const now = new Date("2026-12-13T03:12:45.678Z");
  assert.equal(draftName("src/content/posts/2012/2012-02-01-cpp", now), "edit/20261213-031245-2012-02-01-cpp");
  assert.equal(draftName("src/content/posts/2026/日本語の記事", now), "edit/20261213-031245");
  assert.equal(draftName("src/content/posts/2026/.a..b c~d^e:f", now), "edit/20261213-031245-a.b-c-d-e-f");
  assert.equal(draftName("src/content/posts/2026/notes.lock", now), "edit/20261213-031245");
  assert.equal(draftName(`src/content/posts/2026/${"x".repeat(59)}-y`, now), "edit/20261213-031245-" + "x".repeat(59));
  assert.equal(draftName("src/content/about", now), "edit/20261213-031245-about");
  assert.equal(draftName("", now), "edit/20261213-031245");
});

test("Git Data writes one child commit and never forces a branch update", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const env = appEnv("example/blog");
  const parent = "a".repeat(40);
  const executable = "src/content/posts/2026/guide/ja.md";
  const requests = [];
  const adapter = async (url, options) => {
    const path = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    requests.push({ path, method: options.method, body });
    if (path === tokenPath) {
      assert.deepEqual(body, { repositories: ["blog"], permissions: { contents: "write", pull_requests: "write" } });
      const [header, claims] = options.headers.Authorization.slice("Bearer ".length).split(".").slice(0, 2)
        .map((part) => JSON.parse(Buffer.from(part, "base64url")));
      assert.equal(header.alg, "RS256");
      assert.equal(claims.iss, "7");
      return Response.json({ token: "scoped-installation-token" });
    }
    assert.equal(options.headers.Authorization, "Bearer scoped-installation-token");
    if (path.endsWith("/git/ref/heads/draft")) return Response.json({ ref: "refs/heads/draft", object: { sha: parent } });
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
  const repo = await connectRepository(env, { send: adapter });
  const changes = ["en", "ja"].map((locale) => ({
    path: `src/content/posts/2026/guide/${locale}.md`, encoding: "utf-8", content: locale === "en" ? "\uFEFFen" : locale,
  }));
  await assert.rejects(repo.save("draft", parent, changes, "Edit page", false),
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
  const env = appEnv("example/cached-blog");
  const head = "a".repeat(40);
  const next = "b".repeat(40);
  const authorizations = [];
  const trees = [];
  let fail = false;
  const send = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) {
      const [repository] = JSON.parse(options.body).repositories;
      authorizations.push(repository);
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
  const first = await connectRepository(env, { send });
  const firstTree = await first.tree(head);
  const second = await connectRepository(env, { send });
  assert.deepEqual(await second.tree(head), firstTree);
  assert.deepEqual(authorizations, ["cached-blog", "cached-blog"]);
  assert.equal(trees.length, 1);
  fail = true;
  await assert.rejects(second.tree(next), { status: 503 });
  fail = false;
  await second.tree(next);
  assert.equal(trees.length, 3);
  const other = await connectRepository(appEnv("example/other-blog"), { send });
  assert.ok((await other.tree(next)).has("Bearer other-blog"));
  assert.equal(trees.length, 4);
  // A person's token reads the tree for itself, without an installation token.
  const person = await connectRepository(env, { token: "ghu_person", send });
  assert.ok((await person.tree(next)).has("Bearer ghu_person"));
  assert.equal(trees.length, 5);
  assert.deepEqual(authorizations, ["cached-blog", "cached-blog", "other-blog"]);
});

test("Git Data lists draft branches by prefix", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const requests = [];
  const repo = await connectRepository(appEnv("example/blog"), { send: async (url) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) return Response.json({ token: "token" });
    requests.push(path);
    return Response.json([{ ref: "refs/heads/edit/20261213-031245-guide" }, { ref: "refs/heads/edit/x/y" }]);
  } });
  assert.deepEqual(await repo.branches("edit/"), ["edit/20261213-031245-guide", "edit/x/y"]);
  assert.deepEqual(requests, ["/repos/example/blog/git/matching-refs/heads/edit/"]);
});

test("Git Data creates a draft without reading the publication branch", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const parent = "a".repeat(40);
  const requests = [];
  let exists = false;
  const repo = await connectRepository(appEnv("example/blog"), { send: async (url, options) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) return Response.json({ token: "token" });
    requests.push(`${options.method} ${path}`);
    if (path.includes("/git/commits/")) return Response.json({ tree: { sha: "parent-tree" } });
    if (path.includes("/git/trees/")) return Response.json({ tree: [] });
    if (path.endsWith("/git/blobs")) return Response.json({ sha: "blob-sha" });
    if (path.endsWith("/git/trees")) return Response.json({ sha: "tree-sha" });
    if (path.endsWith("/git/commits")) return Response.json({ sha: "new-commit" });
    if (path.endsWith("/git/refs")) return exists ? Response.json({}, { status: 422 }) : Response.json({});
    throw new Error(`Unexpected GitHub API request ${path}`);
  } });
  const changes = [{ path: "src/content/posts/2026/guide/ja.md", encoding: "utf-8", content: "ja" }];
  assert.equal(await repo.save("edit/new", parent, changes, "Edit page", true), "new-commit");
  assert.ok(!requests.some((request) => request.includes("/git/ref/")));
  assert.equal(requests.at(-1), "POST /repos/example/blog/git/refs");
  exists = true;
  await assert.rejects(repo.save("edit/new", parent, changes, "Edit page", true), { status: 409 });
});

test("Git Data treats a deleted or dot-segment draft branch as missing", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const parent = "a".repeat(40);
  const writes = [];
  // Resolve URLs as fetch does: edit/../main reaches refs/heads/main.
  const repo = await connectRepository(appEnv("example/blog"), { send: async (url, options) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) return Response.json({ token: "token" });
    if (options.method !== "GET") writes.push(path);
    if (path.endsWith("/git/ref/heads/main")) return Response.json({ ref: "refs/heads/main", object: { sha: parent } });
    if (path.includes("/git/ref/")) return Response.json({ message: "Not Found" }, { status: 404 });
    throw new Error(`Unexpected GitHub API request ${options.method} ${path}`);
  } });
  await assert.rejects(repo.head("edit/../main"), { status: 404 });
  const changes = [{ path: "src/content/posts/2026/guide/ja.md", encoding: "utf-8", content: "ja" }];
  for (const branch of ["edit/../main", "edit/deleted"])
    await assert.rejects(repo.save(branch, parent, changes, "Edit page", false), { status: 409 });
  assert.deepEqual(writes, []);
});

test("Worker lists and saves the topics file but no other data file", async () => {
  const head = "a".repeat(40);
  const ja = "src/content/posts/2026/Guide/ja.md";
  const topics = "src/data/topics.yaml";
  const site = { schemaVersion: 1, contentRoot: "src/content", topicsFile: topics, locales: { ja: {} } };
  const env = { CFGB_SITE: JSON.stringify(site) };
  const saves = [];
  const blob = (path) => ({ path, type: "blob", mode: "100644", sha: path });
  let tree = new Map([ja, topics, "src/data/linkcards/a.json"].map((path) => [path, blob(path)]));
  const worker = editorWorker({
    async verify() {},
    async connect() {
      return {
        async head() { return head; },
        async branches() { return []; },
        async tree() { return tree; },
        async blob(sha) { return { content: Buffer.from(sha === topics ? "go:\n  ja: Go\n" : "x").toString("base64") }; },
        async texts(shas) { return shas.map(() => "---\nslug: guide\n---\n"); },
        async save(branch, expected, changes) { saves.push({ branch, changes }); return "b".repeat(40); },
      };
    },
  });
  const origin = "https://editor.example.invalid";
  const request = (path, body) => worker.fetch(new Request(origin + path, {
    method: body ? "POST" : "GET", headers: { Origin: origin }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const session = await (await request("/api/session")).json();
  assert.deepEqual(session.files, [{ path: ja, kind: "article" }, { path: topics, kind: "topics" }]);
  assert.equal((await (await request("/api/file?" + new URLSearchParams({ head, path: topics }))).json()).text, "go:\n  ja: Go\n");
  const change = (path) => ({ path, content: "text", encoding: "utf-8" });
  const save = (changes) => request("/api/save", { draft: null, head, changes, message: "Edit" });
  assert.equal((await save([change("src/data/linkcards/a.json")])).status, 400);
  // The page names the draft even when the topics file comes first.
  assert.match((await (await save([change(topics), change(ja)])).json()).branch, /^edit\/\d{8}-\d{6}-Guide$/);
  assert.match((await (await save([change(topics)])).json()).branch, /^edit\/\d{8}-\d{6}$/);
  assert.equal(saves.length, 2);
  // A symlinked topics file, or one behind a symlinked directory, is listed
  // as not editable and refuses saves.
  for (const links of [[topics], ["src/data"]]) {
    tree = new Map([[ja, blob(ja)], ...links.map((path) => [path, { path, type: "blob", mode: "120000", sha: path }])]);
    const linked = await (await request("/api/session")).json();
    assert.deepEqual(linked.files, [{ path: ja, kind: "article" }, { path: topics, kind: "topics", editable: false }]);
  }
  for (const link of [topics, "src/data", "src/content/posts"]) {
    tree = new Map([[link, { path: link, type: "blob", mode: "120000", sha: link }]]);
    assert.equal((await save([change(link === "src/content/posts" ? ja : topics)])).status, 400, link);
  }
  assert.equal(saves.length, 2);
});

test("blob texts come from GraphQL a hundred at a time", async () => {
  const { connectRepository } = await import("../src/github.mjs");
  const shas = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(40, "c"));
  const queries = [];
  const send = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === tokenPath) return Response.json({ token: "scoped-installation-token" });
    assert.equal(path, "/graphql");
    const { query, variables } = JSON.parse(options.body);
    assert.deepEqual(variables, { owner: "example", name: "texts-blog" });
    const asked = [...query.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/g)];
    queries.push(asked.length);
    return Response.json({ data: { repository: Object.fromEntries(asked.map(([, alias, sha]) =>
      [alias, sha === shas[1] ? { text: null, isTruncated: false } : { text: "text " + sha, isTruncated: sha === shas[2] }])) } });
  };
  const repo = await connectRepository(appEnv("example/texts-blog"), { send });
  const texts = await repo.texts([...shas, shas[0]]);
  assert.deepEqual(queries, [100, 50]);
  assert.equal(texts[0], "text " + shas[0]);
  assert.equal(texts.at(-1), texts[0]);
  // Binary and truncated blobs have no text.
  assert.equal(texts[1], undefined);
  assert.equal(texts[2], undefined);
  await assert.rejects(repo.texts(['x") { id } evil: object(oid: "y']));
});

test("a GraphQL error fails the read", async () => {
  const { connectRepository, GitHubError } = await import("../src/github.mjs");
  const send = async (url) => new URL(url).pathname === tokenPath
    ? Response.json({ token: "scoped-installation-token" })
    : Response.json({ data: { repository: null }, errors: [{ type: "RESOURCE_LIMITS_EXCEEDED" }] });
  const repo = await connectRepository(appEnv("example/texts-blog"), { send });
  await assert.rejects(repo.texts(["c".repeat(40)]), (error) => error instanceof GitHubError && error.status === 502);
});

test("the Worker suggests leads with its AI binding, without the repository", async () => {
  const site = { schemaVersion: 1, cfgbVersion: "v1.2.3", contentRoot: "src/content", locales: { ja: { label: "日本語" } } };
  const calls = [];
  const answers = [{ choices: [{ message: { content: "提案。" }, finish_reason: "stop" }] }, new Error("3040: Capacity temporarily exceeded")];
  const env = {
    CFGB_SITE: JSON.stringify(site),
    AI: { run: async (model, input) => {
      calls.push({ model, input });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    } },
  };
  const worker = editorWorker({
    verify: async () => "author",
    connect: () => { throw new Error("A lead needs no repository."); },
  });
  const ask = (body, target = env, origin = "https://editor.example.invalid") => worker.fetch(new Request("https://editor.example.invalid/api/lead", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), target);
  const lead = { language: "ja", title: "題", article: "本文。", examples: ["例。"] };

  let response = await ask(lead);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { lead: "提案。" });
  assert.equal(calls[0].model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.match(calls[0].input.messages[0].content, /in 日本語 \(ja\)[\s\S]*<lead>例。<\/lead>/);

  response = await ask(lead);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "Workers AI could not suggest a lead: 3040: Capacity temporarily exceeded" });

  response = await ask({ ...lead, language: "en" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Choose a configured language." });
  response = await worker.fetch(new Request("https://editor.example.invalid/api/lead", {
    method: "POST", headers: { Origin: "https://editor.example.invalid" }, body: "not JSON",
  }), env);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Provide a JSON request." });
  response = await ask(lead, env, "https://elsewhere.invalid");
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Requests must come from this editor." });
  const { AI, ...withoutAI } = env;
  assert.ok(AI);
  assert.equal((await ask(lead, withoutAI)).status, 404);
  assert.equal(calls.length, 2);
});

test("the Worker checks Markdown and streams translations with its AI binding", async () => {
  const site = { schemaVersion: 1, cfgbVersion: "v1.2.3", contentRoot: "src/content", locales: { ja: { label: "日本語" }, en: { label: "English" } } };
  const finding = { line: 1, problem: "No space.", original: "##見出し", replacement: "## 見出し" };
  const env = {
    CFGB_SITE: JSON.stringify(site),
    AI: { run: async (model, input) => input.stream
      ? events(delta("<title>T</title><lead></lead>"), delta("<body>B</body>", "stop"), "[DONE]")
      : { choices: [{ message: { content: JSON.stringify({ findings: [finding] }) }, finish_reason: "stop" }] } },
  };
  const worker = editorWorker({
    verify: async () => "author",
    connect: () => { throw new Error("The writing aids need no repository."); },
  });
  const ask = (path, body, target = env) => worker.fetch(new Request(`https://editor.example.invalid/api/${path}`, {
    method: "POST", headers: { Origin: "https://editor.example.invalid", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), target);

  let response = await ask("check", { language: "ja", markdown: "##見出し\n" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { findings: [finding] });
  response = await ask("translate", { from: "ja", to: "en", title: "題", lead: "", article: "本文。", samples: [] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(await response.text(), '{"text":"<title>T</title><lead></lead>"}\n{"text":"<body>B</body>"}\n{"done":true}\n');
  response = await ask("translate", { from: "ja", to: "ja", title: "", lead: "", article: "x", samples: [] });
  assert.equal(response.status, 400);
  const { AI, ...withoutAI } = env;
  assert.ok(AI);
  assert.equal((await ask("check", { language: "ja", markdown: "x" }, withoutAI)).status, 404);
  assert.equal((await ask("translate", {}, withoutAI)).status, 404);
  // Only the writing aids' own paths reach the model; others go on to the
  // repository, which this test does not have.
  let asked = 0;
  const counting = { ...env, AI: { run: async () => { asked++; throw new Error("Not a writing aid."); } } };
  assert.equal((await ask("toString", {}, counting)).status, 502);
  assert.equal((await worker.fetch(new Request("https://editor.example.invalid/api/x/check", {
    method: "POST", headers: { Origin: "https://editor.example.invalid", "Content-Type": "application/json" }, body: "{}",
  }), counting)).status, 502);
  assert.equal(asked, 0);
});
