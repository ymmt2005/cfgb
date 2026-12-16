import { createRemoteJWKSet, jwtVerify } from "jose";
import { connectRepository, GitHubError } from "./github.mjs";
import { assetResponse, contentPath, readText } from "./content.mjs";
import { cachedFacts, linkcardFile, siteIndex, siteSettings } from "./site-index.mjs";
import { aidOf, AI_REPLIES, STREAM_HEADERS } from "./ai.mjs";
import { CALLBACK, DONE, finishSignIn, LOGIN, signedIn, startSignIn, userMode } from "./oauth.mjs";

const keySets = new Map();
const shaPattern = /^[a-f0-9]{40}$/;
const draftPrefix = "edit/";
const regularBlob = (entry) => entry?.type === "blob" && ["100644", "100755"].includes(entry.mode);

// Whether a parent directory of the path is not a directory in the tree,
// such as a symlink.
function throughLink(tree, path) {
  const parts = path.split("/");
  return parts.slice(0, -1).some((_, i) => {
    const entry = tree.get(parts.slice(0, i + 1).join("/"));
    return entry && entry.type !== "tree";
  });
}

// The topics file, if the tree has it. A symlink, or a path through one,
// is listed as not editable rather than as missing.
function topicsEntry(tree, site) {
  const path = site.topicsFile;
  if (contentPath(path, site) !== "topics") return [];
  const entry = tree.get(path);
  if (regularBlob(entry) && !throughLink(tree, path)) return [{ path, kind: "topics" }];
  return entry || throughLink(tree, path) ? [{ path, kind: "topics", editable: false }] : [];
}

// Each draft is its own branch under edit/, named for when it started and
// for its page directory. The page part only helps people tell drafts apart.
export function draftName(directory, now) {
  const page = directory.split("/").at(-1).replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60).replace(/[-.]+$/, "");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return draftPrefix + stamp + (page && !page.endsWith(".lock") ? "-" + page : "");
}

const isDraft = (branch, base) => typeof branch === "string" && branch.startsWith(draftPrefix) &&
  branch.length > draftPrefix.length && branch !== base;

export async function authenticate(request, env) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.CFGB_ACCESS_ISSUER || !env.CFGB_ACCESS_AUD) throw new Error("Missing Access identity.");
  const issuer = new URL(env.CFGB_ACCESS_ISSUER).origin;
  if (!issuer.startsWith("https://")) throw new Error("Access issuer must use HTTPS.");
  if (!keySets.has(issuer))
    keySets.set(issuer, createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer)));
  const { payload } = await jwtVerify(token, keySets.get(issuer), {
    issuer, audience: env.CFGB_ACCESS_AUD, algorithms: ["RS256"],
    requiredClaims: ["sub", "exp"],
  });
  return payload.sub;
}

function reply(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

// The slugs and link cards of the blobs that sessions read, kept by blob for
// the isolate's later sessions.
const facts = new Map();
const FACTS = 20000;

// The GitHub sign-in of the Access identity subject: its Durable Object.
const gitHubSessions = (env, ctx, subject) => ctx.exports.GitHubSessions.getByName(subject);

// sessions returns the GitHub sign-in of an Access identity.
export function editorWorker({ verify = authenticate, connect = connectRepository, sessions = gitHubSessions } = {}) {
  return {
    async fetch(request, env, ctx) {
      let subject;
      try {
        subject = await verify(request, env);
      } catch {
        return reply({ error: "Cloudflare Access authentication is required." }, 401);
      }
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/")) {
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set("Cache-Control", "private, no-store");
        response.headers.set("X-Content-Type-Options", "nosniff");
        response.headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
        return response;
      }
      if (!["GET", "POST"].includes(request.method)) return reply({ error: "Method not allowed." }, 405);
      if (request.method === "POST" && request.headers.get("Origin") !== url.origin)
        return reply({ error: "Requests must come from this editor." }, 403);
      if (url.pathname.startsWith("/api/auth/")) {
        if (!userMode(env) || request.method !== "GET") return reply({ error: "Not found." }, 404);
        try {
          const person = sessions(env, ctx, subject);
          if (url.pathname === LOGIN) return await startSignIn(url, env, person);
          if (url.pathname === CALLBACK) return await finishSignIn(url, person);
          if (url.pathname === DONE) return await signedIn(person);
        } catch (error) {
          console.error(error.message);
          return reply({ error: "GitHub sign-in failed." }, 502);
        }
        return reply({ error: "Not found." }, 404);
      }
      try {
        // cfgb deploy-editor sets CFGB_SITE from cfgb.yaml.
        const site = siteSettings(env.CFGB_SITE);
        const base = env.CFGB_BASE_BRANCH || "main";
        const aid = aidOf(url.pathname);
        if (request.method === "POST" && aid) {
          if (!env.AI) return reply({ error: "This editor has no Workers AI binding." }, 404);
          const data = await request.json().catch(() => undefined);
          if (data === undefined) return reply({ error: "Provide a JSON request." }, 400);
          const { status, body, stream } = await AI_REPLIES[aid](env.AI, data, site.locales);
          return stream ? new Response(stream, { headers: STREAM_HEADERS }) : reply(body, status);
        }
        if (!userMode(env)) return await repositoryReply(request, url, env, site, base, await connect(env));
        // Each person reaches the repository with their own token. A token
        // that GitHub refuses, such as one that another request just
        // refreshed, is replaced once.
        const person = sessions(env, ctx, subject);
        let auth = await person.token();
        if (!auth) return signInReply();
        let response;
        try {
          response = await repositoryReply(request.clone(), url, env, site, base, await connect(env, { token: auth.token }));
        } catch (error) {
          if (!(error instanceof GitHubError) || error.status !== 401) throw error;
          auth = await person.token(auth.token);
          if (!auth) return signInReply();
          response = await repositoryReply(request, url, env, site, base, await connect(env, { token: auth.token }));
        }
        // The page shows whose account it uses, which another tab's sign-in
        // can change.
        response.headers.set("CFGB-GitHub-User", auth.login);
        return response;
      } catch (error) {
        return errorReply(error, env);
      }
    },
  };
}

function signInReply() {
  return reply({ error: "Sign in to GitHub to continue.", signIn: true }, 401);
}

function errorReply(error, env) {
  if (error instanceof GitHubError && error.status === 409)
    return reply({ error: "The branch changed. Keep your edits, reload the changed files and review them before saving again." }, 409);
  // A person's token that GitHub no longer accepts, such as a revoked one.
  if (error instanceof GitHubError && error.status === 401 && userMode(env)) return signInReply();
  console.error(error.message);
  return reply({ error: "The editor could not complete the repository operation." }, 502);
}

// The reply to a request that reads or changes the repository.
async function repositoryReply(request, url, env, site, base, repo) {
  if (request.method === "GET" && url.pathname === "/api/session") {
    // Without a draft, start from the publication branch. The first save
    // creates the draft branch.
    const branch = url.searchParams.get("draft");
    if (branch !== null && !isDraft(branch, base)) return reply({ error: "Draft not found." }, 404);
    let head;
    try { head = await repo.head(branch ?? base); }
    catch (error) {
      if (branch === null || !(error instanceof GitHubError) || error.status !== 404) throw error;
      return reply({ error: "This draft branch no longer exists." }, 404);
    }
    const tree = await repo.tree(head);
    const pages = [...tree.values()].filter((entry) =>
      regularBlob(entry) &&
      ["article", "prose"].includes(contentPath(entry.path, site)))
      .map(({ path }) => ({ path, kind: contentPath(path, site) }));
    const cards = [...tree.values()].filter((entry) =>
      regularBlob(entry) && linkcardFile(entry.path, site))
      .map(({ path }) => path);
    const index = await siteIndex(site, pages, cards,
      cachedFacts(site, facts, FACTS, (path) => tree.get(path).sha, repo.texts));
    const files = pages.concat(topicsEntry(tree, site));
    const drafts = (await repo.branches(draftPrefix)).filter((name) => isDraft(name, base)).sort().reverse();
    return reply({ index, base, branch, head, files, drafts, ai: Boolean(env.AI) });
  }
  if (request.method === "GET" && ["/api/file", "/api/asset"].includes(url.pathname)) {
    const path = url.searchParams.get("path");
    const head = url.searchParams.get("head");
    const kind = contentPath(path, site);
    const asset = url.pathname === "/api/asset";
    if (!shaPattern.test(head ?? "") || !kind || (kind === "asset") !== asset)
      return reply({ error: "File not found." }, 404);
    const tree = await repo.tree(head);
    const entry = tree.get(path);
    if (!regularBlob(entry)) return reply({ error: "File not found." }, 404);
    const { content } = await repo.blob(entry.sha);
    const bytes = Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0));
    if (asset) return assetResponse(path, bytes);
    return reply({ text: readText(bytes) });
  }
  if (request.method === "POST" && url.pathname === "/api/save") {
    const { draft = null, head, changes, message } = await request.json();
    if (!shaPattern.test(head ?? "") || !Array.isArray(changes) || !changes.length ||
        typeof message !== "string" || !message.trim() ||
        (draft !== null && !isDraft(draft, base)))
      return reply({ error: "Provide the draft, loaded head, changes and a commit message." }, 400);
    const tree = await repo.tree(head);
    const paths = new Set();
    for (const { path, content, encoding } of changes) {
      const kind = contentPath(path, site);
      const existing = tree.get(path);
      if (!kind || paths.has(path) || typeof content !== "string" ||
          encoding !== (kind === "asset" ? "base64" : "utf-8") ||
          (existing && !regularBlob(existing)) || throughLink(tree, path))
        return reply({ error: "A change is outside the editable content or uses an unsupported encoding." }, 400);
      paths.add(path);
    }
    // The first page Markdown names the draft; images or the topics file
    // alone name none.
    const page = changes.find(({ path }) => ["article", "prose"].includes(contentPath(path, site)));
    const branch = draft ?? draftName(page ? page.path.slice(0, page.path.lastIndexOf("/")) : "", new Date());
    return reply({ branch, head: await repo.save(branch, head, changes, message, draft === null) });
  }
  if (request.method === "POST" && url.pathname === "/api/pull-request") {
    const { draft, title } = await request.json();
    if (!isDraft(draft, base)) return reply({ error: "Save the draft before opening a pull request." }, 400);
    if (typeof title !== "string" || !title.trim()) return reply({ error: "Enter a pull request title." }, 400);
    const pr = await repo.pullRequest(draft, base, title);
    return reply({ url: pr.html_url });
  }
  return reply({ error: "Not found." }, 404);
}

export default editorWorker();
