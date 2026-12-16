import { DurableObject } from "cloudflare:workers";
import { SignIn } from "./oauth.mjs";

// The Durable Object that keeps one Access identity's GitHub sign-in, with
// its token in the object's own storage.
export class GitHubSignIn extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.signIn = new SignIn(ctx.storage.kv, env, (...args) => fetch(...args));
  }

  start(back) { return this.signIn.start(back); }
  pendingReturn(state) { return this.signIn.pendingReturn(state); }
  finish(state, code, redirectURI) { return this.signIn.finish(state, code, redirectURI); }
  login() { return this.signIn.login(); }
  token(stale) { return this.signIn.token(stale); }
}
