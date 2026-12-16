import { DurableObject } from "cloudflare:workers";
import { GitHubSession } from "./oauth.mjs";

// The Durable Object that keeps one Access identity's GitHub sign-in, with
// its token in the object's own storage.
export class GitHubSessions extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.session = new GitHubSession(ctx.storage.kv, env, (...args) => fetch(...args));
  }

  start(back) { return this.session.start(back); }
  cancel(state) { return this.session.cancel(state); }
  finish(state, code, redirectURI) { return this.session.finish(state, code, redirectURI); }
  login() { return this.session.login(); }
  token(stale) { return this.session.token(stale); }
}
