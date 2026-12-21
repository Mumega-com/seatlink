// A fake mupot for POST /api/fleet/events/approval-request (contract v1), next to the
// whoami fake. It is written from the contract text, not from lib/approval-link.mjs: the signed
// bytes, the short code and every refusal are built here by hand, so a drift in either side fails.
import crypto from "node:crypto";
import { whoamiServer } from "./whoami-server.mjs";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// First 5 bytes of SHA-256("seatlink-computer-code:v1\n" + tenant + "\n" + x), as 8 groups of 5 bits.
export function contractCode(tenant, x) {
  const d = crypto.createHash("sha256").update("seatlink-computer-code:v1\n" + tenant + "\n" + x, "utf8").digest();
  const bits = [...d.subarray(0, 5)].map((b) => b.toString(2).padStart(8, "0")).join("");
  const groups = bits.match(/.{5}/g).map((g) => CROCKFORD[parseInt(g, 2)]);
  return `${groups.slice(0, 4).join("")}-${groups.slice(4).join("")}`;
}

// The signed bytes of the contract, joined with "\n", no trailing newline.
export function contractBytes({ tenant, x, ts, nonce, computer, bots }) {
  return Buffer.from(
    ["seat-events-approval-request:v1", tenant, x, String(ts), nonce, computer, String(bots.length), ...bots.map((b) => `${b.name}\t${b.agent_id ?? ""}`)].join("\n"),
    "utf8",
  );
}

export function contractBytesV2({ tenant, x, ts, nonce, computer, bots }) {
  return Buffer.from(
    ["seat-events-approval-request:v2", tenant, x, String(ts), nonce, computer, String(bots.length), ...bots.map((b) => `${b.name}\t${b.agent_id ?? ""}\t${b.orca_bot_id ?? ""}`)].join("\n"),
    "utf8",
  );
}

const KEYS_V1 = ["x", "ts", "nonce", "computer", "bots", "sig"];
const KEYS_V2 = ["sig_version", "x", "ts", "nonce", "computer", "bots", "sig"];
const ORCA_BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// now: the clock the signature window uses; clock: the one request expiry uses (a test moves it alone).
// errors: queued { status, body } answers returned (one each) before the normal door runs.
export function approvalServer({ tenant = "mumega", publicOrigin = "https://mupot.mumega.com", registered = {}, now = () => Math.floor(Date.now() / 1000), clock = now, errors = [], mismatchCode = null, expiresInSec = 86400, doorOff = false, v1Only = false, allowAddBots = false } = {}) {
  const who = whoamiServer({ tenant, registered, now });
  const calls = [];
  const seen = new Set();
  const open = new Map(); // x -> { fingerprint, request_id, expires }
  let counter = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith("/api/fleet/events/whoami")) return who.fetchImpl(url, init);
    if (!String(url).endsWith("/api/fleet/events/approval-request")) throw new Error(`unexpected request ${url}`);
    const b = JSON.parse(init.body);
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: b, raw: init.body, redirect: init.redirect });
    if (doorOff) return json(404, { error: "not_available" });
    const queued = errors.shift();
    if (queued) return json(queued.status, queued.body);
    if (Buffer.byteLength(init.body) > 8192) return json(400, { error: "bad_request", detail: "body" });
    const isV2 = b.sig_version !== undefined;
    if (isV2 && v1Only) return json(400, { error: "bad_request", detail: "body" });
    if (isV2 && b.sig_version !== 2) return json(400, { error: "bad_request", detail: "sig_version" });
    const allowedKeys = isV2 ? KEYS_V2 : KEYS_V1;
    if (Object.keys(b).some((k) => !allowedKeys.includes(k))) return json(400, { error: "bad_request", detail: "body" });
    if (Math.abs(now() - b.ts) > 300) return json(401, { error: "stale_signature" });
    let ok = false;
    try {
      const pub = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b.x }, format: "jwk" });
      const bytes = isV2 ? contractBytesV2({ tenant, ...b }) : contractBytes({ tenant, ...b });
      ok = crypto.verify(null, bytes, pub, Buffer.from(b.sig, "base64url"));
    } catch {
      ok = false;
    }
    if (!ok) return json(401, { error: "unauthorized" });
    if (!Array.isArray(b.bots) || b.bots.length < 1 || b.bots.length > 16) return json(400, { error: "bad_request", detail: "bots" });
    if (isV2) {
      const seenBotIds = new Set();
      const seenNames = new Set();
      for (const bot of b.bots) {
        if (!bot || typeof bot !== "object" || Object.keys(bot).some((k) => k !== "name" && k !== "agent_id" && k !== "orca_bot_id")) {
          return json(400, { error: "bad_request", detail: "bots" });
        }
        if (bot.orca_bot_id !== null && bot.orca_bot_id !== undefined) {
          if (typeof bot.orca_bot_id !== "string" || !ORCA_BOT_ID_RE.test(bot.orca_bot_id) || seenBotIds.has(bot.orca_bot_id)) {
            return json(400, { error: "bad_request", detail: "bots" });
          }
          seenBotIds.add(bot.orca_bot_id);
        } else {
          const key = String(bot.name ?? "").toLowerCase();
          if (seenNames.has(key)) return json(400, { error: "bad_request", detail: "bots" });
          seenNames.add(key);
        }
      }
    } else {
      for (const bot of b.bots) {
        if (!bot || typeof bot !== "object" || Object.keys(bot).some((k) => k !== "name" && k !== "agent_id")) {
          return json(400, { error: "bad_request", detail: "bots" });
        }
      }
      const names = b.bots.map((x) => x.name);
      if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) return json(400, { error: "bad_request", detail: "bots" });
    }
    const names = b.bots.map((x) => x.name);
    for (const n of [b.computer, ...names]) {
      if (typeof n !== "string" || n !== n.trim() || n.length < 1 || n.length > 80 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(n)) return json(400, { error: "bad_request", detail: n === b.computer ? "computer" : "bots" });
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(b.nonce)) return json(400, { error: "bad_request", detail: "nonce" });
    if (seen.has(b.nonce)) return json(409, { error: "replay" });
    seen.add(b.nonce);
    if (registered[b.x] && !allowAddBots) return json(409, { error: "already_enrolled" });
    const fingerprint = JSON.stringify([b.computer, b.bots]);
    let o = open.get(b.x);
    const created = !o || o.fingerprint !== fingerprint || o.expires <= clock();
    if (created) {
      o = { fingerprint, request_id: `creq_${(++counter).toString(16).padStart(32, "0")}`, expires: clock() + expiresInSec };
      open.set(b.x, o);
    }
    const path = `/computers/approve/${o.request_id}`;
    return json(200, { ok: true, ...(allowAddBots && registered[b.x] ? { kind: "add_bots" } : {}), request_id: o.request_id, path, url: `${publicOrigin}${path}`, code: mismatchCode ?? contractCode(tenant, b.x), expires_at: new Date(o.expires * 1000).toISOString(), created });
  };
  return { fetchImpl, calls, whoami: who, tenant, register: (x, id) => { registered[x] = id; who.register(x, id); } };
}
