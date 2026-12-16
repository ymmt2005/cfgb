import { EncryptJWT, base64url, jwtDecrypt } from "jose";
import { gitHubLogin } from "./github.mjs";

// GitHub sign-in for editor.github.auth: user. Each person reaches the
// repository with their own GitHub App user access token, which the Worker
// keeps in an encrypted cookie for the Access identity that signed in. The
// key comes from the App's client secret, so replacing the secret signs
// everyone out.

const SESSION = "__Host-cfgb-github";
const SIGN_IN = "__Host-cfgb-sign-in";
const SIGN_IN_AGE = 600;
// GitHub's refresh tokens last six months; a token that does not expire is
// kept as long.
const SESSION_AGE = 15897600;
// The editor asks for a new token this long before its token expires, so
// image loads, which never refresh, find a valid one. The Worker refreshes a
// token with a little longer left, as the page counts from when it learned
// the expiry.
export const REFRESH_EARLY = 60 * 60;
const REFRESH_SLACK = 5 * 60;
export const LOGIN = "/api/auth/login";
export const CALLBACK = "/api/auth/callback";
export const DONE = "/api/auth/done";
export const REFRESH = "/api/auth/refresh";

export const userMode = (env) => env.CFGB_GITHUB_AUTH === "user";

const encoder = new TextEncoder();
const keys = new Map();

// The cookies' AES-256-GCM key, derived from the client secret.
async function cookieKey(secret) {
  if (typeof secret !== "string" || !secret) throw new Error("Configure the GitHub App's client secret for this editor.");
  if (!keys.has(secret)) {
    const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveBits"]);
    keys.set(secret, new Uint8Array(await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("cfgb-editor cookie") }, base, 256)));
  }
  return keys.get(secret);
}

const random = (size) => base64url.encode(crypto.getRandomValues(new Uint8Array(size)));

// claims of the Access identity subject as an encrypted cookie named name
// that lasts age seconds. The name is the token's audience, so one cookie's
// value is not another's.
async function seal(env, name, subject, claims, age) {
  const value = await new EncryptJWT(claims)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setSubject(subject)
    .setAudience(name)
    .setExpirationTime(Math.floor(Date.now() / 1000) + age)
    .encrypt(await cookieKey(env.CFGB_CLIENT_SECRET));
  return cookie(name, value, age);
}

// The claims of the cookie named name for the Access identity subject, or
// undefined when the request has none that this Worker sealed for them and
// that is still current.
async function unseal(request, env, name, subject) {
  const text = (request.headers.get("Cookie") ?? "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
  if (!text) return undefined;
  const key = await cookieKey(env.CFGB_CLIENT_SECRET);
  try {
    const { payload } = await jwtDecrypt(text, key, {
      audience: name, subject, keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
    });
    return payload;
  } catch {
    // A cookie sealed with another secret or for another identity, altered
    // or expired, is no session.
    return undefined;
  }
}

const cookie = (name, value, age) => `${name}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Lax`;

// A path on this host to return to, or "/" for anything else. A path that
// starts with two slashes would name another host.
function returnPath(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  const target = new URL(value, origin);
  if (target.origin !== origin || target.pathname.startsWith("//")) return "/";
  return target.pathname + target.search;
}

// GitHub's token endpoint, for a code or a refresh token. It reports OAuth
// errors such as bad_refresh_token in a successful response.
async function exchange(env, params, send) {
  const response = await send("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "manual",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "CFGB-Editor" },
    body: new URLSearchParams({ client_id: env.CFGB_CLIENT_ID, client_secret: env.CFGB_CLIENT_SECRET, ...params }),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for the token request.`);
  const reply = await response.json();
  if (typeof reply.access_token === "string" && reply.access_token) return { reply };
  if (typeof reply.error === "string") return { error: reply.error };
  throw new Error("GitHub's token response has no token.");
}

// The session cookie for a token response.
function sessionCookie(env, subject, login, reply) {
  return seal(env, SESSION, subject, {
    login,
    token: reply.access_token,
    expires: Number.isFinite(reply.expires_in) ? Date.now() + reply.expires_in * 1000 : null,
    refresh: typeof reply.refresh_token === "string" ? reply.refresh_token : null,
  }, Number.isFinite(reply.refresh_token_expires_in) ? reply.refresh_token_expires_in : SESSION_AGE);
}

// The seconds a session's token has left, or null for one that does not expire.
const secondsLeft = (session) => session.expires === null ? null : Math.floor((session.expires - Date.now()) / 1000);

// The signed-in person's token, login and the seconds the token has left for
// the Access identity subject, or null when they need to sign in.
export async function userToken(request, env, subject) {
  const session = await unseal(request, env, SESSION, subject);
  const left = session && secondsLeft(session);
  if (!session || left !== null && left <= 0) return null;
  return { token: session.token, login: session.login, expiresIn: left };
}

// Refresh the signed-in person's token when it has less than about an hour
// left: the seconds the token then has, with the new session cookie when it
// was refreshed, or null when they need to sign in. The editor sends this one
// at a time, across its tabs, as GitHub's refresh tokens work once and a
// refresh ends the old token. A refresh that fails while the token still
// works keeps that token.
export async function refreshSession(request, env, subject, send) {
  const session = await unseal(request, env, SESSION, subject);
  if (!session) return null;
  const left = secondsLeft(session);
  const current = left === null || left > 0 ? { expiresIn: left } : null;
  if (left === null || left > REFRESH_EARLY + REFRESH_SLACK || !session.refresh) return current;
  let result;
  try {
    result = await exchange(env, { grant_type: "refresh_token", refresh_token: session.refresh }, send);
  } catch (error) {
    if (!current) throw error;
    console.error(error.message);
    return current;
  }
  if (result.error === "bad_refresh_token") return null;
  if (result.error) {
    if (!current) throw new Error(`GitHub refused to refresh the token: ${result.error}.`);
    console.error(`GitHub refused to refresh the token: ${result.error}.`);
    return current;
  }
  const { reply } = result;
  return {
    expiresIn: Number.isFinite(reply.expires_in) ? reply.expires_in : null,
    cookie: await sessionCookie(env, subject, session.login, reply),
  };
}

// Start signing in: send the browser to GitHub with a new state and PKCE
// verifier, kept in a short-lived cookie with where to return.
export async function startSignIn(url, env, subject) {
  const state = random(32);
  const verifier = random(32);
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: env.CFGB_CLIENT_ID,
    redirect_uri: url.origin + CALLBACK,
    state,
    code_challenge: base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)))),
    code_challenge_method: "S256",
  });
  const back = returnPath(url.searchParams.get("return"), url.origin);
  const headers = new Headers({ Location: target.href, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", await seal(env, SIGN_IN, subject, { state, verifier, back }, SIGN_IN_AGE));
  return new Response(null, { status: 302, headers });
}

const signInPath = (back) => LOGIN + "?" + new URLSearchParams({ return: back });

// GitHub's redirect back: exchange the code for a token and return to the
// editor signed in.
export async function finishSignIn(request, url, env, subject, send) {
  const pending = await unseal(request, env, SIGN_IN, subject);
  const again = signInPath(pending?.back ?? "/");
  if (url.searchParams.get("error") === "access_denied")
    return page(403, "GitHub sign-in was cancelled.", again, "Sign in to GitHub");
  if (!pending || pending.state !== url.searchParams.get("state") || !url.searchParams.get("code"))
    return page(400, "This sign-in has expired or did not start here.", again, "Sign in to GitHub again");
  const { reply, error } = await exchange(env, {
    code: url.searchParams.get("code"), redirect_uri: url.origin + CALLBACK, code_verifier: pending.verifier,
  }, send);
  if (error === "bad_verification_code")
    return page(400, "This sign-in has expired.", again, "Sign in to GitHub again");
  if (error) throw new Error(`GitHub refused the sign-in: ${error}.`);
  const login = await gitHubLogin(reply.access_token, send);
  const headers = new Headers({ Location: pending.back, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", await sessionCookie(env, subject, login, reply));
  headers.append("Set-Cookie", cookie(SIGN_IN, "", 0));
  return new Response(null, { status: 302, headers });
}

// The page a sign-in started from another tab returns to.
export async function signedIn(request, env, subject) {
  const session = await unseal(request, env, SESSION, subject);
  if (!session) return page(401, "You are not signed in to GitHub.", signInPath(DONE), "Sign in to GitHub");
  return page(200, `Signed in to GitHub as @${session.login}. Close this tab and try again in the editor.`);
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
