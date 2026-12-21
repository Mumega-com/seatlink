// This computer finds its own mupot host identity from the key it already holds.
//
// A guest never types or sees a host id. `seatlink init` makes the key pair and shows one code to
// send the admin: the PUBLIC key. Once an admin registers that key on a host agent, seatlink asks
// mupot "which agent holds this key?" and gets the agent id back (mupot POST
// /api/fleet/events/whoami). The request is signed with the private key, so only this computer can
// ask about its own key; the answer grants nothing (every ticket still needs a grant per agent).
//
// Signed bytes (byte-identical to mupot's canonicalWhoamiMessage):
//   seat-events-whoami:v1 \n tenant \n x \n ts \n nonce
// No Authorization header, never a redirect, nothing secret in the URL, the body or a log line.

import crypto from "node:crypto";

export const WHOAMI_SIG_DOMAIN = "seat-events-whoami:v1";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// While waiting for approval: first retry after a minute, then every 10 minutes at most.
export const WAIT_FIRST_MS = 60_000;
export const WAIT_MAX_MS = 10 * 60_000;

/**
 * The mupot origin a signed request may go to, or null. https only, default port only, no user or
 * password part ("https://good@evil" goes to evil), no path, query or fragment. Every signed lookup
 * is pinned to this origin: the configured mupot address, and nothing derived from it.
 */
export function mupotOrigin(api) {
  if (typeof api !== "string" || /\s/.test(api)) return null;
  let u;
  try {
    u = new URL(api);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !u.hostname) return null;
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || api.includes("@")) return null;
  return u.origin;
}

export function canonicalWhoamiMessage({ tenant, x, ts, nonce }) {
  return Buffer.from([WHOAMI_SIG_DOMAIN, tenant, x, String(ts), nonce].join("\n"));
}

/** The public `x` of a private KeyObject: the code the admin registers (register_agent_key). */
export function publicXOf(key) {
  try {
    return crypto.createPublicKey(key).export({ format: "jwk" }).x ?? null;
  } catch {
    return null;
  }
}

// Names come from mupot and end up on screen and in a config file: no control characters, bounded.
const text = (v, max = 200) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, max) : "");

// An Orca bot id, as `orca bot list --json` gives it (lib/setup/init.mjs listBots). An address, not a name.
export const ORCA_BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const botIdOf = (v) => (typeof v === "string" && ORCA_BOT_ID_RE.test(v) ? v : null);

/** Extract a validated orca_bot_id from a whoami granted/stopped entry, or null when omitted or malformed. */
export const orcaBotIdOf = (entry) => botIdOf(entry?.orca_bot_id);

/** Fail-closed handback check for a whoami granted entry: true only when mupot explicitly reports handback: true. */
export const handbackEnabled = (entry) => entry?.handback === true;

/**
 * The agents this host may hear, ids and names only. null when the pot did not say (older pot).
 * `orca_bot_id` (grant_reload contract, REFERENCE.md): the Orca bot on this computer the grant binds
 * the agent to. Kept only when mupot sends a well-formed one; absent otherwise (the key is left out,
 * so an answer from today's mupot parses exactly as before).
 * `handback` (optional boolean): whether mupot lets this host hand the agent's tasks back for review
 * (lib/flights.mjs handback). Kept only when it is a real boolean; any other value is ignored and the key is
 * left out, so "omitted" (an older mupot) is never read as false.
 */
export function parseGranted(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const g of raw.slice(0, 64)) {
    const id = typeof g?.agent_id === "string" ? g.agent_id.toLowerCase() : "";
    if (!ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const hasBotField = g.orca_bot_id !== undefined && g.orca_bot_id !== null;
    const bot = botIdOf(g.orca_bot_id);
    out.push({
      agent_id: id,
      slug: text(g.slug, 64),
      name: text(g.name, 128),
      runtime: text(g.runtime),
      ...(bot ? { orca_bot_id: bot } : hasBotField ? { orca_bot_id_invalid: true } : {}),
      ...(typeof g.handback === "boolean" ? { handback: g.handback } : {}),
    });
  }
  return out;
}

/**
 * mupot connect-and-wake design §5.3: `stopped: [{agent_id, stopped_at, orca_bot_id?}]`, the agents whose latest
 * grant to this host a person revoked (and which have no live grant). null when the pot did not say.
 */
export function parseStopped(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const g of raw.slice(0, 512)) {
    const id = typeof g?.agent_id === "string" ? g.agent_id.toLowerCase() : "";
    if (!ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const bot = botIdOf(g.orca_bot_id);
    out.push({ agent_id: id, stopped_at: text(g.stopped_at, 40), ...(bot ? { orca_bot_id: bot } : {}) });
  }
  return out;
}

/**
 * Ask mupot which host agent holds this computer's key, and which agents it may hear.
 * → { ok: true, hostAgentId, granted: [{agent_id, slug, name, runtime, orca_bot_id?, handback?}] | null, stopped? } | { ok: false, reason, retry }
 * reason: not_enrolled (key not registered yet: wait), not_available (this mupot cannot answer
 * yet: wait), ambiguous_key (the key is on two agents: an admin must fix it), clock (401: a stale
 * timestamp, or a signature for another workspace), rate_limited / transport / replay / http_<n>.
 */
export async function whoamiByKey({ api, tenant, key, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) }) {
  const origin = mupotOrigin(api);
  if (!origin) return { ok: false, reason: "bad_address", retry: false };
  const x = publicXOf(key);
  if (!x || !tenant) return { ok: false, reason: "no_key", retry: false };
  const ts = nowSec();
  const nonce = crypto.randomBytes(24).toString("base64url");
  let sig;
  try {
    sig = crypto.sign(null, canonicalWhoamiMessage({ tenant, x, ts, nonce }), key).toString("base64url");
  } catch {
    return { ok: false, reason: "no_key", retry: false };
  }
  let res;
  try {
    res = await fetchImpl(`${origin}/api/fleet/events/whoami`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x, ts, nonce, sig }),
      redirect: "manual",
    });
  } catch {
    return { ok: false, reason: "transport", retry: true };
  }
  const json = String(res.headers?.get?.("content-type") ?? "application/json").includes("json");
  let body = null;
  if (json) {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  }
  if (res.status === 200 && body?.ok === true) {
    const id = typeof body.agent_id === "string" ? body.agent_id.toLowerCase() : "";
    if (!ID_RE.test(id) || body.tenant !== tenant) return { ok: false, reason: "malformed", retry: true };
    const stopped = parseStopped(body.stopped);
    return { ok: true, hostAgentId: id, granted: parseGranted(body.granted), ...(stopped ? { stopped } : {}) };
  }
  if (res.status === 404 && body?.error === "not_enrolled") return { ok: false, reason: "not_enrolled", retry: true };
  // A mupot without the door (older release, or seat events off) answers 404, a sign-in redirect
  // or an HTML page. It may get the door later: keep waiting, quietly.
  if (res.status === 404 || (res.status >= 300 && res.status < 400) || res.type === "opaqueredirect" || (res.ok && !json)) {
    return { ok: false, reason: "not_available", retry: true };
  }
  if (res.status === 409 && body?.error === "ambiguous_key") return { ok: false, reason: "ambiguous_key", retry: false };
  if (res.status === 409) return { ok: false, reason: "replay", retry: true };
  if (res.status === 401) return { ok: false, reason: "clock", retry: true };
  if (res.status === 429) return { ok: false, reason: "rate_limited", retry: true };
  if (res.status === 400) return { ok: false, reason: "bad_request", retry: false };
  return { ok: false, reason: `http_${res.status}`, retry: true };
}

/**
 * Wait until mupot knows this computer, asking quietly now and then. Resolves the host agent id,
 * or null when stopped (signal) or refused for good (ambiguous_key, bad_request).
 * onWaiting(reason, retry, approval) is called when the reason (or the approval link) changes, so the log gets one line per change.
 */
// Wakes early when the signal aborts, so a stopping service never waits out a 10-minute timer.
const abortableSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

export async function waitForHostId({ api, tenant, key, fetchImpl, signal, sleep = abortableSleep, onWaiting = () => {}, firstMs = WAIT_FIRST_MS, maxMs = WAIT_MAX_MS, nowSec, approve = null }) {
  let wait = firstMs;
  let last = null;
  while (!signal?.aborted) {
    const r = await whoamiByKey({ api, tenant, key, fetchImpl, ...(nowSec ? { nowSec } : {}) });
    if (r.ok) return r.hostAgentId;
    // approve() (lib/approval-link.mjs, cached) asks for the approval link while the key is not
    // enrolled; onWaiting hears about it again whenever the link changes.
    let approval = null;
    if (approve && r.reason === "not_enrolled") {
      try {
        approval = await approve();
      } catch {
        approval = null;
      }
    }
    const mark = `${r.reason}|${approval ? (approval.ok ? approval.url : approval.reason) : ""}`;
    if (mark !== last) {
      last = mark;
      onWaiting(r.reason, r.retry, approval);
    }
    if (!r.retry) return null;
    await sleep(wait, signal);
    wait = Math.min(wait * 2, maxMs);
  }
  return null;
}

/**
 * Plain words for a waiting reason, for the screen (init, doctor) and for logs. `code` is the
 * admin enrollment code (this computer's public key). The screen passes it; a LOG LINE passes
 * nothing (null), and then the words say where to read it instead: a log never holds the code,
 * nor any part or hash of it.
 */
export function waitingWords(reason, code) {
  const send = code ? `Send this code to your admin: ${code}` : "Run seatlink doctor to see the code to send your admin";
  switch (reason) {
    case "not_enrolled":
      return { what: "Waiting for mupot to approve this computer.", todo: send, who: "your admin" };
    case "not_available":
      return { what: "This mupot cannot look up computers by their code yet.", todo: `${send}. Seatlink keeps checking by itself. (An admin can also finish it now with: seatlink init --host-id <id>.)`, who: "your admin" };
    case "ambiguous_key":
      return { what: "mupot has this computer's code on more than one host agent, so it cannot tell which one is this computer.", todo: code ? `Ask your admin to keep the code on one host agent only. The code: ${code}` : "Ask your admin to keep the code on one host agent only. Run seatlink doctor to see the code.", who: "your admin" };
    case "bad_address":
      return { what: "The mupot address in your config is not a plain https address (like https://mupot.mumega.com), so seatlink sends it nothing.", todo: "Run seatlink init and type the address your admin gave you: https, no user name, no port, no path.", who: "you" };
    case "clock":
      return { what: "mupot refused this computer's signed request.", todo: "Check that this computer's clock is right (within a few minutes) and that the workspace name in your config is the one your admin gave (seatlink init shows it). Then run seatlink doctor again.", who: "you" };
    default:
      return { what: `Seatlink could not ask mupot about this computer (${reason}).`, todo: "Check your internet connection and the mupot address, then run seatlink doctor again. Seatlink keeps trying by itself.", who: "you" };
  }
}
