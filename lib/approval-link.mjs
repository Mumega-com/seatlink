// "Approve this computer and its bots from one link" (mupot approval-door contract v1).
//
// When mupot's whoami says this computer's key is not enrolled yet, seatlink asks the approval door
// once (POST /api/fleet/events/approval-request) and shows the person a link and a short code. They
// open the link, sign in, check the code matches, and tap Approve; whoami then answers as before.
// The request is signed with the host key (domain tag below, so it is never a whoami or ticket
// signature), goes to the same pinned origin as whoami, and never follows a redirect. Nothing
// secret is in it: the public key, this computer's name and its Orca bot names. A pot without the
// door answers 404 not_available: callers then show today's text (waitingWords, enrollmentRequest).
//
// Signed bytes (UTF-8, joined with "\n", no trailing newline), byte-identical to mupot's:
//   v1: seat-events-approval-request:v1, tenant, x, ts, nonce, computer, <number of bots>,
//       then one "<bot name>\t<agent id or empty>" line per bot, in the order sent.
//   v2: seat-events-approval-request:v2, tenant, x, ts, nonce, computer, <number of bots>,
//       then one "<bot name>\t<agent id or empty>\t<orca_bot_id or empty>" line per bot, with JSON sig_version: 2.

import crypto from "node:crypto";
import { ORCA_BOT_ID_RE, mupotOrigin, publicXOf, waitingWords } from "./host-identity.mjs";

export const APPROVAL_SIG_DOMAIN = "seat-events-approval-request:v1";
export const APPROVAL_REQUEST_SIG_DOMAIN_V2 = "seat-events-approval-request:v2";
export const CODE_DOMAIN = "seatlink-computer-code:v1";
export const APPROVAL_PATH = "/api/fleet/events/approval-request";
export const MAX_BOTS = 16;
const NAME_MAX = 80; // UTF-16 units: safe whether mupot counts units or code points
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_BODY_BYTES = 16 * 1024;
const NOT_AVAILABLE_MS = 60 * 60_000; // a pot without the door is not asked again for an hour
// The only field names the contract puts in `detail`; anything else the server says is not shown.
const DETAILS = new Set(["x", "ts", "nonce", "computer", "bots", "sig", "body", "sig_version"]);
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const REQUEST_ID_RE = /^creq_[0-9a-f]{32}$/;
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** The short code both sides compute from the workspace and the public key: XXXX-XXXX. */
export function computerCode(tenant, x) {
  const d = crypto.createHash("sha256").update(`${CODE_DOMAIN}\n${tenant}\n${x}`, "utf8").digest();
  let bits = 0n;
  for (const b of d.subarray(0, 5)) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 7; i >= 0; i--) out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/**
 * A name the door accepts: control characters (and tab) become spaces, trimmed, 1 to 80 UTF-16
 * units. The cut falls between code points, never inside a surrogate pair (it would sign
 * differently than it sends). null if nothing is left.
 */
export function approvalName(s) {
  if (typeof s !== "string") return null;
  let out = "";
  for (const ch of s.replace(CONTROL, " ").trim()) {
    if (out.length + ch.length > NAME_MAX) break;
    out += ch;
  }
  return out.trim() || null;
}

/**
 * The bots to send: names cleaned, deduplicated by `orca_bot_id` when a valid one is present
 * (allowing two local Orca bots with distinct IDs to share a display name) and by case-insensitive
 * name otherwise, sorted canonically so every caller (init, doctor, the service) builds the same
 * list for the same computer. At most 16. `agent_id` and `orca_bot_id` are null unless valid.
 * → [{ name, agent_id, orca_bot_id }]
 */
export function approvalBots(list, { cap = true } = {}) {
  const seenBotIds = new Set();
  const seenNames = new Set();
  const out = [];
  for (const b of list ?? []) {
    const name = approvalName(typeof b === "string" ? b : b?.name);
    if (!name) continue;
    const rawBotId = typeof b === "object" && b !== null ? b.orca_bot_id : null;
    const orcaBotId = typeof rawBotId === "string" && ORCA_BOT_ID_RE.test(rawBotId) ? rawBotId : null;
    if (orcaBotId !== null) {
      if (seenBotIds.has(orcaBotId)) continue;
      seenBotIds.add(orcaBotId);
    } else {
      const nameKey = name.toLowerCase();
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);
    }
    const id = typeof b === "object" && typeof b?.agent_id === "string" && AGENT_ID_RE.test(b.agent_id) ? b.agent_id : null;
    out.push({ name, agent_id: id, orca_bot_id: orcaBotId });
  }
  out.sort((a, b) => {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    const ai = a.orca_bot_id ?? "";
    const bi = b.orca_bot_id ?? "";
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
  return cap ? out.slice(0, MAX_BOTS) : out;
}

/** Deduplicate and strip `orca_bot_id` for v1 approval requests (v1 requires case-insensitive unique names). */
function v1BotsFrom(allBots) {
  const seen = new Set();
  const out = [];
  for (const b of allBots) {
    const key = b.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: b.name, agent_id: b.agent_id, _orca_bot_id: b.orca_bot_id ?? null });
  }
  return out;
}

/**
 * THE bot list, for every caller (init, doctor, the service, grant-watch, the plugin): the Orca bot
 * names this computer is set up to serve, and nothing else. `seats` are the seat specs this
 * computer's key serves; each names its bot by `bot_name` (or, failing that, by `bot_id` looked up
 * in Orca), never by the seat label. With no seat yet, every Orca bot on this computer. When Orca
 * cannot be listed (`listed.ok` false) the answer is null and no caller sends a request: a list
 * built from anything else would replace the one already shown.
 * → string[] | null
 */
export function approvalBotNames({ seats = [], listed }) {
  if (!listed?.ok || !Array.isArray(listed.bots)) return null;
  const enabled = (seats ?? []).filter((s) => s && s.enabled !== false);
  if (!enabled.length) return listed.bots.map((b) => b.name);
  return enabled
    .map((s) => (typeof s.bot_name === "string" && s.bot_name.trim() ? s.bot_name : listed.bots.find((b) => b.id === s.bot_id)?.name))
    .filter((n) => typeof n === "string" && n);
}

/**
 * Same bot selection as `approvalBotNames`, carrying each bot's immutable `orca_bot_id` for v2
 * approval requests (auto-falls back to v1 on older pots). Returns null when Orca cannot be listed.
 * `off`: bots switched off in the config, left out when no seat says which bots to name.
 * → [{ name, agent_id, orca_bot_id }] | null
 */
export function approvalBotSpecs({ seats = [], listed, off = new Set() }) {
  if (!listed?.ok || !Array.isArray(listed.bots)) return null;
  const enabled = (seats ?? []).filter((s) => s && s.enabled !== false);
  if (!enabled.length) {
    return listed.bots.filter((b) => !off.has(b.id)).map((b) => ({
      name: b.name,
      agent_id: null,
      orca_bot_id: typeof b?.id === "string" && ORCA_BOT_ID_RE.test(b.id) ? b.id : null,
    }));
  }
  const out = [];
  for (const s of enabled) {
    const byId = s.bot_id ? listed.bots.find((b) => b.id === s.bot_id) : null;
    const name = typeof s.bot_name === "string" && s.bot_name.trim() ? s.bot_name : byId?.name;
    if (typeof name !== "string" || !name) continue;
    let botId = typeof s.bot_id === "string" && ORCA_BOT_ID_RE.test(s.bot_id) ? s.bot_id : null;
    if (!botId) {
      const sameName = listed.bots.filter((b) => b.name === name);
      if (sameName.length === 1 && typeof sameName[0]?.id === "string" && ORCA_BOT_ID_RE.test(sameName[0].id)) botId = sameName[0].id;
    }
    out.push({ name, agent_id: null, orca_bot_id: botId });
  }
  return out;
}

export function canonicalApprovalMessageV2({ tenant, x, ts, nonce, computer, bots }) {
  return Buffer.from(
    [
      APPROVAL_REQUEST_SIG_DOMAIN_V2,
      tenant,
      x,
      String(ts),
      nonce,
      computer,
      String(bots.length),
      ...bots.map((b) => `${b.name}\t${b.agent_id ?? ""}\t${b.orca_bot_id ?? ""}`),
    ].join("\n"),
  );
}

export function canonicalApprovalMessage({ tenant, x, ts, nonce, computer, bots, sigVersion = 1 }) {
  if (sigVersion === 2) return canonicalApprovalMessageV2({ tenant, x, ts, nonce, computer, bots });
  return Buffer.from(
    [APPROVAL_SIG_DOMAIN, tenant, x, String(ts), nonce, computer, String(bots.length), ...bots.map((b) => `${b.name}\t${b.agent_id ?? ""}`)].join("\n"),
  );
}

// What the server says goes on a screen: keep only what we recognise.
const detailOf = (v) => (typeof v === "string" && DETAILS.has(v) ? v : null);
const secondsOf = (v) => (Number.isFinite(v) && v >= 1 ? Math.min(Math.ceil(v), 3600) : null);

/**
 * The https link mupot returned, accepted only if it is a plain page on the path it named AND on
 * exactly the origin this request was pinned to (the configured mupot address), with no query
 * string or fragment: a link to any other host or with query parameters is never shown. null otherwise.
 */
export function acceptUrl(url, path, origin) {
  if (typeof url !== "string" || /\s/.test(url) || url.includes("?") || url.includes("#")) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search !== "" || u.hash !== "" || !u.hostname || u.origin !== origin) return null;
  return u.pathname === path ? u.href : null;
}

function isV2UnsupportedResponse(status, body) {
  if (status !== 400 || !body || typeof body !== "object") return false;
  const err = typeof body.error === "string" ? body.error.toLowerCase() : "";
  const detail = typeof body.detail === "string" ? body.detail.toLowerCase() : "";
  const msg = typeof body.message === "string" ? body.message.toLowerCase() : "";
  if (detail === "sig_version" || detail === "body") return true;
  if (err === "unsupported_sig_version" || err === "invalid_sig_version" || err === "unsupported_version" || err === "unknown_sig_version") return true;
  return /sig_?version|signature.?version|unsupported.*v2|version.*unsupported/.test(`${err} ${detail} ${msg}`);
}

/**
 * Ask the door for an approval link for this computer and its bots. One signed request (a second
 * only when mupot says the nonce was already used).
 * → { ok: true, url, code, expiresAt (ms), requestId, created }
 *   | { ok: false, reason, retry, retryAfter?, detail? }
 * `status` is the HTTP status mupot answered with (absent when nothing was sent or nothing came back).
 * reason: no_bot_list (Orca's bots could not be read) / no_bots / bad_address / no_key (nothing sent), code_mismatch (the server's code is not
 * the one seatlink computed: wrong workspace name or a broken server; no link is shown),
 * not_available (the pot has no door: use today's text), already_enrolled (stop asking: whoami
 * answers), bad_request (stop retrying), clock (401), rate_limited / busy (retryAfter seconds),
 * unavailable / transport / replay / malformed / http_<n> (retry later).
 */
// One exchange, bounded in time (the whole of it, body included) and in size. Throws on a timeout,
// a transport error, or a body over the cap (err.oversize).
async function exchange({ fetchImpl, url, init, timeoutMs }) {
  const ac = new AbortController();
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  const run = (async () => {
    const res = await fetchImpl(url, { ...init, signal: ac.signal });
    const json = String(res.headers?.get?.("content-type") ?? "application/json").includes("json");
    let body = null;
    if (json) {
      let text = "";
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BODY_BYTES) {
            reader.cancel().catch(() => {});
            throw Object.assign(new Error("oversize"), { oversize: true });
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks).toString("utf8");
      } else text = String(await res.text());
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: res.status, type: res.type, ok: res.ok, json, body };
  })();
  run.catch(() => {}); // when the timer wins, a late failure of the fetch is not an unhandled rejection
  try {
    return await Promise.race([run, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function requestApproval({ api, tenant, key, computer: rawComputer, bots: rawBots, sigVersion = null, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000), timeoutMs = REQUEST_TIMEOUT_MS }) {
  const origin = mupotOrigin(api);
  if (!origin) return { ok: false, reason: "bad_address", retry: false };
  const x = publicXOf(key);
  const computer = approvalName(rawComputer);
  const allBots = approvalBots(rawBots, { cap: false });
  if (!x || !tenant || !computer) return { ok: false, reason: "no_key", retry: false };
  // null / undefined (not an empty list): Orca could not be listed (approvalBotNames), so which bots to name is not known.
  if (!Array.isArray(rawBots)) return { ok: false, reason: "no_bot_list", retry: true };
  if (!allBots.length) return { ok: false, reason: "no_bots", retry: false };
  const local = computerCode(tenant, x);
  const wantsV2 = sigVersion === 2 || (sigVersion == null && allBots.some((b) => b.orca_bot_id !== null));
  const allowFallbackV1 = sigVersion == null;

  const sendVersion = async (version) => {
    const versionAll = version === 2 ? allBots : v1BotsFrom(allBots);
    const bots = versionAll.slice(0, MAX_BOTS);
    if (!bots.length) return { ok: false, reason: "no_bots", retry: false };
    for (let attempt = 0; attempt < 2; attempt++) {
      const ts = nowSec();
      const nonce = crypto.randomBytes(24).toString("base64url");
      let sig;
      try {
        const msg = version === 2
          ? canonicalApprovalMessageV2({ tenant, x, ts, nonce, computer, bots })
          : canonicalApprovalMessage({ tenant, x, ts, nonce, computer, bots });
        sig = crypto.sign(null, msg, key).toString("base64url");
      } catch {
        return { ok: false, reason: "no_key", retry: false };
      }
      const payload = version === 2
        ? { sig_version: 2, x, ts, nonce, computer, bots: bots.map((b) => ({ name: b.name, agent_id: b.agent_id, orca_bot_id: b.orca_bot_id })), sig }
        : { x, ts, nonce, computer, bots: bots.map((b) => ({ name: b.name, agent_id: b.agent_id })), sig };
      let res;
      try {
        res = await exchange({
          fetchImpl,
          url: `${origin}${APPROVAL_PATH}`,
          init: {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            redirect: "manual",
          },
          timeoutMs,
        });
      } catch (e) {
        return e?.oversize ? { ok: false, reason: "malformed", retry: true } : { ok: false, reason: "transport", retry: true };
      }
      const { json, body } = res;
      const err = typeof body?.error === "string" ? body.error : "";
      if (res.status === 200 && body?.ok === true) {
        const path = typeof body.path === "string" ? body.path : "";
        const url = REQUEST_ID_RE.test(String(body.request_id)) && path === `/computers/approve/${body.request_id}` ? acceptUrl(body.url, path, origin) : null;
        const expiresAt = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
        if (!url || !Number.isFinite(expiresAt) || typeof body.code !== "string" || !CODE_RE.test(body.code)) return { ok: false, reason: "malformed", retry: true, status: res.status };
        // Show neither link nor code when the two sides disagree about the code.
        if (body.code !== local) return { ok: false, reason: "code_mismatch", retry: false, status: res.status };
        // What was sent travels with the answer, so the person is told which names mupot has.
        const botIds = bots.map((b) => b.orca_bot_id ?? b._orca_bot_id ?? null).filter(Boolean);
        return { ok: true, url, code: local, expiresAt, requestId: body.request_id, created: body.created === true, sigVersion: version, sent: { computer, bots: bots.map((b) => b.name), botIds, omitted: versionAll.length - bots.length } };
      }
      const status = res.status;
      if (status === 404 || (status >= 300 && status < 400) || res.type === "opaqueredirect" || (res.ok && !json)) return { ok: false, reason: "not_available", retry: true, status };
      if (status === 409 && err === "already_enrolled") return { ok: false, reason: "already_enrolled", retry: false, status };
      // mupot has every one of these as granted or stopped: asking again changes nothing.
      if (status === 409 && err === "no_bots_to_add") return { ok: false, reason: "no_bots_to_add", retry: false, status };
      if (status === 409) {
        if (attempt === 0) continue; // replay: once more with a fresh nonce
        return { ok: false, reason: "replay", retry: true, status };
      }
      if (status === 401) return { ok: false, reason: "clock", retry: true, status };
      if (status === 400) {
        if (version === 2 && allowFallbackV1 && isV2UnsupportedResponse(status, body)) return { _fallbackV1: true };
        return { ok: false, reason: "bad_request", retry: false, detail: detailOf(body?.detail), status };
      }
      if (status === 429) return { ok: false, reason: err === "busy" ? "busy" : "rate_limited", retry: true, retryAfter: secondsOf(body?.retry_after), status };
      if (status === 503) return { ok: false, reason: "unavailable", retry: true, status };
      return { ok: false, reason: `http_${status}`, retry: true, status };
    }
    return { ok: false, reason: "replay", retry: true, status: 409 };
  };

  if (wantsV2) {
    const v2 = await sendVersion(2);
    if (!v2._fallbackV1) return v2;
  }
  return sendVersion(1);
}

/**
 * Remembers the open request in memory (never on disk) so a loop that polls whoami every few
 * minutes asks the door again only after the link expired, or after mupot's retry_after. A refusal
 * that will not change (bad_request, code_mismatch, already_enrolled) is not asked again by this
 * cache; a new process asks afresh. Same computer and bots always get the same open request back
 * from mupot, so even an uncached caller is safe.
 */
export function createApprovalCache({ now = () => Date.now() } = {}) {
  // One entry per computer (pot, workspace, key): the last request it sent. Mupot keeps one open
  // request per key, so a different list replaces the earlier one there; keeping only the latest
  // entry here means A, then B, then A asks the server again instead of showing the replaced link.
  const entries = new Map();
  return {
    async ask(args) {
      const id = JSON.stringify([args.api, args.tenant, publicXOf(args.key)]);
      const allBots = approvalBots(args.bots, { cap: false });
      const v2Bots = allBots.slice(0, MAX_BOTS);
      const v1Bots = v1BotsFrom(allBots).slice(0, MAX_BOTS).map(({ name, agent_id }) => ({ name, agent_id }));
      const fp = JSON.stringify([
        approvalName(args.computer),
        args.sigVersion === 1 ? v1Bots : args.sigVersion === 2 ? v2Bots : [v2Bots, v1Bots],
        args.sigVersion ?? null,
      ]);
      const e = entries.get(id);
      if (e && e.fp === fp && (e.until === Infinity || now() < e.until)) return e.res;
      const res = await requestApproval(args);
      const until = res.ok
        ? res.expiresAt
        : res.reason === "bad_request" || res.reason === "code_mismatch" || res.reason === "already_enrolled"
          ? Infinity
          : res.reason === "not_available"
            ? now() + NOT_AVAILABLE_MS
            : res.retryAfter
              ? now() + res.retryAfter * 1000
              : 0;
      entries.set(id, { fp, res, until });
      return res;
    },
  };
}

/** "2026-12-14 09:30 UTC" */
export const utcMinute = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

// Whether a person may approve their own computer is still undecided, so the wording is true
// either way. Pinned by a test.
export const APPROVE_WORDING = "Open this link and sign in to approve this computer. If you can't approve it, send the link to your company's admin.";

/**
 * The words a person reads when the door gave a link, as separate lines; the link is on a line of
 * its own, last. `service`: the background service asks for a new link itself after this one
 * expires; a one-shot command does not.
 */
export function approvalLines(a, { service = false } = {}) {
  const sent = a.sent ? [`Sent to mupot: this computer "${a.sent.computer}" with the bots ${a.sent.bots.join(", ")}${a.sent.omitted ? ` (${a.sent.omitted} more not sent: 16 at most)` : ""}.`] : [];
  return [
    APPROVE_WORDING,
    `Code: ${a.code} (the page shows the same code)`,
    ...sent,
    `The link works until ${utcMinute(a.expiresAt)}; ${service ? "seatlink makes a new one when it ends" : "after that, run seatlink doctor for a new one"}.`,
    a.url,
  ];
}

const MISMATCH = {
  what: "mupot's code for this computer is not the one seatlink worked out, so no approval link is shown.",
  todo: "The workspace name in your config is probably wrong, or the mupot server is. Check the workspace name your admin gave you (seatlink init shows it), then run seatlink doctor again.",
  who: "you",
};

// Every refusal that leaves no link gets its own reason and next step. `service`: the background
// service asks again by itself; a one-shot command (init, doctor) does not. `keyFile`: where this
// computer's key lives, for the one refusal where a new key is the way out.
const serverError = (r) => r === "unavailable" || (/^http_5\d\d$/.test(r));

/**
 * One plain sentence for why there is no approval link, and what to do next. null for a link, for
 * nothing asked, and for the code mismatch (it has words of its own, MISMATCH). Never holds the
 * key, a link or a code: the person's admin gets the code from the line before it.
 */
export function approvalNote(approval, { service = false, keyFile = null } = {}) {
  if (!approval || approval.ok) return null;
  const again = service ? "Seatlink will ask again by itself" : "Run seatlink doctor again in a few minutes";
  const r = approval.reason;
  if (serverError(r)) return `mupot could not make an approval link just now (server error). ${again}. If it keeps failing, tell your admin: "approval link: server error".`;
  switch (r) {
    case "transport":
      return `Seatlink could not reach mupot to ask for an approval link, so there is no link. Check this computer's internet connection; ${service ? "seatlink will try again by itself" : "then run seatlink doctor again"}.`;
    case "already_enrolled":
      return `mupot already has this computer's key but is not accepting it, so it cannot make a link. Ask your admin to fix that host, or move ${keyFile ?? "this computer's key file"} aside and run seatlink init again for a new key.`;
    case "bad_request":
      return `mupot did not take the approval-link request${approval.detail ? ` (${approval.detail})` : ""}, so there is no link. Update Seatlink (seatlink update), then run seatlink doctor again.`;
    case "malformed":
      return `mupot's answer to the approval-link request was not one this seatlink understands, so there is no link. Update Seatlink (seatlink update), then run seatlink doctor again.`;
    case "not_available":
      return "This mupot does not offer approval links yet, or has them switched off, so there is no link. Send the code to your admin.";
    case "rate_limited":
    case "busy":
      return `mupot is busy, so there is no link yet: ${approval.retryAfter ? `${service ? "seatlink asks again" : "try again"} in ${approval.retryAfter} seconds` : `${service ? "seatlink asks again" : "try again"} in a few minutes`}.`;
    case "clock":
      return `mupot refused the approval-link request, so there is no link. ${waitingWords("clock", "").todo}`;
    case "no_bots_to_add":
      return "mupot will not take a request for these bots: it has each as approved already, or as stopped by a person.";
    case "replay":
      return `mupot said this approval-link request had been used already, twice in a row, so there is no link yet. ${again}.`;
    case "no_bot_list":
      return `Seatlink could not read the list of Orca bots on this computer (is Orca running?), so it asked mupot for no link. ${service ? "Seatlink will try again by itself" : "Start Orca, then run seatlink doctor again"}.`;
    case "no_bots":
      return "There is no Orca bot on this computer to name, so seatlink asked mupot for no link. Create a bot in Orca, then run seatlink doctor again.";
    case "bad_address":
      return waitingWords("bad_address", "").todo;
    case "no_key":
      return "Seatlink could not sign the approval-link request with this computer's key, so there is no link. Run seatlink doctor.";
    default:
      return `mupot answered the approval-link request in a way this seatlink does not know (${r}), so there is no link. Update Seatlink (seatlink update); if it keeps happening, tell your admin: "approval link: ${r}".`;
  }
}

// Reasons where nothing was sent to mupot.
const NOT_ASKED = {
  no_bot_list: "Orca's bots could not be listed",
  no_bots: "no Orca bot to name",
  bad_address: "the mupot address is not a plain https address",
  no_key: "this computer's key could not sign the request",
};

/**
 * The line for the service log: `approval link not made: <reason> (HTTP <status>)` when mupot
 * refused or did not answer, `approval link not asked: <why>` when nothing was sent. null when a
 * link was made, or nothing was tried. Only the reason and the HTTP status: never the key, nonce,
 * signature, link or code.
 */
export function approvalLogLine(approval) {
  if (!approval || approval.ok) return null;
  if (NOT_ASKED[approval.reason]) return `approval link not asked: ${NOT_ASKED[approval.reason]}`;
  return `approval link not made: ${approval.reason} (HTTP ${Number.isInteger(approval.status) ? approval.status : "none"})`;
}

/**
 * A logger that writes approvalLogLine once per change of reason, not on every retry. A link made in
 * between resets it, so the same refusal after a link is logged again. `log(line)` writes one line.
 */
export function makeApprovalReasonLog(log) {
  let last = null;
  return (approval) => {
    if (!approval) return;
    const key = approval.ok ? "ok" : approval.reason;
    if (key === last) return;
    last = key;
    const line = approvalLogLine(approval);
    if (line) log(line);
  };
}

/**
 * waitingWords (lib/host-identity.mjs) plus what the approval door said. `approval` is the result of
 * requestApproval, or null/undefined when it was not asked. With a link: the words lead with it, the link on its own line.
 * Anything else (no door, an error, nothing asked): today's admin-code words (the code stays as the
 * last resort), plus the reason and the next step (approvalNote).
 */
export function waitingWordsFor(reason, code, approval, { service = false, keyFile = null } = {}) {
  if (reason !== "not_enrolled" || !approval) return waitingWords(reason, code);
  if (approval.ok) {
    const lines = approvalLines(approval, { service });
    const url = lines.pop();
    return { what: "Waiting for approval of this computer.", todo: `${lines.join(" ")}\n${url}`, who: "you or your admin", link: approval.url };
  }
  if (approval.reason === "code_mismatch") return { ...MISMATCH, mismatch: true };
  const base = waitingWords(reason, code);
  const note = approvalNote(approval, { service, keyFile });
  return { ...base, todo: `${base.todo} (${note})`, note };
}
