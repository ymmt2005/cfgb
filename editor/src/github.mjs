import { SignJWT, importPKCS8 } from "jose";
import { writeText } from "./content.mjs";

const github = "https://api.github.com";
let lastTree;

export class GitHubError extends Error {
  constructor(status, operation) {
    super(`GitHub returned HTTP ${status} for ${operation}.`);
    this.status = status;
  }
}

async function request(send, path, token, method = "GET", body) {
  const response = await send(github + path, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "CFGB-Editor",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new GitHubError(response.status, method);
  return response.json();
}

// GitHub downloads PKCS#1 keys. Wrap them in the PKCS#8 envelope Web Crypto uses.
function pkcs8(pem) {
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return pem;
  const key = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (ch) => ch.charCodeAt(0));
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 1, 1, 0x05, 0];
  function der(tag, bytes) {
    const length = [];
    for (let n = bytes.length; n > 0; n >>= 8) length.unshift(n & 255);
    return new Uint8Array([tag, ...(bytes.length < 128 ? [bytes.length] : [128 | length.length, ...length]), ...bytes]);
  }
  const data = der(0x30, new Uint8Array([2, 1, 0, ...algorithm, ...der(4, key)]));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...data))}\n-----END PRIVATE KEY-----`;
}

export async function installationToken(env, accessAssertion, send = fetch) {
  if (env.CFGB_APP_BROKER_URL) {
    const broker = new URL(env.CFGB_APP_BROKER_URL);
    if (broker.protocol !== "https:" || !env.CFGB_APP_BROKER_SECRET)
      throw new Error("Set the HTTPS broker URL and deployment secret.");
    const response = await send(broker, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${env.CFGB_APP_BROKER_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repository: env.CFGB_REPOSITORY, installation: env.CFGB_INSTALLATION_ID, accessAssertion }),
    });
    if (!response.ok) throw new Error("The app broker denied repository access.");
    const { token } = await response.json();
    if (!token) throw new Error("The app broker did not return an installation token.");
    return token;
  }
  if (!env.CFGB_APP_PRIVATE_KEY || !env.CFGB_APP_ID || !env.CFGB_INSTALLATION_ID)
    throw new Error("Configure a GitHub App installation for this editor.");
  const key = await importPKCS8(pkcs8(env.CFGB_APP_PRIVATE_KEY), "RS256");
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.CFGB_APP_ID)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(key);
  const { token } = await request(
    send,
    `/app/installations/${encodeURIComponent(env.CFGB_INSTALLATION_ID)}/access_tokens`,
    jwt,
    "POST",
    {
      repositories: [env.CFGB_REPOSITORY.split("/")[1]],
      permissions: { contents: "write", pull_requests: "write" },
    },
  );
  return token;
}

export async function connectRepository(env, accessAssertion, send = fetch) {
  if (typeof env.CFGB_REPOSITORY !== "string" || !/^[^/]+\/[^/]+$/.test(env.CFGB_REPOSITORY))
    throw new Error("Configure one GitHub repository as owner/name.");
  const token = await installationToken(env, accessAssertion, send);
  const repo = "/repos/" + env.CFGB_REPOSITORY.split("/").map(encodeURIComponent).join("/");
  const api = (path, method, body) => request(send, repo + path, token, method, body);
  const ref = (branch) => "heads/" + branch.split("/").map(encodeURIComponent).join("/");
  const head = async (branch) => (await api("/git/ref/" + ref(branch))).object.sha;
  const commit = (sha) => api("/git/commits/" + sha);
  const treeAt = async (sha) => {
    // Reuse one immutable snapshot per isolate. Authorization still runs for
    // every connection. Keep only resolved metadata, never request I/O.
    const key = JSON.stringify([repo, env.CFGB_INSTALLATION_ID, sha]);
    if (lastTree?.key === key) return lastTree;
    const treeSHA = (await commit(sha)).tree.sha;
    const { tree, truncated } = await api(`/git/trees/${treeSHA}?recursive=1`);
    if (truncated) throw new Error("GitHub truncated the repository tree.");
    lastTree = { key, treeSHA, entries: new Map(tree.map((entry) => [entry.path, entry])) };
    return lastTree;
  };
  const blob = (sha) => api("/git/blobs/" + sha);
  return {
    head, blob,
    async tree(sha) { return (await treeAt(sha)).entries; },
    async save(branch, base, expected, changes, message) {
      let current;
      try {
        current = await head(branch);
      } catch (error) {
        if (!(error instanceof GitHubError) || error.status !== 404) throw error;
      }
      if ((current ?? await head(base)) !== expected)
        throw new GitHubError(409, "save: branch moved");
      const parent = await treeAt(expected);
      const entries = await Promise.all(changes.map(async ({ path, content, encoding }) => {
        const { sha } = await api("/git/blobs", "POST", {
          content: encoding === "utf-8" ? writeText(content) : content, encoding,
        });
        return { path, sha, type: "blob", mode: parent.entries.get(path)?.mode ?? "100644" };
      }));
      const { sha: treeSHA } = await api("/git/trees", "POST", { base_tree: parent.treeSHA, tree: entries });
      const { sha } = await api("/git/commits", "POST", { message, tree: treeSHA, parents: [expected] });
      try {
        if (current)
          await api("/git/refs/" + ref(branch), "PATCH", { sha, force: false });
        else
          await api("/git/refs", "POST", { sha, ref: "refs/heads/" + branch });
      } catch (error) {
        if (error instanceof GitHubError && [409, 422].includes(error.status))
          throw new GitHubError(409, "save: branch moved");
        throw error;
      }
      return sha;
    },
    async pullRequest(branch, base, title) {
      const params = new URLSearchParams({ state: "open", head: env.CFGB_REPOSITORY.split("/")[0] + ":" + branch, base });
      const [existing] = await api("/pulls?" + params);
      return existing ?? api("/pulls", "POST", { head: branch, base, title, draft: true });
    },
  };
}
