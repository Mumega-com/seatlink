// A fake mupot for POST /api/fleet/events/whoami. It does what the real door does: verifies the
// Ed25519 signature over the canonical bytes with the SENT public key, refuses a stale timestamp
// or a repeated nonce, and answers the one host agent registered for that key.
import crypto from "node:crypto";
import { canonicalWhoamiMessage } from "../../lib/host-identity.mjs";

// grants: { [hostAgentId]: [{ agent_id, slug, name, runtime }] } — what mupot lists as `granted`.
export function whoamiServer({ tenant = "mumega", registered = {}, grants = {}, now = () => Math.floor(Date.now() / 1000), fallback = null } = {}) {
  const seen = new Set();
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    if (!String(url).endsWith("/api/fleet/events/whoami")) {
      if (fallback) return fallback(url, init);
      throw new Error(`unexpected request ${url}`);
    }
    const b = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, body: b, redirect: init.redirect });
    let ok = false;
    try {
      const pub = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b.x }, format: "jwk" });
      ok = crypto.verify(null, canonicalWhoamiMessage({ tenant, x: b.x, ts: b.ts, nonce: b.nonce }), pub, Buffer.from(b.sig, "base64url"));
    } catch {
      ok = false;
    }
    if (Math.abs(now() - b.ts) > 300) return json(401, { error: "stale_signature" });
    if (!ok) return json(401, { error: "unauthorized" });
    const hits = registered[b.x];
    if (!hits || (Array.isArray(hits) && hits.length === 0)) return json(404, { error: "not_enrolled" });
    if (Array.isArray(hits) && hits.length > 1) return json(409, { error: "ambiguous_key" });
    if (seen.has(b.nonce)) return json(409, { error: "replay" });
    seen.add(b.nonce);
    const id = Array.isArray(hits) ? hits[0] : hits;
    return json(200, { ok: true, agent_id: id, tenant, granted: grants[id] ?? [] });
  };
  return { fetchImpl, calls, register: (x, id) => (registered[x] = id), grant: (host, agent) => (grants[host] ??= []).push(agent) };
}
