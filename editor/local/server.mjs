import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assetResponse, contentPath, readText } from "../src/content.mjs";
import { factsFromTexts, siteIndex, siteSettings } from "../src/site-index.mjs";
import { LocalError, localFiles } from "./files.mjs";

const host = "127.0.0.1";
const builtAssets = fileURLToPath(new URL("../dist/", import.meta.url));

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

// The frontend's pages, by path, as Cloudflare Static Assets serves them.
const PAGES = new Map([["/", "index.html"], ["/preview", "preview.html"]]);

async function serveAsset(pathname, directory) {
  // Besides its pages, the frontend build only needs Vite's generated assets.
  const relative = PAGES.get(pathname) ?? pathname.slice(1);
  if (!PAGES.has(pathname) && !/^assets\/[\w.-]+$/.test(relative))
    return json({ error: "Not found." }, 404);
  const extensions = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
  try {
    const bytes = await readFile(path.join(directory, relative));
    return new Response(bytes, {
      headers: {
        "Content-Type": extensions[path.extname(relative)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
      },
    });
  } catch (error) {
    if (error.code === "ENOENT") return json({ error: "Not found." }, 404);
    throw error;
  }
}

// The site settings from the checkout's cfgb.yaml, by cfgb editor-settings.
function editorSettings(cfgb, repo, config) {
  const args = ["editor-settings", ...(config ? ["--config", config] : [])];
  return new Promise((resolve, reject) => {
    execFile(cfgb, args, { cwd: repo, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error?.code === "ENOENT")
        reject(new Error(`${cfgb} not found. Install cfgb or pass --cfgb PATH.`, { cause: error }));
      else if (error) reject(new Error(`cfgb editor-settings failed: ${stderr.trim() || error.message}`, { cause: error }));
      else resolve(stdout);
    });
  });
}

export async function startLocalEditor({ repo, cfgb = "cfgb", config, port = 5173 }) {
  try {
    for (const page of PAGES.values()) {
      if (!(await stat(path.join(builtAssets, page))).isFile())
        throw new Error(`The editor build is missing ${page}.`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error("Build the editor first with npm --prefix editor run build:local.", { cause: error });
  }

  // The site settings come from cfgb.yaml; the pages' URLs and the link cards
  // are read from the checkout for each session.
  const settingsText = await editorSettings(cfgb, repo, config);
  let site;
  try {
    site = siteSettings(settingsText);
  } catch (error) {
    throw new Error("cfgb editor-settings printed settings that this editor cannot read; use the CFGB release of this editor.", { cause: error });
  }
  const files = await localFiles(repo, site);
  await files.list();

  let origin;
  async function handle(request) {
    if (request.headers.host !== new URL(origin).host)
      return json({ error: "Use the editor's loopback URL." }, 403);
    const url = new URL(origin + request.url);
    if (request.method === "GET") {
      if (url.pathname === "/api/session") {
        const list = await files.list();
        const pages = list.filter(({ kind }) => kind === "article" || kind === "prose");
        const index = await siteIndex(site, pages, await files.linkcards(), factsFromTexts(site, files.texts));
        return json({ mode: "local", branch: "Local checkout", index, files: list });
      }
      if (url.pathname === "/api/file" || url.pathname === "/api/asset") {
        const relative = url.searchParams.get("path");
        const kind = contentPath(relative, site);
        const asset = url.pathname === "/api/asset";
        if (!kind || (kind === "asset") !== asset) return json({ error: "File not found." }, 404);
        const { bytes, revision } = await files.read(relative);
        if (bytes === null) return json({ error: "File not found." }, 404);
        return asset ? assetResponse(relative, bytes) : json({ text: readText(bytes), revision });
      }
      return serveAsset(url.pathname, builtAssets);
    }
    if (request.method === "POST" && url.pathname === "/api/save") {
      if (request.headers.origin !== origin ||
          request.headers["content-type"]?.split(";")[0] !== "application/json")
        return json({ error: "Save requests must come from this editor." }, 403);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      let data;
      try {
        data = JSON.parse(Buffer.concat(chunks));
      } catch {
        return json({ error: "Provide a JSON save request." }, 400);
      }
      return json({ revisions: await files.save(data?.changes) });
    }
    return json({ error: "Not found." }, 404);
  }

  const server = createServer(async (request, response) => {
    let result;
    try {
      result = await handle(request);
    } catch (error) {
      if (error instanceof LocalError) result = json({ error: error.message }, error.status);
      else {
        console.error(error.message);
        result = json({ error: "The editor could not complete the local file operation. Check the terminal." }, 500);
      }
    }
    try {
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      response.destroy(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      origin = `http://${host}:${server.address().port}`;
      server.off("error", reject);
      resolve();
    });
  });
  return {
    origin,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      repo: { type: "string" },
      cfgb: { type: "string", default: "cfgb" },
      config: { type: "string" },
      port: { type: "string", default: "5173" },
    } });
    if (!values.repo || !/^\d+$/.test(values.port) || Number(values.port) > 65535)
      throw new Error("Usage: npm run local -- --repo DIR [--cfgb PATH] [--config FILE] [--port PORT]");
    const { origin } = await startLocalEditor({
      repo: values.repo, cfgb: values.cfgb, config: values.config, port: Number(values.port),
    });
    console.log(`CFGB Editor is listening at ${origin}/`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
