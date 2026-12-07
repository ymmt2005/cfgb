import { authenticate } from "./worker.mjs";
import { installationToken } from "./github.mjs";

const hash = async (value) => new Uint8Array(
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
).toHex();

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/token")
      return new Response(null, { status: 404 });
    const secret = request.headers.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!secret) return new Response(null, { status: 403 });
    try {
      const grants = JSON.parse(env.CFGB_BROKER_GRANTS);
      const key = await hash(secret);
      const grant = Object.hasOwn(grants, key) && grants[key];
      const { repository, installation, accessAssertion } = await request.json();
      if (!grant || grant.repository !== repository || grant.installation !== installation ||
          typeof accessAssertion !== "string" || !Array.isArray(grant.subjects))
        return new Response(null, { status: 403 });
      const identity = await authenticate(new Request(request.url, {
        headers: { "Cf-Access-Jwt-Assertion": accessAssertion },
      }), {
        CFGB_ACCESS_ISSUER: grant.issuer,
        CFGB_ACCESS_AUD: grant.audience,
      });
      if (!grant.subjects.includes(identity)) return new Response(null, { status: 403 });
      const token = await installationToken({
        CFGB_APP_ID: env.CFGB_APP_ID,
        CFGB_APP_PRIVATE_KEY: env.CFGB_APP_PRIVATE_KEY,
        CFGB_INSTALLATION_ID: grant.installation,
        CFGB_REPOSITORY: grant.repository,
      });
      return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return new Response(null, { status: 403 });
    }
  },
};
