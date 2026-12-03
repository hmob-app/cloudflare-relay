// The Worker in front of the relay: it checks the relay credential and hands the
// socket to the deployment's single Durable Object.
//
// The credential is checked here, before any Durable Object is touched, so a
// request without it costs one Worker invocation and nothing else.

export { Relay } from "./relay";

// The shortest credential accepted. deploy.sh generates 43 characters.
const MIN_TOKEN_LENGTH = 32;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket only", { status: 426 });
    }
    const token = env.RELAY_TOKEN ?? "";
    if (token.length < MIN_TOKEN_LENGTH) {
      // Fail closed: a relay deployed without its secret must not be open.
      console.log("connect rejected: RELAY_TOKEN is not set");
      return new Response("relay not configured", { status: 500 });
    }
    if (!(await credentialMatches(request.headers.get("Authorization"), token))) {
      console.log("connect rejected: bad or missing relay credential");
      return new Response("unauthorized", { status: 401 });
    }
    const hint = env.LOCATION_HINT as DurableObjectLocationHint | undefined;
    const id = env.RELAY.idFromName("relay");
    const stub = hint ? env.RELAY.get(id, { locationHint: hint }) : env.RELAY.get(id);
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;

// Constant time, and over digests so the comparison does not reveal the length.
async function credentialMatches(presented: string | null, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}
