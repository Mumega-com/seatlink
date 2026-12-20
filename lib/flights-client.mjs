// Host-signed flight reporting: THE contract with mupot's /api/fleet/flights endpoints, in one place.
// Source of truth: Mumega-com/mupot docs/fleet/fleet-flights.md (mupot #2504), plus the optional
// start harness/model fields, and task-status + the 409 flight_tasks_complete land refusal
// (mupot #2608). If it changes, change only this file (and its test).
//
//   POST {api}/api/fleet/flights/start | /land | /task-status   (no bearer; the host's Ed25519 key is the credential)
//   envelope: { host_agent_id, client_request_id, ts, nonce, payload, sig }   (payload = the op's JSON AS A STRING)
//   sig = Ed25519 over UTF-8 of these lines joined with "\n":
//     fleet-flight:v1, tenant, host_agent_id, op, client_request_id, ts, nonce, sha256hex(payload string as sent)
//   client_request_id = the Orca dispatch id (1-120 of A-Za-z0-9_.:-); ts within +-300s; nonce 16-128 base64url, single use.
//   start payload: { agent_id, goal (1-2000, well-formed UTF-16), title?, task_ids (1-50), harness?, model? }
//     harness? (1-64 of A-Za-z0-9_.@-, one token) and model? (1-128 of A-Za-z0-9_./@-) are the WORKER's runtime, signed
//     inside the payload; mupot records them on the flight instead of the seat's attach profile. A mupot older than
//     the release that added them answers 400 bad_request "unknown payload field: harness"; seatlink then retries the start once without them.
//     agent_id is a hint: mupot needs a live seat_event_grants row for (this host, agent) and takes squad/project from it.
//     201 new / 200 replay: { ok, flight:{ id, status, live, ... } }; live:false = HELD by clearance.
//   land payload:  { flight_id, outcome: "succeeded"|"failed", evidence_refs?, summary? }  -> 200 { ok, flight_id, status }
//     409 with a governed refusal code (+task_ids, next_step) = worker done, task gates not: PENDING, flight untouched.
//     409 flight_tasks_complete (mupot #2608) answers `outcome: failed` when every task already passes the
//     governed land's task gate: returned as { tasksComplete: true }, and the reporter lands succeeded instead.
//   task-status payload (seatlink 0.2.4, mupot #2608): exactly { flight_id, task_id } for a flight THIS host started,
//     client_request_id "<dispatch id>:status". Read-only. 200 (no-store) = exactly these eight keys:
//     { ok, flight_id, task_id, flight_status, flight_cancelled, task_status, latest_verdict, complete }.
//     The answer is trusted only if it echoes the requested ids and every field is in the documented vocabulary
//     (parseTaskStatusAnswer); anything else is bad_response. 404 flight_not_found (one body for every "may not read"),
//     403 not_granted, 503 grant_check_unavailable / status_unavailable are errors like start/land's.
//   handback payload (optional, off by default; see handbackFlightTask below): exactly
//     { flight_id, task_id, pr_url, result, evidence_refs? } for a flight THIS host started, client_request_id
//     "handback:" + sha256hex(<the flight's own client_request_id, i.e. its dispatch id>) (always 73 chars).
//     200 = { ok, idempotent_replay, flight_id, task_id, task_status: "review", submission_id, pr_repo, pr_number },
//     trusted only if it echoes the requested ids (parseHandbackAnswer). The same payload replayed under a fresh
//     nonce answers 200 idempotent_replay:true. Transient (fresh nonce, bounded retry) is bound to the documented
//     HTTP status, never to the code alone: `replay` only on 409; any 5xx (503 handback_pr_unverified /
//     grant_check_unavailable included); a timeout or a network error. Every other answer, including ANY 404
//     (not_available, flight_not_found, or no route at all on an older server) and any other 4xx even when its
//     body names a transient code (403 handback_not_enabled, 409 handback_already_used / task_not_in_progress,
//     a 404 or 400 saying "replay"), is final: the caller falls back.
//   Errors: 409 replay / 503 agent_check_unavailable / grant_check_unavailable are transient (fresh nonce, retry);
//     other 4xx are final refusals; a 404 with no JSON code is "endpoint not deployed" (retry; never for handback).
//
// Landing never changes task status and is unmetered only by stored policy; seatlink sends neither.

import crypto from "node:crypto";

export const FLIGHT_SIG_DOMAIN = "fleet-flight:v1";
export const FLIGHT_OPS = ["start", "land", "task-status", "handback"];

// The task-status vocabulary, as mupot documents it (docs/fleet/fleet-flights.md "task-status"). A value outside it is
// never guessed at: the whole answer is bad_response.
export const FLIGHT_STATUSES = new Set(["preflight", "held", "running", "waiting", "sleeping", "landed", "failed"]);
export const TASK_STATUSES = new Set(["open", "in_progress", "blocked", "done", "review", "approved", "rejected"]);
const VERDICTS = new Set(["approved", "rejected"]);
// A trusted task-status answer, or null. It must echo exactly the flight and task asked about.
export function parseTaskStatusAnswer(data, { flight_id, task_id }) {
  if (!data || typeof data !== "object" || data.ok !== true) return null;
  if (data.flight_id !== flight_id || data.task_id !== task_id) return null;
  if (!FLIGHT_STATUSES.has(data.flight_status) || typeof data.flight_cancelled !== "boolean") return null;
  if (!TASK_STATUSES.has(data.task_status) || typeof data.complete !== "boolean") return null;
  if (data.latest_verdict !== null && !VERDICTS.has(data.latest_verdict)) return null;
  return { flight_status: data.flight_status, flight_cancelled: data.flight_cancelled, task_status: data.task_status, latest_verdict: data.latest_verdict, complete: data.complete };
}

// The handback request key: "handback:" + sha256 hex of the flight's own client_request_id (the dispatch id the
// flight was started under). Fixed length (73), so it fits the envelope's 120-char limit whatever the dispatch id.
export const HANDBACK_REQUEST_KEY_PREFIX = "handback:";
export function handbackRequestKey(flightClientRequestId) {
  return HANDBACK_REQUEST_KEY_PREFIX + crypto.createHash("sha256").update(String(flightClientRequestId), "utf8").digest("hex");
}
// The handback body, in a fixed key order, so the same inputs always sign the same bytes (the server's
// once-per-flight-and-task fence compares the payload's hash: a replay must be byte-identical).
export function handbackBody({ flight_id, task_id, pr_url, result, evidence_refs }) {
  return { flight_id, task_id, pr_url, result, ...(Array.isArray(evidence_refs) && evidence_refs.length ? { evidence_refs } : {}) };
}
// A trusted handback answer, or null. It must echo exactly the flight and task handed back.
export function parseHandbackAnswer(data, { flight_id, task_id }) {
  if (!data || typeof data !== "object" || data.ok !== true) return null;
  if (data.flight_id !== flight_id || data.task_id !== task_id || data.task_status !== "review") return null;
  if (typeof data.idempotent_replay !== "boolean" || typeof data.submission_id !== "string" || !data.submission_id) return null;
  if (typeof data.pr_repo !== "string" || !data.pr_repo || !Number.isInteger(data.pr_number) || data.pr_number < 1) return null;
  return { idempotent_replay: data.idempotent_replay, task_status: "review", submission_id: data.submission_id, pr_repo: data.pr_repo, pr_number: data.pr_number };
}
// Handback transient answers, each bound to the HTTP status the contract documents for it. A transient code name in
// the body of any other status (a 404, a 400, a 403) is not transient: that answer is final.
export function handbackRetryable(status, code) {
  if (status >= 500 && status <= 599) return true; // any 5xx, 503 handback_pr_unverified / grant_check_unavailable included
  return status === 409 && code === "replay";
}

export const GOVERNED_PENDING = new Set(["flight_tasks_incomplete", "land_requires_result_submission", "land_requires_independent_verdict", "flight_transition_conflict", "flight_task_project_conflict"]);
export const TRANSIENT_CODES = new Set(["replay", "agent_check_unavailable", "grant_check_unavailable"]);

// Strip control chars (except \n \t) and lone surrogates so mupot's well-formed-UTF-16 rule can't 400 us.
export function cleanText(t) {
  const x = String(t ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return typeof x.toWellFormed === "function" ? x.toWellFormed() : x.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

export function canonicalFlightMessage({ tenant, host_agent_id, op, client_request_id, ts, nonce, payload }) {
  const hash = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  return Buffer.from([FLIGHT_SIG_DOMAIN, tenant, host_agent_id, op, client_request_id, String(ts), nonce, hash].join("\n"));
}

// Returns { ok:true, flight_id, live? } (start, land) | { ok:true, answer } (task-status) |
// { ok:false, reason, retry, pending?, tasksComplete?, detail? }. `reason` is a short machine
// string; `detail` is mupot's human detail when it sent one (control chars stripped, at most 200 chars).
export async function callFlightEndpoint({ api, tenant, hostAgentId, key, op, clientRequestId, body, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000), timeoutMs = 10_000 }) {
  if (!FLIGHT_OPS.includes(op) || !key || !hostAgentId || !tenant) return { ok: false, reason: "not_configured", retry: false };
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(clientRequestId)) return { ok: false, reason: "bad_client_request_id", retry: false };
  const payload = JSON.stringify(body); // hashed and sent as exactly these bytes
  const ts = nowSec();
  const nonce = crypto.randomBytes(24).toString("base64url");
  const sig = crypto.sign(null, canonicalFlightMessage({ tenant, host_agent_id: hostAgentId, op, client_request_id: clientRequestId, ts, nonce, payload }), key).toString("base64url");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${api.replace(/\/$/, "")}/api/fleet/flights/${op}`, {
      method: "POST",
      signal: ac.signal,
      redirect: "manual",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ host_agent_id: hostAgentId, client_request_id: clientRequestId, ts, nonce, payload, sig }),
    });
    let data = {};
    try {
      data = JSON.parse(await res.text());
    } catch {
      // non-JSON (proxy page): treated by status below
    }
    if (res.ok && op === "task-status") {
      const answer = parseTaskStatusAnswer(data, body);
      return answer ? { ok: true, answer } : { ok: false, reason: "bad_response", retry: false };
    }
    if (res.ok && op === "handback") {
      const answer = parseHandbackAnswer(data, body);
      return answer ? { ok: true, answer } : { ok: false, reason: "bad_response", retry: false };
    }
    if (res.ok) {
      const id = op === "start" ? data?.flight?.id : data?.flight_id;
      if (typeof id === "string" && id) return { ok: true, flight_id: id, live: op === "start" ? data.flight.live !== false : undefined };
      return { ok: false, reason: "bad_response", retry: false };
    }
    const code = typeof data?.error === "string" && /^[a-z0-9_]{1,64}$/.test(data.error) ? data.error : `http_${res.status}`;
    const detail = typeof data?.detail === "string" ? cleanText(data.detail).replace(/[\n\t]/g, " ").slice(0, 200) : undefined;
    const extra = detail ? { detail } : {};
    if (op === "land" && res.status === 409 && GOVERNED_PENDING.has(code)) return { ok: false, reason: code, pending: true, retry: false, ...extra };
    if (op === "handback") return { ok: false, reason: code, retry: handbackRetryable(res.status, code), ...extra };
    if (op === "land" && res.status === 409 && code === "flight_tasks_complete") return { ok: false, reason: code, tasksComplete: true, retry: false, ...extra };
    if (op === "land" && res.status === 409 && code === "flight_not_live") {
      const flightStatus = typeof data?.flight_status === "string" && /^[a-z0-9_]{1,32}$/.test(data.flight_status)
        ? data.flight_status
        : undefined;
      const flightCancelled = data?.flight_cancelled === true;
      return {
        ok: false,
        reason: code,
        retry: false,
        ...(flightStatus ? { flight_status: flightStatus } : {}),
        ...(flightCancelled ? { flight_cancelled: true } : {}),
        ...(flightStatus === "landed" && !flightCancelled ? { alreadyLanded: true } : {}),
        ...extra,
      };
    }
    return { ok: false, reason: code, retry: res.status >= 500 || TRANSIENT_CODES.has(code) || code === "http_404", ...extra };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "network", retry: true };
  } finally {
    clearTimeout(timer);
  }
}

// Hand one task of a flight this host started back for review: one signed `handback` call. The request key is
// derived from the flight's own client_request_id; every call signs under a fresh nonce. Returns what
// callFlightEndpoint returns: { ok:true, answer } | { ok:false, reason, retry, detail? }. `call` is injectable.
export async function handbackFlightTask({ flightClientRequestId, flight_id, task_id, pr_url, result, evidence_refs, call = callFlightEndpoint, ...rest }) {
  if (typeof flightClientRequestId !== "string" || !flightClientRequestId) return { ok: false, reason: "bad_client_request_id", retry: false };
  return call({ ...rest, op: "handback", clientRequestId: handbackRequestKey(flightClientRequestId), body: handbackBody({ flight_id, task_id, pr_url, result, evidence_refs }) });
}
