import { createRemoteJWKSet, jwtVerify } from "jose";
import { connectRepository, GitHubError } from "./github.mjs";

const keySets = new Map();
const shaPattern = /^[a-f0-9]{40}$/;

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

function validPath(path) {
  return typeof path === "string" && path.split("/").every((part) =>
    part && part !== "." && part !== ".." && !part.includes("\0") && !part.includes("\\"));
}

function contentPath(path, index) {
  if (!validPath(path)) return null;
  const prefix = index.contentRoot && index.contentRoot !== "." ? index.contentRoot + "/" : "";
  if (!path.startsWith(prefix)) return null;
  const relative = path.slice(prefix.length);
  const [section, second, third, ...rest] = relative.split("/");
  const post = section === "posts" && /^\d{4}$/.test(second) && third && rest.length;
  const prose = section === "home" || section === "aside" ? relative.split("/").slice(1)
    : section === "pages" && second === "about" ? relative.split("/").slice(2) : [];
  const tail = post ? rest : prose;
  if (!tail.length) return null;
  if (tail[0] === "assets" && tail.length > 1) return "asset";
  if (tail.length === 1 && tail[0].endsWith(".md") && Object.hasOwn(index.locales, tail[0].slice(0, -3)))
    return post ? "article" : "prose";
  return null;
}

async function siteIndex(env) {
  const response = await env.ASSETS.fetch("https://editor.invalid/markdown-index.json");
  if (!response.ok) throw new Error("Install markdown-index.json from the last CFGB build.");
  const index = await response.json();
  if (index.schemaVersion !== 1 || !index.entries || !index.locales)
    throw new Error("Use a CFGB build with a compatible Markdown index.");
  return index;
}

const mime = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"],
  ["webp", "image/webp"], ["avif", "image/avif"], ["svg", "image/svg+xml"],
]);

export function editorWorker({ verify = authenticate, connect = connectRepository } = {}) {
  return {
    async fetch(request, env) {
      try {
        await verify(request, env);
      } catch {
        return reply({ error: "Cloudflare Access authentication is required." }, 401);
      }
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/api/")) {
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set("Cache-Control", "private, no-store");
        response.headers.set("X-Content-Type-Options", "nosniff");
        response.headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
        return response;
      }
      if (!["GET", "POST"].includes(request.method)) return reply({ error: "Method not allowed." }, 405);
      if (request.method === "POST" && request.headers.get("Origin") !== url.origin)
        return reply({ error: "Save requests must come from this editor." }, 403);
      try {
        const index = await siteIndex(env);
        const base = env.CFGB_BASE_BRANCH || "main";
        const branch = env.CFGB_DRAFT_BRANCH;
        if (!branch || branch === base) return reply({ error: "Configure a separate draft branch." }, 503);
        const repo = await connect(env, request.headers.get("Cf-Access-Jwt-Assertion"));
        if (request.method === "GET" && url.pathname === "/api/session") {
          let head;
          let hasDraft = true;
          try { head = await repo.head(branch); }
          catch (error) {
            if (!(error instanceof GitHubError) || error.status !== 404) throw error;
            head = await repo.head(base);
            hasDraft = false;
          }
          const tree = await repo.tree(head);
          const files = [...tree.values()].filter((entry) =>
            entry.type === "blob" && entry.mode === "100644" &&
            ["article", "prose"].includes(contentPath(entry.path, index)))
            .map(({ path }) => ({ path, kind: contentPath(path, index) }));
          return reply({ index, branch, head, hasDraft, files, exactPreview: env.CFGB_EXACT_PREVIEW_URL });
        }
        if (request.method === "GET" && ["/api/file", "/api/asset"].includes(url.pathname)) {
          const path = url.searchParams.get("path");
          const head = url.searchParams.get("head");
          const kind = contentPath(path, index);
          const asset = url.pathname === "/api/asset";
          if (!shaPattern.test(head ?? "") || !kind || (kind === "asset") !== asset)
            return reply({ error: "File not found." }, 404);
          const tree = await repo.tree(head);
          const entry = tree.get(path);
          if (entry?.type !== "blob" || entry.mode === "120000") return reply({ error: "File not found." }, 404);
          const { content } = await repo.blob(entry.sha);
          const bytes = Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0));
          if (asset) return new Response(bytes, {
            headers: {
              "Content-Type": mime.get(path.split(".").at(-1).toLowerCase()) ?? "application/octet-stream",
              "Content-Security-Policy": "sandbox; default-src 'none'",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, no-store",
            },
          });
          return reply({ text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
        }
        if (request.method === "POST" && url.pathname === "/api/save") {
          const { head, changes, message } = await request.json();
          if (!shaPattern.test(head ?? "") || !Array.isArray(changes) || !changes.length ||
              typeof message !== "string" || !message.trim())
            return reply({ error: "Provide the loaded head, changes and a commit message." }, 400);
          const tree = await repo.tree(head);
          const paths = new Set();
          for (const { path, content, encoding } of changes) {
            const kind = contentPath(path, index);
            const existing = tree.get(path);
            if (!kind || paths.has(path) || typeof content !== "string" ||
                encoding !== (kind === "asset" ? "base64" : "utf-8") ||
                (existing && (existing.type !== "blob" || existing.mode === "120000")))
              return reply({ error: "A change is outside the editable content or uses an unsupported encoding." }, 400);
            paths.add(path);
          }
          return reply({ head: await repo.save(branch, base, head, changes, message) });
        }
        if (request.method === "POST" && url.pathname === "/api/pull-request") {
          const { title } = await request.json();
          if (typeof title !== "string" || !title.trim()) return reply({ error: "Enter a pull request title." }, 400);
          const pr = await repo.pullRequest(branch, base, title);
          return reply({ url: pr.html_url });
        }
        return reply({ error: "Not found." }, 404);
      } catch (error) {
        if (error instanceof GitHubError && error.status === 409)
          return reply({ error: "The branch changed. Keep your edits, reload the changed files and review them before saving again." }, 409);
        console.error(error.message);
        return reply({ error: "The editor could not complete the repository operation." }, 502);
      }
    },
  };
}

export default editorWorker();
