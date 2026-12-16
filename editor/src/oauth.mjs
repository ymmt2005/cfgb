import { base64url } from "jose";
import { gitHubLogin, USER_AGENT } from "./github.mjs";

// GitHub sign-in for editor.github.auth: user. Each person reaches the
// repository with their own GitHub App user access token, which a Durable
// Object keeps for the Access identity that signed in, one object for each
// identity. The object takes other calls while it waits for GitHub, so it
// refreshes for one request at a time and checks, before it stores a result,
// that the session is still the one it read.

// A sign-in has this many milliseconds to come back from GitHub.
const SIGN_IN_AGE = 10 * 60 * 1000;
// A token is refreshed when it has less than this many milliseconds left, so
// a request does not outlive the token it was given.
const REFRESH_EARLY = 5 * 60 * 1000;
// GitHub's sign-in requests fail after this many milliseconds, so one that
// never answers does not hold up the person's later requests.
const GITHUB_TIMEOUT = 30 * 1000;
export const LOGIN = "/api/auth/login";
export const CALLBACK = "/api/auth/callback";
export const DONE = "/api/auth/done";

export const userMode = (env) => env.CFGB_GITHUB_AUTH === "user";

const encoder = new TextEncoder();
const random = (size) => base64url.encode(crypto.getRandomValues(new Uint8Array(size)));

// GitHub's token endpoint, for a code or a refresh token. It reports OAuth
// errors such as bad_refresh_token in a successful response.
async function exchange(env, params, send) {
  if (typeof env.CFGB_CLIENT_SECRET !== "string" || !env.CFGB_CLIENT_SECRET)
    throw new Error("Configure the GitHub App's client secret for this editor.");
  const response = await send("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(GITHUB_TIMEOUT),
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
    body: new URLSearchParams({ client_id: env.CFGB_CLIENT_ID, client_secret: env.CFGB_CLIENT_SECRET, ...params }),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for the token request.`);
  const reply = await response.json();
  if (typeof reply.access_token === "string" && reply.access_token) return { reply };
  if (typeof reply.error === "string") return { error: reply.error };
  throw new Error("GitHub's token response has no token.");
}

// The stored session for a token response of the GitHub App app, its client
// ID. A token that does not expire has no expiry and no refresh token.
function session(app, login, reply, now) {
  const until = (seconds) => Number.isFinite(seconds) ? now + seconds * 1000 : null;
  return {
    app,
    login,
    token: reply.access_token,
    expires: until(reply.expires_in),
    refresh: typeof reply.refresh_token === "string" ? reply.refresh_token : null,
    refreshExpires: until(reply.refresh_token_expires_in),
  };
}

const tokenOf = (stored) => stored ? { token: stored.token, login: stored.login } : null;

// One Access identity's GitHub sign-in, kept in storage, the synchronous
// key-value storage of its Durable Object. send is the fetch for GitHub.
export class SignIn {
  constructor(storage, env, send) {
    this.storage = storage;
    this.env = env;
    this.send = send;
    // The token request that callers are waiting for, if any.
    this.refreshing = undefined;
  }

  // Start a sign-in that returns to back: its state and PKCE challenge.
  async start(back) {
    const now = Date.now();
    const state = random(32);
    const verifier = random(32);
    const pending = Object.fromEntries(Object.entries(this.storage.get("signIns") ?? {})
      .filter(([, item]) => item.until > now));
    pending[state] = { verifier, back, until: now + SIGN_IN_AGE };
    this.storage.put("signIns", pending);
    const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
    return { state, challenge };
  }

  // The pending sign-in that state names, if there is one.
  pending(state) {
    const pending = this.storage.get("signIns") ?? {};
    const item = Object.hasOwn(pending, state) ? pending[state] : undefined;
    return item && item.until > Date.now() ? item : undefined;
  }

  // Where the sign-in that state names returns to, or "/".
  pendingReturn(state) {
    return this.pending(state)?.back ?? "/";
  }

  // Finish the sign-in that state names with GitHub's code: where to return,
  // or the problem, unknown or expired, when it cannot finish.
  async finish(state, code, redirectURI) {
    const item = this.pending(state);
    if (!item) return { problem: "unknown" };
    const pending = this.storage.get("signIns");
    delete pending[state];
    this.storage.put("signIns", pending);
    const { reply, error } = await exchange(this.env, { code, redirect_uri: redirectURI, code_verifier: item.verifier }, this.send);
    if (error === "bad_verification_code") return { problem: "expired", back: item.back };
    if (error) throw new Error(`GitHub refused the sign-in: ${error}.`);
    const login = await gitHubLogin(reply.access_token, this.send, AbortSignal.timeout(GITHUB_TIMEOUT));
    this.storage.put("session", session(this.env.CFGB_CLIENT_ID, login, reply, Date.now()));
    return { back: item.back };
  }

  // The stored session, if this editor's GitHub App issued it. A session of
  // another App, from before editor.github.clientId changed, is forgotten.
  ownSession() {
    const stored = this.storage.get("session");
    if (!stored || stored.app === this.env.CFGB_CLIENT_ID) return stored;
    this.storage.delete("session");
    return undefined;
  }

  // The signed-in person's login, or null.
  login() {
    return this.ownSession()?.login ?? null;
  }

  // The person's token and login, or null when they need to sign in. A token
  // about to expire is refreshed first. stale names a token that GitHub
  // refused: one that is still current is refreshed. GitHub's refresh tokens
  // work once, and a refresh ends the old token, so requests that come
  // together wait for one refresh.
  async token(stale) {
    while (this.refreshing) {
      const result = await this.refreshing;
      if (stale === undefined || result?.token !== stale) return result;
    }
    this.refreshing = this.current(stale).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  async current(stale) {
    const stored = this.ownSession();
    if (!stored) return null;
    const now = Date.now();
    const kept = tokenOf(stored);
    const refused = stale !== undefined && stale === stored.token;
    if (!refused && (stored.expires === null || stored.expires - now > REFRESH_EARLY)) return kept;
    const usable = !refused && stored.expires > now;
    if (!stored.refresh || stored.refreshExpires !== null && stored.refreshExpires <= now) {
      if (usable) return kept;
      this.storage.delete("session");
      return null;
    }
    let result, failure;
    try {
      result = await exchange(this.env, { grant_type: "refresh_token", refresh_token: stored.refresh }, this.send);
    } catch (error) {
      failure = error;
    }
    // A sign-in that finished meanwhile replaced the session, which stays.
    const latest = this.ownSession();
    if (latest?.refresh !== stored.refresh) return tokenOf(latest);
    if (failure) {
      // GitHub is unavailable: a token that still works is used for now.
      if (!usable) throw failure;
      console.error(failure.message);
      return kept;
    }
    if (result.error === "bad_refresh_token") {
      this.storage.delete("session");
      return null;
    }
    if (result.error) {
      const message = `GitHub refused to refresh the token: ${result.error}.`;
      if (!usable) throw new Error(message);
      console.error(message);
      return kept;
    }
    const renewed = session(stored.app, stored.login, result.reply, Date.now());
    this.storage.put("session", renewed);
    return tokenOf(renewed);
  }
}

// A path on this host to return to, or "/" for anything else. A path that
// starts with two slashes would name another host.
function returnPath(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  const target = new URL(value, origin);
  if (target.origin !== origin || target.pathname.startsWith("//")) return "/";
  return target.pathname + target.search;
}

const signInPath = (back) => LOGIN + "?" + new URLSearchParams({ return: back });
const redirect = (location) => new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });

// Start signing in: send the browser to GitHub with a new state and PKCE
// challenge. person is the person's SignIn.
export async function startSignIn(url, env, person) {
  const { state, challenge } = await person.start(returnPath(url.searchParams.get("return"), url.origin));
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: env.CFGB_CLIENT_ID,
    redirect_uri: url.origin + CALLBACK,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return redirect(target.href);
}

// GitHub's redirect back: exchange the code for a token and return to the
// editor signed in. Only the person who started a sign-in can finish it.
export async function finishSignIn(url, person) {
  const state = url.searchParams.get("state") ?? "";
  const error = url.searchParams.get("error");
  if (error === "access_denied")
    return page(403, "GitHub sign-in was cancelled.", signInPath(await person.pendingReturn(state)), "Sign in to GitHub");
  // GitHub could not sign the person in, such as for a suspended App.
  if (error) {
    const reason = url.searchParams.get("error_description");
    return page(400, `GitHub did not sign you in: ${error}${reason ? ` (${reason})` : ""}.`,
      signInPath(await person.pendingReturn(state)), "Sign in to GitHub again");
  }
  const code = url.searchParams.get("code");
  const result = code ? await person.finish(state, code, url.origin + CALLBACK) : { problem: "unknown" };
  if (result.problem === "unknown")
    return page(400, "This sign-in has expired or did not start here.", signInPath("/"), "Sign in to GitHub again");
  if (result.problem === "expired")
    return page(400, "This sign-in has expired.", signInPath(result.back), "Sign in to GitHub again");
  return redirect(result.back);
}

// The page a sign-in started from another tab returns to.
export async function signedIn(person) {
  const login = await person.login();
  if (!login) return page(401, "You are not signed in to GitHub.", signInPath(DONE), "Sign in to GitHub");
  return page(200, `Signed in to GitHub as @${login}. Close this tab and try again in the editor.`);
}

const escape = (text) => text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);

function page(status, message, link, label) {
  const body = `<!doctype html><html lang="en"><meta charset="utf-8"><title>CFGB Editor</title>` +
    `<p>${escape(message)}</p>${link ? `<p><a href="${escape(link)}">${escape(label)}</a></p>` : ""}</html>`;
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
