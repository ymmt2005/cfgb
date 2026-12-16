import { gitHubLogin } from "./github.mjs";

// GitHub sign-in for editor.github.auth: user. Each person reaches the
// repository with their own GitHub App user access token, which the Worker
// keeps in an encrypted cookie together with the Access identity that signed
// in. The key comes from the App's client secret, so replacing the secret
// signs everyone out.

const SESSION = "__Host-cfgb-github";
const SIGN_IN = "__Host-cfgb-sign-in";
const SIGN_IN_AGE = 600;
// GitHub's refresh tokens last six months; a token that does not expire is
// kept as long.
const SESSION_AGE = 15897600;
// Requests that may refresh the token do so this long before it expires, so
// the requests that may not, such as image loads, find a valid token.
const REFRESH_EARLY = 60 * 60;
export const CALLBACK = "/api/auth/callback";
export const DONE = "/api/auth/done";

export const userMode = (env) => env.CFGB_GITHUB_AUTH === "user";

const encoder = new TextEncoder();
const keys = new Map();

async function sealKey(secret) {
  if (typeof secret !== "string" || !secret) throw new Error("Configure the GitHub App's client secret for this editor.");
  if (!keys.has(secret)) {
    const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
    keys.set(secret, await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("cfgb-editor cookie") },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
  }
  return keys.get(secret);
}

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unbase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
const random = (size) => base64url(crypto.getRandomValues(new Uint8Array(size)));

// value as an encrypted cookie named name that lasts age seconds.
async function seal(env, name, value, age) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(JSON.stringify({ ...value, until: Date.now() + age * 1000 }));
  // The name is authenticated too, so one cookie's value is not another's.
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(name) }, await sealKey(env.CFGB_CLIENT_SECRET), plain));
  return cookie(name, base64url(iv) + "." + base64url(sealed), age);
}

// The value of the cookie named name, or undefined when the request has none
// that this Worker sealed and that is still current.
async function unseal(request, env, name) {
  const text = (request.headers.get("Cookie") ?? "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
  const [iv, sealed] = text?.split(".") ?? [];
  if (!iv || !sealed) return undefined;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unbase64url(iv), additionalData: encoder.encode(name) },
      await sealKey(env.CFGB_CLIENT_SECRET), unbase64url(sealed));
    const value = JSON.parse(new TextDecoder().decode(plain));
    return value.until > Date.now() ? value : undefined;
  } catch {
    // A cookie sealed with another secret, or altered, is no session.
    return undefined;
  }
}

const cookie = (name, value, age) => `${name}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Lax`;

// A path on this host to return to, or "/" for anything else.
function returnPath(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  const target = new URL(value, origin);
  return target.origin === origin ? target.pathname + target.search : "/";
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
  const now = Date.now();
  return seal(env, SESSION, {
    sub: subject,
    login,
    token: reply.access_token,
    expires: Number.isFinite(reply.expires_in) ? now + reply.expires_in * 1000 : null,
    refresh: typeof reply.refresh_token === "string" ? reply.refresh_token : null,
  }, Number.isFinite(reply.refresh_token_expires_in) ? reply.refresh_token_expires_in : SESSION_AGE);
}

// The signed-in person's token and login for the Access identity subject,
// with a new session cookie when the token was refreshed, or null when they
// need to sign in. Only requests that may refresh the token, which the editor
// sends one at a time, do: GitHub's refresh tokens work once.
export async function userToken(request, env, subject, { refresh, send }) {
  const session = await unseal(request, env, SESSION);
  if (!session || session.sub !== subject) return null;
  const left = session.expires === null ? Infinity : (session.expires - Date.now()) / 1000;
  if (left > (refresh ? REFRESH_EARLY : 0)) return { token: session.token, login: session.login };
  if (!refresh || !session.refresh) return left > 0 ? { token: session.token, login: session.login } : null;
  const { reply, error } = await exchange(env, { grant_type: "refresh_token", refresh_token: session.refresh }, send);
  if (error === "bad_refresh_token") return null;
  if (error) throw new Error(`GitHub refused to refresh the token: ${error}.`);
  return { token: reply.access_token, login: session.login, cookie: await sessionCookie(env, subject, session.login, reply) };
}

// Start signing in: send the browser to GitHub with a new state and PKCE
// verifier, kept in a short-lived cookie with where to return.
export async function startSignIn(url, env, subject) {
  const state = random(32);
  const verifier = random(32);
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: env.CFGB_CLIENT_ID,
    redirect_uri: url.origin + CALLBACK,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const back = returnPath(url.searchParams.get("return"), url.origin);
  const headers = new Headers({ Location: target.href, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", await seal(env, SIGN_IN, { sub: subject, state, verifier, back }, SIGN_IN_AGE));
  return new Response(null, { status: 302, headers });
}

// GitHub's redirect back: exchange the code for a token and return to the
// editor signed in.
export async function finishSignIn(request, url, env, subject, send) {
  const pending = await unseal(request, env, SIGN_IN);
  const again = "/api/auth/login?" + new URLSearchParams({ return: pending?.back ?? "/" });
  if (url.searchParams.get("error") === "access_denied")
    return page(403, "GitHub sign-in was cancelled.", again, "Sign in to GitHub");
  if (!pending || pending.sub !== subject || pending.state !== url.searchParams.get("state") || !url.searchParams.get("code"))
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
  const session = await unseal(request, env, SESSION);
  if (!session || session.sub !== subject)
    return page(401, "You are not signed in to GitHub.", "/api/auth/login?" + new URLSearchParams({ return: DONE }), "Sign in to GitHub");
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
