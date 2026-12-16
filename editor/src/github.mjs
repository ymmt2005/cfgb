import { SignJWT, importPKCS8 } from "jose";
import { writeText } from "./content.mjs";

const github = "https://api.github.com";
// The User-Agent of every request to GitHub, which requires one.
export const USER_AGENT = "CFGB-Editor";
let lastTree;
const objectID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class GitHubError extends Error {
  constructor(status, operation) {
    super(`GitHub returned HTTP ${status} for ${operation}.`);
    this.status = status;
  }
}

async function request(send, path, token, method = "GET", body, signal) {
  // GitHub's API does not redirect these requests; a redirect fails as an
  // HTTP error rather than carrying the token elsewhere.
  const response = await send(github + path, {
    method,
    redirect: "manual",
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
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

export async function installationToken(env, send = fetch) {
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

// The signed-in person's GitHub login, from their user access token.
// The login of the account that token belongs to. signal aborts the request.
export async function gitHubLogin(token, send = fetch, signal) {
  return (await request(send, "/user", token, "GET", undefined, signal)).login;
}

// The repository, reached with token, a person's GitHub App user access
// token, or without one with a new installation token of the App. send is
// the fetch for GitHub's API.
export async function connectRepository(env, { token: personal, send = fetch } = {}) {
  if (typeof env.CFGB_REPOSITORY !== "string" || !/^[^/]+\/[^/]+$/.test(env.CFGB_REPOSITORY))
    throw new Error("Configure one GitHub repository as owner/name.");
  const token = personal ?? await installationToken(env, send);
  const repo = "/repos/" + env.CFGB_REPOSITORY.split("/").map(encodeURIComponent).join("/");
  const api = (path, method, body) => request(send, repo + path, token, method, body);
  const ref = (branch) => "heads/" + branch.split("/").map(encodeURIComponent).join("/");
  const head = async (branch) => {
    const found = await api("/git/ref/" + ref(branch));
    // fetch resolves dot segments, so a name such as edit/../main reaches
    // another ref. Git branch names never contain them.
    if (found.ref !== "refs/heads/" + branch) throw new GitHubError(404, "GET");
    return found.object.sha;
  };
  const commit = (sha) => api("/git/commits/" + sha);
  const treeAt = async (sha) => {
    // Reuse one immutable snapshot per isolate and per token: the App's
    // installation, or a person's token. Keep only resolved metadata, never
    // request I/O.
    const key = JSON.stringify([repo, personal ?? env.CFGB_INSTALLATION_ID, sha]);
    if (lastTree?.key === key) return lastTree;
    const treeSHA = (await commit(sha)).tree.sha;
    const { tree, truncated } = await api(`/git/trees/${treeSHA}?recursive=1`);
    if (truncated) throw new Error("GitHub truncated the repository tree.");
    lastTree = { key, treeSHA, entries: new Map(tree.map((entry) => [entry.path, entry])) };
    return lastTree;
  };
  const blob = (sha) => api("/git/blobs/" + sha);
  // The texts of blobs, in order, with undefined for a binary, truncated or
  // missing one. GraphQL reads up to a hundred blobs a request, so a repository
  // of many pages needs few requests.
  const texts = async (shas) => {
    if (!shas.every((sha) => objectID.test(sha))) throw new Error("Read blobs by their Git object IDs.");
    const missing = [...new Set(shas)];
    const found = new Map();
    const [owner, name] = env.CFGB_REPOSITORY.split("/");
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      const fields = chunk.map((sha, n) => `b${n}: object(oid: "${sha}") { ... on Blob { text isTruncated } }`);
      const { data, errors } = await request(send, "/graphql", token, "POST", {
        query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
        variables: { owner, name },
      });
      if (errors?.length || !data?.repository) throw new GitHubError(502, "POST graphql");
      chunk.forEach((sha, n) => {
        const blob = data.repository["b" + n];
        found.set(sha, typeof blob?.text === "string" && !blob.isTruncated ? blob.text : undefined);
      });
    }
    return shas.map((sha) => found.get(sha));
  };
  // GitHub returns every matching ref in one response.
  const branches = async (prefix) => (await api("/git/matching-refs/" + ref(prefix)))
    .map(({ ref: name }) => name.slice("refs/heads/".length));
  return {
    head, blob, texts, branches,
    async tree(sha) { return (await treeAt(sha)).entries; },
    // Create a new branch at a child of expected, or move an existing branch
    // from expected to it. A deleted branch is a conflict, like a moved one.
    async save(branch, expected, changes, message, create) {
      if (!create) {
        let current;
        try {
          current = await head(branch);
        } catch (error) {
          if (!(error instanceof GitHubError) || error.status !== 404) throw error;
        }
        if (current !== expected) throw new GitHubError(409, "save: branch moved");
      }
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
        if (create)
          await api("/git/refs", "POST", { sha, ref: "refs/heads/" + branch });
        else
          await api("/git/refs/" + ref(branch), "PATCH", { sha, force: false });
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
