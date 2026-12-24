// Wake receipt: the signed "I passed the notice on while the agent was idle" that completes a
// mupot "Test wake". A test message is a hint from mupot's own sender (`mupot-onboarding`, which no
// caller can set) whose request_id is `wake-proof:wprf_<32 hex>`. Any other hint is ordinary mail. Seatlink sends the receipt only when it KNOWS two things: the agent
// was idle right before the notice went out, and the notice was accepted. "Not sure" sends nothing.
//
// The receipt carries ids, a sequence number and a signature. It never carries message text, and
// the proof id is never written to a notice, a log line or a receipt file.
//
//   POST <origin>/api/fleet/events/wake-receipt
//   signed: seat-events-wake-receipt:v1 \n tenant \n host \n agent \n proof \n message \n seq \n idle \n ts \n nonce

import crypto from "node:crypto";
import { userAgent } from "./user-agent.mjs";

export const WAKE_RECEIPT_DOMAIN = "seat-events-wake-receipt:v1";
export const WAKE_PROOF_PREFIX = "wake-proof:";
const PROOF_ID = /^wprf_[0-9a-f]{32}$/;
export const WAKE_SENDER = "mupot-onboarding";
export const TOTAL_MS = 20_000;
export const REQUEST_MS = 8_000; // one request, at most
export const RETRY_PAUSE_MS = 1_000;
export const LIMIT_MAX = 15; // receipt requests per window, whole process, repeats included
export const LIMIT_WINDOW_MS = 10 * 60_000;
export const CLAIMED_MAX = 200; // newest used proof ids kept
export const STOP_WAIT_MS = 2_000;
const MAX_ANSWER_BYTES = 4096;
const RETRYABLE = new Set([429, 503]);

/**
 * The limit for the whole process: at most `max` requests in `windowMs`. take() answers "ok",
 * "first" (denied, and no denial since the last "ok": the one to log) or "over" (denied, said before).
 */
export function makeReceiptBudget({ max = LIMIT_MAX, windowMs = LIMIT_WINDOW_MS, now = Date.now } = {}) {
  let stamps = [];
  let said = false;
  return {
    take() {
      const t = now();
      stamps = stamps.filter((s) => t - s < windowMs);
      if (stamps.length >= max) {
        const first = !said;
        said = true;
        return first ? "first" : "over";
      }
      stamps.push(t);
      said = false;
      return "ok";
    },
  };
}

/** The proof id of a test hint, or null for any other hint (only mupot's own sender counts). */
export function proofIdOf(hint) {
  if (hint?.from_agent !== WAKE_SENDER) return null;
  const r = hint?.request_id;
  if (typeof r !== "string" || !r.startsWith(WAKE_PROOF_PREFIX)) return null;
  const id = r.slice(WAKE_PROOF_PREFIX.length);
  return PROOF_ID.test(id) ? id : null;
}

/** The test hints of a batch (one per proof id), each { proofId, messageId, seq }. */
export function testHintsOf(hints) {
  const out = [];
  const seen = new Set();
  for (const h of hints ?? []) {
    const proofId = proofIdOf(h);
    if (!proofId || seen.has(proofId) || typeof h.id !== "string" || !h.id || !Number.isSafeInteger(h.seq) || h.seq <= 0) continue;
    seen.add(proofId);
    out.push({ proofId, messageId: h.id, seq: h.seq });
  }
  return out;
}

export function canonicalWakeReceiptMessage({ tenant, host_agent_id, agent_id, proof_id, message_id, seq, ts, nonce }) {
  return Buffer.from([WAKE_RECEIPT_DOMAIN, tenant, host_agent_id, agent_id, proof_id, message_id, String(seq), "idle", String(ts), nonce].join("\n"));
}

export async function readSmall(res) {
  try {
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let n = 0;
      while (n < MAX_ANSWER_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) break; // not bytes: unreadable
        // Cut the view first, then copy: a large chunk is neither copied nor kept.
        const keep = Buffer.from(value.subarray(0, MAX_ANSWER_BYTES - n));
        chunks.push(keep);
        n += keep.length;
      }
      reader.cancel().catch(() => {});
      return Buffer.concat(chunks).subarray(0, MAX_ANSWER_BYTES).toString("utf8");
    }
  } catch {
    // unreadable answer: treated as empty
  }
  return "";
}

/**
 * One receipt, with at most one repeat (new nonce, new ts) for 429 / 503 / 409 hint_not_delivered /
 * network errors, all within TOTAL_MS, each request at most REQUEST_MS. Every request, repeat
 * included, takes one place of `budget` (no limit when none is given). Resolves { ok:true } or { ok:false, reason, status? }; never throws.
 */
export async function postWakeReceipt({ api, tenant, hostAgentId, agentId, key, proofId, messageId, seq, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000), nowMs = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), totalMs = TOTAL_MS, requestMs = REQUEST_MS, signalFor = (ms) => AbortSignal.timeout(ms), budget = null }) {
  const started = nowMs();
  let last = { ok: false, reason: "network" };
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = totalMs - (nowMs() - started);
    if (left <= 0) return last;
    if (budget) {
      const b = budget.take();
      if (b !== "ok") return { ok: false, reason: "limit", first: b === "first", ...(attempt === 0 ? {} : { repeat: true }) };
    }
    try {
      const ts = nowSec();
      const nonce = crypto.randomBytes(24).toString("base64url");
      const sig = crypto.sign(null, canonicalWakeReceiptMessage({ tenant, host_agent_id: hostAgentId, agent_id: agentId, proof_id: proofId, message_id: messageId, seq, ts, nonce }), key).toString("base64url");
      const body = JSON.stringify({ host_agent_id: hostAgentId, agent_id: agentId, proof_id: proofId, message_id: messageId, seq, idle: true, ts, nonce, sig });
      let res = null;
      let status = 0;
      try {
        res = await fetchImpl(`${api.replace(/\/$/, "")}/api/fleet/events/wake-receipt`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": userAgent() },
          body,
          redirect: "manual",
          signal: signalFor(Math.max(1, Math.min(requestMs, left))),
        });
        status = Number(res.status);
      } catch {
        res = null;
      }
      if (res === null) {
        last = { ok: false, reason: "network" };
      } else if (status === 200) {
        res.body?.cancel?.().catch?.(() => {});
        return { ok: true };
      } else if (status === 409) {
        let detail = null;
        try {
          detail = JSON.parse(await readSmall(res))?.detail ?? null;
        } catch {
          // no readable detail: a final refusal
        }
        if (detail === "already_recorded") return { ok: true };
        last = { ok: false, reason: "refused", status };
        if (detail !== "hint_not_delivered") return last; // the server may not have written its own step yet: once more
      } else {
        res.body?.cancel?.().catch?.(() => {});
        if (!RETRYABLE.has(status)) return { ok: false, reason: "refused", status };
        last = { ok: false, reason: "refused", status };
      }
    } catch {
      return { ok: false, reason: "network" }; // signing or the like: final
    }
    if (attempt === 0) {
      if (totalMs - (nowMs() - started) <= RETRY_PAUSE_MS) return last;
      await sleep(RETRY_PAUSE_MS);
    }
  }
  return last;
}

const WHY = {
  busy: "the agent was busy",
  unreadable: "the agent's state could not be read",
  network: "the confirmation could not reach the server",
  key: "the host key could not be read",
  limit: "too many confirmations from this computer just now",
  proof: "Orca did not say in time that the chat took the notice",
};

/**
 * Shared by every seat of one service. `claimed` holds the proof ids already receipted in this
 * process (at most one receipt per proof id). `confirm` is fire-and-forget for the seat: it never
 * throws, and a seat never waits for it.
 */
export function makeWakeReceipter({ api, tenant, identity, fetchImpl = fetch, nowSec, nowMs, sleep, totalMs, requestMs, signalFor, claimed = new Set(), budget = makeReceiptBudget() }) {
  const pending = new Set();
  const receipter = {
    claimed,
    budget,
    /** The test hints of a batch that have not been receipted in this process. */
    testHints: (hints) => testHintsOf(hints).filter((t) => !claimed.has(t.proofId)),
    /** Log that tests were not confirmed, in words, without ids. */
    skip(log, seat, tests, why) {
      for (let i = 0; i < tests.length; i++) log(`${seat}: wake test not confirmed: ${WHY[why] ?? why}`);
    },
    /**
     * idle: true only when the agent was proven idle right before the notice went out.
     * prove (optional, async): asked once, only when idle is true and a test is still unclaimed, after the notice
     * was accepted; resolves { ok: true } or { ok: false, why } (plain words, no ids). It never delays the seat.
     * stopped (optional): true once the seat has stopped; nothing is sent after that.
     */
    confirm({ seat, agentId, tests, idle, log, prove = null, stopped = () => false }) {
      const run = async () => {
        let verdict = { ok: true };
        if (idle === true && prove && tests.some((t) => !claimed.has(t.proofId))) {
          try {
            verdict = await prove();
          } catch {
            verdict = { ok: false, why: WHY.proof };
          }
          if (verdict?.ok !== true && !verdict?.why) verdict = { ok: false, why: WHY.proof };
        }
        for (const t of tests) {
          try {
            if (idle !== true) {
              log(`${seat}: wake test not confirmed: ${WHY[idle === false ? "busy" : "unreadable"]}`);
              continue;
            }
            if (stopped()) return; // the service has stopped: no confirmation after that
            if (claimed.has(t.proofId)) continue;
            if (verdict?.ok !== true) {
              log(`${seat}: wake test not confirmed: ${verdict?.why ?? WHY.proof}`);
              continue;
            }
            claimed.add(t.proofId);
            while (claimed.size > CLAIMED_MAX) claimed.delete(claimed.values().next().value);
            const who = identity();
            const key = who?.key;
            if (!key) {
              log(`${seat}: wake test not confirmed: ${WHY.key}`);
              continue;
            }
            const r = await postWakeReceipt({ api, tenant, hostAgentId: who.hostAgentId, agentId, key, proofId: t.proofId, messageId: t.messageId, seq: t.seq, fetchImpl, nowSec, nowMs, sleep, totalMs, requestMs, signalFor, budget });
            if (r.reason === "limit") {
              if (r.first) log(`${seat}: wake test not confirmed: ${WHY.limit}`);
              continue;
            }
            log(r.ok ? `${seat}: wake test confirmed` : r.status ? `${seat}: wake test not confirmed: the server refused it (HTTP ${r.status})` : `${seat}: wake test not confirmed: ${WHY.network}`);
          } catch {
            try { log(`${seat}: wake test not confirmed: ${WHY.network}`); } catch { /* the log itself failed */ }
          }
        }
      };
      const p = run().catch(() => {}).finally(() => pending.delete(p));
      pending.add(p);
      return p;
    },
    /** Resolves when every receipt started so far has finished (tests, clean stop). */
    async drain() {
      while (pending.size) await Promise.all([...pending]);
    },
    /** Like drain, but gives up after `ms` (a stopping service waits for a receipt on its way, not for ever). */
    async drainFor(ms = STOP_WAIT_MS) {
      let timer;
      await Promise.race([this.drain(), new Promise((r) => { timer = setTimeout(r, ms); timer.unref?.(); })]);
      clearTimeout(timer);
    },
  };
  return receipter;
}
