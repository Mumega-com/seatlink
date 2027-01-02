// Usage reports: how much of each AI plan on this computer is used, told to mupot. Off unless
// fleets.json says exactly `"usage_report": true`; run by run-headless.mjs on a timer of its own.
//
// Source of truth for the format: Mumega-com/mupot docs/usage-report-format.md (mupot #2838). If it
// changes, change only this file (and its test).
//
//   POST {origin}/api/fleet/usage   (no bearer; the computer's Ed25519 host key is the credential)
//   envelope: { host_agent_id, ts, nonce, payload, sig }   payload = one reading's JSON AS A STRING
//   sig = Ed25519 over these lines joined with "\n":
//     usage-report:v1, tenant, host_agent_id, ts, nonce, sha256hex(payload string as sent)
//   payload: exactly { schema, pool, used_percent, resets_at, read_at }
//
// What keeps private things in: `orca account list` also answers with accounts and mail addresses.
// lib/orca.mjs accountRateLimits() keeps numbers and window names only, a pool name is put together
// here from fixed words (never from Orca's text), and reportText() writes five checked fields.
// Nothing of Orca's answer, and nothing of mupot's, is logged.

import crypto from "node:crypto";
import { loadHostKey } from "./channel.mjs";
import { MANAGED_BY } from "./grant-seats.mjs";
import { mupotOrigin } from "./host-identity.mjs";
import { userAgent } from "./user-agent.mjs";
import { readSmall } from "./wake-receipt.mjs";

export const USAGE_SIG_DOMAIN = "usage-report:v1";
export const USAGE_SCHEMA = "mupot.usage.reading/v1";
export const FIRST_MS = 60_000; // after the start, so the wake channel connects first
export const EVERY_MS = 10 * 60_000;
export const TROUBLE_MAX_MS = 60 * 60_000; // no answer: 10 min, doubling to this (a reading is old after 6 h)
export const CLOSED_FIRST_MS = 60 * 60_000; // switched off at mupot, or not approved: 1 h, doubling to
export const CLOSED_MAX_MS = 6 * 60 * 60_000;
const REQUEST_MS = 10_000;
const DAY_MS = 24 * 3_600_000;

// Orca's key in result.rateLimits -> the provider's word in a pool name. A key that is not here is skipped.
const PROVIDERS = new Map([
  ...["claude", "codex", "gemini", "antigravity", "opencode", "cursor", "copilot", "grok", "kimi", "minimax", "deepseek", "mistral", "muse", "zcode"].map((p) => [p, p]),
  ["opencodeGo", "opencode-go"],
]);
// Antigravity has two allowances; Orca names them at the start of each bucket's name.
const BUCKETS = new Map([["antigravity", [["Gemini Models", "gemini"], ["Claude and GPT models", "claude-gpt"]]]]);
const WINDOWS = [["session", "5h"], ["weekly", "week"], ["monthly", "month"]];
// claude-fable-week is one name, whole: Claude's weekly window for that model (Orca: fableWeekly).
const POOL = /^(?:(?:claude|codex|gemini|antigravity|opencode|cursor|copilot|grok|kimi|minimax|deepseek|mistral|muse|zcode)(?:-(?:gemini|claude-gpt|go))?-(?:5h|week|month)|claude-fable-week)$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The window a length in minutes stands for, or null. Codex has said 299 and 10079; a month is 28 to 31 days. */
export function windowOf(minutes) {
  if (minutes === 300 || minutes === 299) return "5h";
  if (minutes === 7 * 1440 || minutes === 7 * 1440 - 1) return "week";
  return minutes >= 28 * 1440 && minutes <= 31 * 1440 ? "month" : null;
}

const isoOf = (ms) => (Number.isSafeInteger(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null);

/**
 * The readings that can be told, from accountRateLimits(): [{ pool, used_percent, resets_at, read_at }].
 * Left out, never guessed: a provider that is not "ok" or not on the list, a window without a number,
 * a restart time or a reading time, a window whose length contradicts its name, and a pool two
 * buckets claim.
 */
export function readingsFrom(rateLimits, now = Date.now()) {
  const found = new Map(); // pool -> reading, or null when two windows claim it
  for (const [key, provider] of PROVIDERS) {
    const r = rateLimits && Object.hasOwn(rateLimits, key) ? rateLimits[key] : null;
    if (r?.status !== "ok") continue;
    const add = (plan, window, w) => {
      const reading = { pool: `${plan}-${window}`, used_percent: w.usedPercent, resets_at: isoOf(w.resetsAt), read_at: isoOf(r.updatedAt) };
      if (reportText(reading, now)) found.set(reading.pool, found.has(reading.pool) ? null : reading);
    };
    if (r.buckets?.length) {
      for (const b of r.buckets) {
        const bucket = (BUCKETS.get(key) ?? []).find(([name]) => typeof b?.name === "string" && b.name.startsWith(name))?.[1];
        if (bucket) add(`${provider}-${bucket}`, windowOf(b.windowMinutes), b);
      }
      continue;
    }
    const named = (w, plan, window) => {
      if (w && (w.windowMinutes == null || windowOf(w.windowMinutes) === window)) add(plan, window, w);
    };
    for (const [slot, window] of WINDOWS) {
      named(r[slot], provider, window);
      if (slot === "weekly" && key === "claude") named(r.fableWeekly, "claude-fable", "week");
    }
  }
  return [...found.values()].filter(Boolean);
}

/** The report as the text that is signed and sent: five fields, each checked. null = not to be sent. */
export function reportText({ pool, used_percent, resets_at, read_at }, now = Date.now()) {
  if (typeof pool !== "string" || !POOL.test(pool)) return null;
  if (typeof used_percent !== "number" || !(used_percent >= 0 && used_percent <= 100)) return null;
  if (![resets_at, read_at].every((t) => typeof t === "string" && TIME.test(t))) return null;
  const read = Date.parse(read_at);
  if (!(read <= now + 10 * 60_000 && read >= now - 90 * DAY_MS)) return null;
  if (!(Math.abs(Date.parse(resets_at) - read) <= 62 * DAY_MS)) return null;
  return JSON.stringify({ schema: USAGE_SCHEMA, pool, used_percent, resets_at, read_at });
}

export function canonicalUsageMessage({ tenant, host_agent_id, ts, nonce, payload }) {
  const hash = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  return Buffer.from([USAGE_SIG_DOMAIN, tenant, host_agent_id, String(ts), nonce, hash].join("\n"));
}

// The only refusal words that are kept; any other answer is known by its HTTP status.
// ABOUT_THE_REPORT: mupot does not take this one reading. Every other 400 is about the request, and
// so about every report.
const ABOUT_THE_REPORT = new Set(["unknown_field", "missing_field", "invalid_schema", "invalid_pool", "invalid_used_percent", "invalid_resets_at", "invalid_read_at"]);
const CODES = new Set([...ABOUT_THE_REPORT, "invalid_json", "invalid_body", "bad_request", "payload_too_large", "unauthorized", "not_granted", "usage_gearbox_off", "replay", "grant_check_unavailable", "usage_unavailable"]);

/**
 * One report. Resolves { state, reason? } and never throws:
 *   kept      mupot has it (or a newer one of this pool)
 *   bad       mupot does not take this report: not sent again as it is
 *   rejected  mupot does not take the request's form, whatever the reading
 *   closed    mupot has the door switched off, or no such door
 *   refused   this computer's signature or approval is not accepted
 *   trouble   no answer, or one that may be different later
 */
export async function postUsageReport({ api, tenant, hostAgentId, key, text, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000), signalFor = (ms) => AbortSignal.timeout(ms) }) {
  for (let attempt = 0; ; attempt++) {
    let status, answer = null;
    try {
      const ts = nowSec();
      const nonce = crypto.randomBytes(24).toString("base64url");
      const sig = crypto.sign(null, canonicalUsageMessage({ tenant, host_agent_id: hostAgentId, ts, nonce, payload: text }), key).toString("base64url");
      const res = await fetchImpl(`${mupotOrigin(api)}/api/fleet/usage`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
        body: JSON.stringify({ host_agent_id: hostAgentId, ts, nonce, payload: text, sig }),
        redirect: "manual",
        signal: signalFor(REQUEST_MS),
      });
      status = Number(res.status);
      answer = JSON.parse(await readSmall(res));
    } catch {
      if (!status) return { state: "trouble", reason: "network" };
      // An answer that is not JSON (a sign-in page, a proxy): its status says what it is.
    }
    const reason = CODES.has(answer?.error) ? answer.error : `http_${status}`;
    if (status === 200) return answer?.ok === true ? { state: "kept" } : { state: "trouble", reason: "bad_response" };
    if (status === 409 && attempt === 0) continue; // a used nonce: once more with a new one
    if (status === 400 || status === 413) return { state: ABOUT_THE_REPORT.has(reason) ? "bad" : "rejected", reason };
    if (status === 401 || status === 403) return { state: "refused", reason };
    if (status === 404 || (status >= 300 && status < 400)) return { state: "closed", reason };
    return { state: "trouble", reason };
  }
}

/** The fleet whose host key signs: the one seatlink manages, else the first of this computer with a key. */
export function signingFleet(config, host) {
  const mine = (config?.fleets ?? []).filter((f) => !f.host || f.host === host);
  // With a managed fleet, never another one, also when its key cannot be used: the computer would
  // report under a second name.
  const managed = mine.find((f) => f.managed_by === MANAGED_BY);
  if (managed) return managed;
  const keyed = mine.filter((f) => f.host_key_file);
  return keyed.find((f) => f.host_agent_id) ?? keyed[0] ?? null;
}

/** What each state means, for the log and for `seatlink doctor`. */
export function usageWords(state, reason) {
  switch (state) {
    case "ok": return "mupot has the latest readings.";
    case "nothing": return "Orca has no reading that can be told.";
    case "no_host_key": return "nothing is sent: no host key. Your config names no usable key file for this computer (host_key_file). Seatlink makes none for this; `seatlink connect` sets one up.";
    case "no_address": return "nothing is sent: the config has no workspace name (mupot_tenant) or no plain https mupot address.";
    case "not_approved": return "nothing is sent yet: mupot has not approved this computer.";
    case "orca": return "Orca's readings could not be read; trying again later.";
    case "closed": return "mupot does not take usage reports (switched off there, or an older mupot); asking again in some hours.";
    case "refused": return reason === "not_granted"
      ? "mupot does not take them from this computer: it needs a wake grant that is approved for flight control (an admin gives it). Asking again in some hours."
      : "mupot did not accept this computer's signature. Check this computer's clock and that its key is registered (seatlink doctor). Asking again in some hours.";
    case "partly": return `mupot does not take all of the readings (${reason}); it has the others.`;
    case "rejected": return `mupot did not accept the form of the request (${reason}). Updating seatlink may help (seatlink update). Asking again in some hours.`;
    case "trouble": return `mupot could not take all of the readings just now (${reason}); trying again later.`;
    default: return "not sent yet.";
  }
}

/**
 * service: for the host id it found by itself (`seats`). blocked: true while nothing may be sent (stopping,
 * or the serve lock is lost). pass() does one round and resolves the wait until the next; it never rejects.
 */
export function makeUsageReporter({ config, host, orca, log, service = null, blocked = () => false, fetchImpl = fetch, now = Date.now, loadKey = loadHostKey, setTimer = setTimeout, post = postUsageReport }) {
  const api = config.mupot_api_url || "https://mupot.mumega.com";
  const tenant = config.mupot_tenant;
  const settled = new Map(); // pool -> { text, no? }: the last reading mupot kept, or does not take (why)
  let current = { state: "starting" };
  let sentAt = null;
  let wait = 0;

  const identity = () => {
    const fleet = signingFleet(config, host);
    const key = fleet?.host_key_file ? loadKey(fleet.host_key_file) : null;
    if (!key) return { state: "no_host_key" };
    if (!tenant || !mupotOrigin(api)) return { state: "no_address" };
    const found = [...(service?.seats?.values() ?? [])].map((s) => s.hostIdentity).find((h) => h?.keyFile === fleet.host_key_file && h.hostAgentId);
    const hostAgentId = fleet.host_agent_id ?? found?.hostAgentId;
    return hostAgentId ? { key, hostAgentId } : { state: "not_approved" };
  };

  async function round() {
    const who = identity();
    if (who.state) return who;
    let readings;
    try {
      readings = readingsFrom(await orca.accountRateLimits(), now());
    } catch {
      return { state: "orca" };
    }
    if (!readings.length) return { state: "nothing" };
    let refused = null; // why mupot does not take one of the readings as Orca has them now
    let trouble = null; // the first answer that may be different later
    for (const reading of readings) {
      const text = reportText(reading, now());
      const before = settled.get(reading.pool);
      if (!text || before?.text === text) { // Orca has not read it again since
        refused ??= before?.no;
        continue;
      }
      if (blocked()) return current;
      const r = await post({ api, tenant, hostAgentId: who.hostAgentId, key: who.key, text, fetchImpl, nowSec: () => Math.floor(now() / 1000) });
      // Trouble may be about this one reading: the others are still tried, once each. Not when
      // nobody answers, or when the answer is about the door or the computer.
      if (r.state === "trouble" && r.reason !== "network") {
        trouble ??= r;
        continue;
      }
      if (r.state !== "kept" && r.state !== "bad") return r; // the same would happen to the others
      settled.set(reading.pool, { text, no: r.reason });
      if (r.state === "kept") sentAt = new Date(now()).toISOString();
      else log(`usage reports: mupot did not take the one for ${reading.pool} (${(refused = r.reason)})`);
    }
    return trouble ?? (refused ? { state: "partly", reason: refused } : { state: "ok" });
  }

  async function pass() {
    if (blocked()) return EVERY_MS;
    let next;
    try {
      next = await round();
    } catch {
      next = { state: "trouble", reason: "error" };
    }
    const same = next.state === current.state && next.reason === current.reason;
    if (!same) log(`usage reports: ${usageWords(next.state, next.reason)}`);
    const closed = ["closed", "refused", "rejected"].includes(next.state);
    const [first, max] = closed ? [CLOSED_FIRST_MS, CLOSED_MAX_MS] : next.state === "trouble" || next.state === "orca" ? [EVERY_MS, TROUBLE_MAX_MS] : [EVERY_MS, EVERY_MS];
    wait = next.state === current.state ? Math.min(Math.max(wait * 2, first), max) : first;
    current = next;
    return wait;
  }

  return {
    pass,
    start() {
      const later = (ms) => setTimer(async () => later(await pass()), ms)?.unref?.();
      later(FIRST_MS);
    },
    /** For service-status.json: a state word, mupot's refusal word, and when mupot last took a report. */
    status: () => ({ ...current, sent_at: sentAt }),
  };
}
