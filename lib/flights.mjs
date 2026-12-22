// Orca -> mupot flight lifecycle. Orca owns who is running; mupot records it. On each tick
// (startup; then an Orca agent.status.changed event in the plugin host, or the flight_tick_ms
// timer in run-headless.mjs, which gets no events) list Orca's supervised workers and:
//   a worker newly in progress + explicit `mupot-task:<uuid>` marker(s) -> signed `start`
//   a started worker that settled                                       -> signed `land`
//   (optional, off by default) a started worker that succeeded with a PR -> signed `handback`, before the land
// No agent call is involved. Seatlink never touches task status, except through the optional handback (see
// HANDBACK_* below), which asks the server to move a task to review and never decides it. Orca has no plugin event for
// dispatch start/done, so the existing status events (or, headless, a timer) are the tick; replace when it exists.
//
// A worker is reported only if its Orca task text carries two DEDICATED lines (each line is exactly this):
//     mupot-agent:<this seat's flight_agent_id>     which seat the worker belongs to
//     mupot-task:<uuid>                             one per mupot task (1..50 distinct)
// Quoted or inline text never counts. No such lines = no flight (logged once); never guessed. A failed
// CLI read is NOT "no marker": it is retried with backoff. Only a successful read without markers is final.
//
// Backoff (start and land alike): 30s, doubling, cap 10min, retried only on later ticks (no timer).
// Final refusals (retry:false) are persisted and never resent. For land, 409 governed codes
// (flight_tasks_incomplete etc., see flights-client) are success-pending: the worker is done, the gates are not.
// Pending and retryable lands retry from saved state, even after the worker leaves worker-list.
//
// Runtime: the start payload carries the WORKER's harness/model, split from Orca's worker-list
// `agent` ("claude/claude-opus-5-5" -> harness "claude", model "claude-opus-5-5"), so mupot records what actually ran,
// not the seat's attach profile. Each half is sent only if well-formed (else omitted; never guessed or mapped).
// Deploy order: a mupot without the fields refuses them (400 bad_request, detail "unknown payload field: harness"),
// and a current one refuses a malformed value (detail "harness: ..." / "model: ..."). Either way the start is retried
// ONCE, at once, without the two fields, under the same client_request_id: a 400 is a parse refusal before any write,
// so mupot has no flight for that id and the retry is a fresh request. A flight is never lost to deploy order.

import { callFlightEndpoint, cleanText, handbackFlightTask } from "./flights-client.mjs";
import { whoamiByKey } from "./host-identity.mjs";

const TERMINAL = (outcome) => typeof outcome === "string" && outcome !== "in_progress";
// Orca's concise worker-list row carries `state` (the worker state) and shows `outcome` only when the
// projected outcome DIFFERS from it: a running row is {state:"ready", outcome:"in_progress"}, a settled
// one just {state:"succeeded"}. So the outcome is `outcome ?? state`, except that a bare state is
// trusted only when it is in_progress or one of Orca's terminal worker states. Anything else (a row
// with no projection, e.g. state "ready" alone) is unknown: no start, no land, re-read next tick.
const WORKER_TERMINAL_STATES = new Set(["succeeded", "failed", "stopped", "abandoned", "cancelled"]);
export function workerOutcome(w) {
  if (typeof w?.outcome === "string" && w.outcome) return w.outcome;
  const s = w?.state;
  return typeof s === "string" && (s === "in_progress" || WORKER_TERMINAL_STATES.has(s)) ? s : null;
}
// A bare non-success terminal state (no `outcome` field) is not final yet: Orca's state table has a
// failed -> succeeded correction (`unobserved_prompt_report`) for worker and dispatch. A land is an
// irreversible authority act, so such a state must be seen unchanged on ticks spanning at least
// FAILED_GRACE_MS before it lands; the first sighting is persisted in flights.json (`settleSeen`) so a
// restart neither resets nor skips the wait. A bare `succeeded` lands at once.
export const FAILED_GRACE_MS = 120_000;
const FAILED_GRACE_MIN_MS = 30_000;
export function clampFailedGrace(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return FAILED_GRACE_MS;
  return Math.max(n, FAILED_GRACE_MIN_MS);
}
// A bare non-success state that held past the grace is still not proof the work failed: a worker that
// ends after its report, a workspace cleanup or an Orca restart can all leave the dispatch reading
// failed. So before landing such a flight as failed, seatlink asks mupot about each of the flight's tasks
// through the host-signed task-status read (0.2.4; mupot #2608), with the host key it already signs start
// and land with: no token, no new grant. Per task (taskAnswerClass, mupot's documented precedence):
//   the flight already landed / failed / is not in the air (a lead, the watchdog) -> settle locally, send nothing;
//   complete (the governed land's own task rule)                                  -> complete;
//   in review, or done/approved still without its approving verdict             -> waiting for its gate;
//   anything else (open, in_progress, blocked, rejected)                          -> failed.
// Across the flight: every task complete -> land succeeded. Any task waiting (none failed) -> do not land;
// re-read later (30s doubling to 10min), even after the dispatch leaves worker-list. Any task failed, a read
// error, a refusal or an answer seatlink cannot trust -> land failed, as before 0.2.4 (fail closed to the old
// path, never to succeeded); mupot then refuses that failed land with 409 flight_tasks_complete if every task
// is in fact complete, and seatlink lands succeeded instead.
export const REVIEW_RECHECK_BASE_MS = 30_000;
export const REVIEW_RECHECK_CAP_MS = 600_000;
// One trusted task-status answer -> "settled" | "complete" | "wait" | "failed".
export function taskAnswerClass(a) {
  if (a.flight_status === "landed" || a.flight_status === "failed" || a.flight_status === "held" || a.flight_status === "preflight") return "settled";
  if (a.complete === true) return "complete";
  if (a.task_status === "review" || a.task_status === "done" || a.task_status === "approved") return "wait";
  return "failed";
}
export const isBareUnconfirmed = (w, outcome) => !(typeof w?.outcome === "string" && w.outcome) && TERMINAL(outcome) && outcome !== "succeeded";
// Orca's `host` is "local", a remote environment id or a server name. Only "local" (or absent) is us.
export const isLocalWorker = (w) => w?.host === undefined || w?.host === null || w?.host === "local";
// orca.listWorkers() resolves the CLI's `result` (paged: { workers, complete }); accept the raw
// {ok, result} envelope too. A refused envelope is a failed read (throws), never an empty list.
// `complete` is false when more pages exist than were read: nothing is pruned from a partial list.
export function workerRows(res) {
  let body = res;
  if (res && typeof res === "object" && "ok" in res) {
    if (res.ok !== true) throw new Error(`worker-list refused: ${res.error?.code ?? "not_ok"}`);
    body = res.result;
  }
  const rows = Array.isArray(body?.workers) ? body.workers : [];
  const complete = typeof body?.complete === "boolean" ? body.complete : !body?.nextCursor;
  return { rows, complete };
}
// Same shapes mupot enforces on the start payload (src/fleet/fleet-flights.ts HARNESS_RE, boot-self-report MODEL_RE).
const HARNESS_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9_./@-]{1,128}$/;
// Orca's worker-list `agent` is "<orca agent id>/<model>". Split at the FIRST "/" (a model may contain more).
export function workerRuntime(w) {
  const a = w?.agent;
  if (typeof a !== "string") return {};
  const i = a.indexOf("/");
  const harness = i < 0 ? a : a.slice(0, i);
  const model = i < 0 ? "" : a.slice(i + 1);
  return { ...(HARNESS_RE.test(harness) ? { harness } : {}), ...(MODEL_RE.test(model) ? { model } : {}) };
}
const RUNTIME_REFUSED = /^(unknown payload field: (harness|model)$|(harness|model):)/;
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const TASK_URL_PATH_RE = new RegExp(`^/(?:api/)?tasks/(${UUID})/?$`);
export const PENDING_BASE_MS = 30_000;
export const PENDING_CAP_MS = 600_000;
export const RETAIN_MS = 7 * 86_400_000; // how long settled entries stay in flights.json
// The headless runner has no agent.status events, so it ticks on a timer (`flight_tick_ms`).
export const FLIGHT_TICK_DEFAULT_MS = 20_000;
export const FLIGHT_TICK_MIN_MS = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // larger setInterval delays overflow to 1ms in Node
export function clampFlightTick(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return FLIGHT_TICK_DEFAULT_MS;
  return Math.min(Math.max(n, FLIGHT_TICK_MIN_MS), MAX_TIMER_MS);
}

// Orca-record flight reporting config (Slice 1a: default remains "legacy_markers" until flipped).
export const FLIGHT_SOURCE_LEGACY = "legacy_markers";
export const FLIGHT_SOURCE_ORCA = "orca";
export function normalizeFlightSource(v) {
  return v === FLIGHT_SOURCE_ORCA ? FLIGHT_SOURCE_ORCA : FLIGHT_SOURCE_LEGACY;
}
export const FLIGHT_MISSING_GRACE_DEFAULT_MS = 60_000;
export const FLIGHT_MISSING_GRACE_MIN_MS = 30_000;
export function clampMissingGrace(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return FLIGHT_MISSING_GRACE_DEFAULT_MS;
  return Math.max(n, FLIGHT_MISSING_GRACE_MIN_MS);
}
export const FLIGHT_ALERT_ESCALATE_DEFAULT_MS = 600_000;
export function clampAlertEscalate(v) {
  if (v === undefined || v === null || v === "") return FLIGHT_ALERT_ESCALATE_DEFAULT_MS;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return FLIGHT_ALERT_ESCALATE_DEFAULT_MS;
  return n;
}
export const FLIGHT_RETRY_ALERT_DEFAULT_MS = 300_000;
export const FLIGHT_RETRY_ALERT_MIN_MS = 60_000;
export function clampRetryAlert(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return FLIGHT_RETRY_ALERT_DEFAULT_MS;
  return Math.max(n, FLIGHT_RETRY_ALERT_MIN_MS);
}
export const FLIGHT_ORCA_READ_ALERT_DEFAULT_MS = 300_000;
export const FLIGHT_ORCA_READ_ALERT_MIN_MS = 60_000;
export function clampOrcaReadAlert(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return FLIGHT_ORCA_READ_ALERT_DEFAULT_MS;
  return Math.max(n, FLIGHT_ORCA_READ_ALERT_MIN_MS);
}

// Strict origin + UUID path extraction over Orca item `links[]`. Rejects cross-origin URLs,
// credentials (user:pass@), query strings, fragments, backslashes, whitespace, and extra path segments.
export function extractMupotTaskUrls(links, mupotApiUrl) {
  if (!Array.isArray(links) || typeof mupotApiUrl !== "string" || !mupotApiUrl) return [];
  let baseOrigin;
  try {
    const base = new URL(mupotApiUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:") return [];
    baseOrigin = base.origin;
  } catch {
    return [];
  }
  const seen = new Set();
  for (const entry of links) {
    if (!entry || typeof entry !== "object" || entry.kind !== "url" || typeof entry.ref !== "string") continue;
    const ref = entry.ref;
    if (!ref || /\s/.test(ref) || ref.includes("#") || ref.includes("?") || ref.includes("\\")) continue;
    let u;
    try {
      u = new URL(ref);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (u.origin !== baseOrigin) continue;
    if (u.username || u.password || u.search || u.hash) continue;
    const m = TASK_URL_PATH_RE.exec(u.pathname);
    if (!m) continue;
    seen.add(m[1].toLowerCase());
  }
  return [...seen];
}

// Nested helper sub-worker detection from `orca orchestration worker-show --full`.
// Top-level bot workers have depth === 1 and creatorDispatchId === null; nested sub-workers have
// creatorDispatchId != null or depth > 1.
export function isChildDispatch(workerDetail) {
  const d = workerDetail?.dispatch ?? workerDetail;
  if (!d || typeof d !== "object") return false;
  if (d.creatorDispatchId != null) return true;
  if (typeof d.depth === "number" && d.depth > 1) return true;
  return false;
}

// Handback (optional, OFF by default: top-level `"handback": true` in fleets.json turns it on). When a worker of
// a flight THIS host started settles `succeeded`, seatlink reads the worker's own final report from Orca (the
// dispatch task's `result`: subject + body, and only when it provably came from that dispatch, lib/orca.mjs
// workerReport) and, if it names exactly one GitHub pull request URL, hands each of the flight's tasks back for
// review through the host-signed `handback` op (lib/flights-client.mjs). The payload ({ pr_url, result }) is frozen
// and SAVED to flights.json before the first request is sent, so every retry, including one after a crash or a
// restart, signs the same bytes under a fresh nonce and a replay is answered idempotently. Transient answers retry
// with backoff (30s doubling, cap 10min) for at most HANDBACK_MAX_TRIES attempts per task; a final refusal, a
// missing or ambiguous PR URL, an unreadable report or an exhausted retry budget falls back to today's flow (the
// task is handed in by hand), logged once and never alerted. Once every task is settled the result text is dropped
// from flights.json. mupot's whoami may say per granted agent `handback: false`: then nothing is sent for that
// agent's flights (true, omitted, or no answer: the server decides, as before).
// Bounded before the land: one pass sends at most HANDBACK_MAX_CALLS_PER_PASS handback calls for a flight, each
// with a HANDBACK_TIMEOUT_MS timeout, so the land waits at most about HANDBACK_MAX_CALLS_PER_PASS x
// HANDBACK_TIMEOUT_MS (plus one whoami check and Orca report/metadata reads; see REFERENCE.md);
// the flight's other tasks go out on later ticks, after the land. The
// land is sent exactly as without handback.
export const HANDBACK_BASE_MS = 30_000;
export const HANDBACK_CAP_MS = 600_000;
export const HANDBACK_MAX_TRIES = 6;
export const HANDBACK_MAX_CALLS_PER_PASS = 5;
export const HANDBACK_TIMEOUT_MS = 5_000;
// How long one whoami answer (the per-agent `handback` flags) is reused for a host before it is asked again.
export const HANDBACK_WHOAMI_TTL_MS = 60_000;
// The server caps the signed payload text at 12 KiB; seatlink stays under it with room to spare.
export const HANDBACK_MAX_PAYLOAD_BYTES = 11_000;
const HANDBACK_RESULT_MAX_CHARS = 8_000;
const MAX_HANDBACK_PR_URL = 300;
// A clean left boundary (start of text, whitespace, or an opening bracket/quote/markdown mark; never a URL
// character, so a GitHub URL embedded in another URL or glued to a word never matches); an owner that starts with a
// letter or digit; a repo that is not `.`, `..` or `.git`; a PR number not followed by a word character or `-`.
const GITHUB_PR_URL_RE = /(?<=^|[\s([<{"'`*>|,;])https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!(?:\.{1,2}|\.git)\/)[A-Za-z0-9_.-]{1,100}\/pull\/[1-9][0-9]{0,9}(?![A-Za-z0-9_-])/g;
// Distinct GitHub pull request URLs in a text (a URL to a PR's sub-page counts as that PR), in first-seen order.
export function extractPrUrls(text) {
  const seen = new Map();
  for (const m of String(text ?? "").matchAll(GITHUB_PR_URL_RE)) {
    const u = m[0].replace(/\.git(?=\/pull\/)/, "");
    // Guard suffix normalization edge cases (e.g. `..git`, `...git`, `.git.git`) so stripping `.git` can never yield empty, `.`, `..`, or `.git`.
    if (/\/(?:\.{1,2}|\.git)?\/pull\//.test(u)) continue;
    if (u.length <= MAX_HANDBACK_PR_URL && !seen.has(u.toLowerCase())) seen.set(u.toLowerCase(), u);
  }
  return [...seen.values()];
}
// The worker's report -> { ok:true, pr_url, result } | { ok:false, reason }. Never guesses: no PR URL or more than
// one distinct PR URL means no handback.
export function buildHandbackDraft(report) {
  if (!report || typeof report !== "object") return { ok: false, reason: "no_report" };
  if (typeof report.outcome === "string" && report.outcome && report.outcome !== "succeeded") return { ok: false, reason: "report_not_succeeded" };
  const text = cleanText([report.subject, report.body].filter((x) => typeof x === "string" && x.trim()).join("\n\n")).trim();
  if (!text) return { ok: false, reason: "no_result" };
  const urls = extractPrUrls(text);
  if (urls.length === 0) return { ok: false, reason: "no_pr_url" };
  if (urls.length > 1) return { ok: false, reason: "ambiguous_pr_url" };
  const pr_url = urls[0];
  let result = text.slice(0, HANDBACK_RESULT_MAX_CHARS);
  const worst = (r) => Buffer.byteLength(JSON.stringify({ flight_id: "x".repeat(200), task_id: "x".repeat(200), pr_url, result: r }), "utf8");
  while (result.length > 0 && worst(result) > HANDBACK_MAX_PAYLOAD_BYTES) result = result.slice(0, Math.floor(result.length * 0.9));
  result = cleanText(result).trim(); // a cut may split a surrogate pair: keep it well-formed
  if (!result) return { ok: false, reason: "no_result" };
  return { ok: true, pr_url, result };
}

const META_KEY = "__meta";
const LEGACY_MARKER_SKIPS = new Set(["no_task_marker", "not_this_seat", "ambiguous_agent"]);
const normBotId = (b) => (typeof b === "string" && b ? b.toLowerCase() : null);

function parseTimestampMs(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string" && v) {
    const asNum = Number(v);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function findWorkItemInBot(workData, dispatchId) {
  if (!workData) return null;
  if (workData instanceof Map) return workData.get(dispatchId) ?? null;
  if (workData instanceof Set) return workData.has(dispatchId) ? { dispatchId } : null;
  const items = Array.isArray(workData) ? workData : Array.isArray(workData.items) ? workData.items : [];
  return items.find((it) => it?.dispatchId === dispatchId) ?? null;
}

function worktreeSelector(worker, workerDetail) {
  const wtId = workerDetail?.worker?.worktreeId;
  if (typeof wtId === "string" && wtId) return /^(id|folder):/.test(wtId) ? wtId : `id:${wtId}`;
  const ws = workerDetail?.projection?.workspace;
  if (typeof ws?.id === "string" && ws.id) {
    if (/^(id|folder):/.test(ws.id)) return ws.id;
    return ws.kind === "folder" ? `folder:${ws.id}` : `id:${ws.id}`;
  }
  if (typeof worker?.workspace === "string" && worker.workspace) return worker.workspace;
  return null;
}

function isRunCreatedBotWorktree(wtRes, runId) {
  if (wtRes?.botOwned !== true) return false;
  const wt = wtRes?.worktree;
  if (!wt || typeof wt !== "object") return false;
  if (wt.botOwner?.how !== "created") return false;
  if (typeof wt.botOwner?.botId !== "string" || !wt.botOwner.botId) return false;
  const wtRunId = wt.workspaceLineage?.orchestrationRunId;
  if (typeof runId !== "string" || !runId || wtRunId !== runId) return false;
  return true;
}

const isNotFoundErr = (e) => {
  const code = String(e?.code ?? "").toLowerCase();
  return code === "not_found" || code === "selector_not_found" || /(?:^|_)not_found$/.test(code);
};

const ALREADY_FINISHED_TASK_ERRORS = new Set(["flight_task_already_landed", "flight_task_already_done"]);

function parentDispatchOf(workerDetail) {
  const d = workerDetail?.dispatch ?? workerDetail;
  if (!d || typeof d !== "object") return null;
  if (typeof d.followUpOf === "string" && d.followUpOf) return d.followUpOf;
  if (typeof d.retryOfDispatchId === "string" && d.retryOfDispatchId) return d.retryOfDispatchId;
  if (typeof workerDetail?.followUpOf === "string" && workerDetail.followUpOf) return workerDetail.followUpOf;
  if (typeof workerDetail?.retryOfDispatchId === "string" && workerDetail.retryOfDispatchId) return workerDetail.retryOfDispatchId;
  return null;
}

// Walk followUpOf / retryOfDispatchId pointers from `dispatchId` back to the root dispatch.
// Returns `[dispatchId, parent1, ..., root]`, bounded and cycle-safe. Not-found on an ancestor
// stops the walk cleanly while keeping that ancestor ID in the lineage for item lookup; transient
// Orca read errors are rethrown so the caller backs off instead of falsely alerting.
export async function resolveDispatchLineage({ dispatchId, workerDetail = null, workerShow = null, maxHops = 16 } = {}) {
  if (typeof dispatchId !== "string" || !dispatchId) return [];
  const lineage = [dispatchId];
  const seen = new Set([dispatchId]);
  let cur = workerDetail ?? null;
  if (!cur && typeof workerShow === "function") {
    try {
      cur = await workerShow(dispatchId, { full: true });
    } catch (e) {
      if (isNotFoundErr(e)) return lineage;
      throw e;
    }
  }
  for (let hop = 0; hop < maxHops; hop++) {
    const parent = parentDispatchOf(cur);
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    lineage.push(parent);
    if (typeof workerShow !== "function") break;
    try {
      cur = await workerShow(parent, { full: true });
    } catch (e) {
      if (isNotFoundErr(e)) break;
      throw e;
    }
  }
  return lineage;
}

// Inspect ancestor dispatches in `lineage.slice(1)` for an existing live or landed-succeeded flight.
// A failed/cancelled landed flight does NOT cover the task (retries/follow-ups may fly again).
export function lineageFlightCoverage(flights, lineage, scope = null) {
  const ancestors = [];
  const coveredTaskIds = new Set();
  if (!flights || typeof flights !== "object" || !Array.isArray(lineage) || lineage.length < 2) {
    return { ancestors, coveredTaskIds };
  }
  for (const ancId of lineage.slice(1)) {
    const anc = flights[ancId];
    if (!anc || typeof anc.flight_id !== "string" || !anc.flight_id) continue;
    if (anc.skipped === "held" || anc.landed === "refused") continue;
    // Scope is used only for the new mixed covered/finished refusal path. Preserve legacy coverage.
    if (scope && (normBotId(anc.bot_id) !== scope.bot_id || anc.agent_id !== scope.agent_id
      || anc.host_agent_id !== scope.host_agent_id || (anc.enrollment_gen ?? 1) !== scope.enrollment_gen
      || anc.outcome === "failed" || anc.settled === "failed" || anc.settled === "cancelled" || anc.landed === "failed")) continue;
    const isFailedLand = anc.landed === true && (anc.outcome === "failed" || anc.settled === "failed" || anc.settled === "cancelled");
    if (isFailedLand) continue;
    const taskIds = Array.isArray(anc.task_ids) ? anc.task_ids.filter((t) => typeof t === "string" && t).map((t) => t.toLowerCase()) : [];
    for (const tid of taskIds) coveredTaskIds.add(tid);
    ancestors.push({ dispatchId: ancId, flight_id: anc.flight_id, landed: anc.landed === true, task_ids: taskIds });
  }
  return { ancestors, coveredTaskIds };
}

// Resolve the owning Orca bot_id for a local dispatch.
// Primary: `bot work list` across managed bots (`botWorkByBot`), including ancestor dispatches in
// `followUpOf` / `retryOfDispatchId` lineage if the reopened dispatch is not listed directly.
// Secondary: run-created `worktree.botOwner.botId` verified against `workerDetail.dispatch.runId`.
// Cross-checks both when available and fails closed with `{ status: "conflict", ... }` on mismatch.
export async function resolveDispatchOwner({ dispatchId, worker, botWorkByBot, showWorktree, workerShow, workerDetail: givenDetail } = {}) {
  const findPrimaryMatches = (candId) => {
    const hits = [];
    if (!botWorkByBot || !candId) return hits;
    const entries = botWorkByBot instanceof Map ? botWorkByBot.entries() : Object.entries(botWorkByBot);
    for (const [rawBotId, workData] of entries) {
      const botId = normBotId(rawBotId);
      if (!botId) continue;
      const hit = findWorkItemInBot(workData, candId);
      if (hit) hits.push({ botId, workItem: hit });
    }
    return hits;
  };
  let primaryBots = findPrimaryMatches(dispatchId);
  let workerDetail = givenDetail ?? null;
  if (!workerDetail && typeof workerShow === "function") {
    workerDetail = await workerShow(dispatchId, { full: true });
  }
  let lineage = null;
  if (primaryBots.length === 0 && parentDispatchOf(workerDetail)) {
    lineage = await resolveDispatchLineage({ dispatchId, workerDetail, workerShow });
    for (const ancId of lineage.slice(1)) {
      const hits = findPrimaryMatches(ancId);
      if (hits.length > 0) {
        primaryBots = hits;
        break;
      }
    }
  }
  if (primaryBots.length > 1) {
    return { status: "conflict", reason: "multiple_bot_work_owners", botIds: primaryBots.map((x) => x.botId), workerDetail, worktree: null, ...(lineage ? { lineage } : {}) };
  }
  const runId = workerDetail?.dispatch?.runId ?? workerDetail?.runId ?? worker?.runId ?? null;
  const selector = worktreeSelector(worker, workerDetail);

  if (primaryBots.length === 1) {
    const { botId, workItem } = primaryBots[0];
    let wtRes = null;
    if (selector && typeof showWorktree === "function") {
      try {
        wtRes = await showWorktree(selector);
      } catch (e) {
        if (!isNotFoundErr(e)) throw e;
      }
      if (wtRes && isRunCreatedBotWorktree(wtRes, runId)) {
        const wtBotId = normBotId(wtRes.worktree.botOwner.botId);
        if (wtBotId && wtBotId !== botId) {
          return { status: "conflict", reason: "bot_work_worktree_mismatch", botIds: [botId, wtBotId], workerDetail, worktree: wtRes, ...(lineage ? { lineage } : {}) };
        }
      }
    }
    return { status: "owned", botId, source: "bot_work", workItem, workerDetail, worktree: wtRes, ...(lineage ? { lineage } : {}) };
  }

  if (!selector || typeof showWorktree !== "function") {
    return { status: "unowned", workerDetail, worktree: null, ...(lineage ? { lineage } : {}) };
  }
  let wtRes;
  try {
    wtRes = await showWorktree(selector);
  } catch (e) {
    if (isNotFoundErr(e)) return { status: "unowned", workerDetail, worktree: null, ...(lineage ? { lineage } : {}) };
    throw e;
  }
  if (isRunCreatedBotWorktree(wtRes, runId)) {
    const wtBotId = normBotId(wtRes.worktree.botOwner.botId);
    if (wtBotId) {
      return { status: "owned", botId: wtBotId, source: "worktree", workerDetail, worktree: wtRes, ...(lineage ? { lineage } : {}) };
    }
  }
  return { status: "unowned", workerDetail, worktree: wtRes, ...(lineage ? { lineage } : {}) };
}

// Returns { agent: string|null, ambiguous: boolean, taskIds: string[] } from dedicated whole lines only.
// Not counted: lines inside a ``` / ~~~ fence, 4-space or tab indented lines, and anything with NBSP or other
// non-ASCII padding (only plain spaces/tabs may surround the marker). Two different mupot-agent values = ambiguous.
export function parseMarkers(text) {
  const taskIds = new Set();
  const agents = new Set();
  let fence = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (f) {
      // CommonMark: a closing fence uses the same char, is at least as long as the opener, and has no info string.
      if (!fence) fence = { ch: f[1][0], len: f[1].length };
      else if (f[1][0] === fence.ch && f[1].length >= fence.len && f[2].trim() === "") fence = null;
      continue;
    }
    if (fence || /^( {4}|\t)/.test(line)) continue;
    const t = line.match(new RegExp(`^[ \\t]*mupot-task:(${UUID})[ \\t]*$`));
    if (t) taskIds.add(t[1].toLowerCase());
    const a = line.match(/^[ \t]*mupot-agent:([A-Za-z0-9][A-Za-z0-9_.-]{0,127})[ \t]*$/);
    if (a) agents.add(a[1]);
  }
  return { agent: agents.size > 1 ? null : ([...agents][0] ?? null), ambiguous: agents.size > 1, taskIds: [...taskIds].slice(0, 50) };
}
export const taskMarkers = (text) => parseMarkers(text).taskIds;
export function landOutcome(outcome) {
  // mupot knows only succeeded|failed; a cancelled or stopped worker lands as failed.
  return outcome === "succeeded" ? "succeeded" : "failed";
}
const backoff = (known, now) => {
  known.tries = (known.tries ?? 0) + 1;
  known.nextAt = now() + Math.min(PENDING_BASE_MS * 2 ** (known.tries - 1), PENDING_CAP_MS);
};

const sanitizeToken = (v, max = 120) => cleanText(String(v ?? "")).replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
const MAX_ALERT_BODY_CHARS = 1_500;
export const MAX_BOT_MAIL_RETRIES = 5;
const IMMEDIATE_ESCALATE_REASONS = new Set([
  "flight_held",
  "flight_start_refused",
  "flight_land_refused",
  "ownership_conflict",
  "settled_without_flight",
  "flight_start_retry_exhausted",
  "too_many_task_links",
]);
const SELF_HEALING_REASONS = ["missing_item_link", "missing_mupot_task", "flight_start_retry_exhausted"];

function formatAlertMessages({ dispatchId, reason, botId, agentId, repo, itemNumbers = [], flightId, code, apiOrigin }) {
  const d = sanitizeToken(dispatchId, 80);
  const r = sanitizeToken(reason, 64);
  if (reason === "followup_handback_required") {
    const ids = String(code ?? "").split(",").filter(t => new RegExp(`^${UUID}$`, "i").test(t));
    const tasks = ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` and ${ids.length - 5} more` : "");
    return {
      subject: `Seatlink flight alert: ${d} (${r})`,
      body: `Action: Hand in this correction round with task_submit_result.\nWorker: ${d}\nTasks: ${tasks}`,
      operatorText: "",
    };
  }
  const b = botId ? sanitizeToken(botId, 64) : null;
  const a = agentId ? sanitizeToken(agentId, 64) : null;
  const w = repo ? sanitizeToken(repo, 120) : null;
  const f = flightId ? sanitizeToken(flightId, 80) : null;
  const c = code ? sanitizeToken(code, 64) : null;
  const origin = apiOrigin ? sanitizeToken(apiOrigin, 120) : "https://mupot.example.com";
  const nums = (Array.isArray(itemNumbers) ? itemNumbers : []).map((n) => Number(n)).filter(Number.isFinite).slice(0, 5);
  const firstNum = nums[0];

  let action;
  if (reason === "missing_item_link") {
    action = `Link dispatch ${d} to an Orca item owned by your bot with a canonical mupot task URL (orca bot item link <item> ${origin}/tasks/<uuid>), or notify your owner if this worker cannot carry a flight.`;
  } else if (reason === "missing_mupot_task") {
    const itemRef = firstNum != null ? String(firstNum) : "<item>";
    action = `Link the mupot task URL to Orca item #${itemRef} with: orca bot item link ${itemRef} ${origin}/tasks/<uuid>, or notify your owner if this worker cannot carry a flight.`;
  } else if (reason === "settled_without_flight") {
    action = `Worker settled before any mupot flight started. Link the mupot task URL on the Orca item when starting workers, and notify your owner.`;
  } else if (reason === "flight_held") {
    action = `Mupot clearance held flight ${f ?? "(unknown)"} (likely overlapping task_id with another live flight). Check live flights for this task and notify your owner.`;
  } else if (reason === "flight_start_refused") {
    action = `Mupot permanently refused starting the flight${c ? ` (${c})` : ""}. Check grant/task validity and notify your owner.`;
  } else if (reason === "flight_start_retry_exhausted") {
    action = `Mupot flight start has failed repeatedly${c ? ` (${c})` : ""}. Retries continue automatically; check mupot reachability or notify your owner.`;
  } else if (reason === "flight_land_refused") {
    action = `Mupot permanently refused landing flight ${f ?? "(unknown)"}${c ? ` (${c})` : ""}. Inspect the flight in mupot and notify your owner.`;
  } else if (reason === "ownership_conflict") {
    action = `Orca ownership records disagreed for dispatch ${d}${c ? ` (${c})` : ""}. No flight was started; notify your owner.`;
  } else if (reason === "too_many_task_links") {
    action = `Orca item links exceed the 50-task limit per flight. Reduce linked task URLs to at most 50 and notify your owner.`;
  } else {
    action = `Flight reporting encountered ${r} for dispatch ${d}. Notify your owner.`;
  }

  const subject = sanitizeToken(`Seatlink flight alert: ${d} (${r})`, 200);
  const lines = [`Dispatch: ${d}`, `Reason: ${r}`];
  if (w) lines.push(`Workspace: ${w}`);
  if (nums.length) lines.push(`Orca item: ${nums.map((n) => `#${n}`).join(", ")}`);
  if (f) lines.push(`Flight: ${f}`);
  if (c) lines.push(`Code: ${c}`);
  lines.push(`Action: ${action}`);
  const body = cleanText(lines.join("\n")).slice(0, MAX_ALERT_BODY_CHARS);

  const opParts = [`flight ${r}: dispatch=${d}`];
  if (b) opParts.push(`bot=${b}`);
  if (a) opParts.push(`agent=${a}`);
  if (w) opParts.push(`workspace=${w}`);
  if (nums.length) opParts.push(`item=#${nums.join(",#")}`);
  if (f) opParts.push(`flight=${f}`);
  if (c) opParts.push(`code=${c}`);
  const operatorText = sanitizeToken(opParts.join(" "), 500);

  return { subject, body, operatorText };
}

function resolveWorkerRuntime(w, workerDetail) {
  const fromRow = workerRuntime(w);
  if (Object.keys(fromRow).length) return fromRow;
  const eff = workerDetail?.worker?.startOptions?.launch?.effective;
  if (!eff || typeof eff !== "object") return {};
  const harness = typeof eff.agent === "string" && HARNESS_RE.test(eff.agent) ? eff.agent : null;
  const model = typeof eff.model === "string" && MODEL_RE.test(eff.model) ? eff.model : null;
  return { ...(harness ? { harness } : {}), ...(model ? { model } : {}) };
}

async function fetchOwnedBotItems(orca, botId, dispatchIds, maxPages = 5) {
  const wantBotId = normBotId(botId);
  const candidates = Array.isArray(dispatchIds)
    ? [...new Set(dispatchIds.filter((x) => typeof x === "string" && x))]
    : (typeof dispatchIds === "string" && dispatchIds ? [dispatchIds] : []);
  for (const candId of candidates) {
    const owned = [];
    let cursor = null;
    let complete = false;
    for (let page = 0; page < maxPages; page++) {
      const r = await orca.listBotItems(botId, { all: true, link: `dispatch:${candId}`, ...(cursor ? { cursor } : {}) });
      const items = Array.isArray(r?.items) ? r.items : [];
      for (const item of items) {
        if (normBotId(item?.owner?.botId) === wantBotId) owned.push(item);
      }
      const next = r?.nextCursor;
      if (typeof next !== "string" || !next) {
        complete = true;
        break;
      }
      if (next === cursor) {
        complete = false;
        break;
      }
      cursor = next;
    }
    if (!complete) return { items: [], complete: false, matchedDispatchId: null };
    if (owned.length > 0) return { items: owned, complete: true, matchedDispatchId: candId };
  }
  return { items: [], complete: true, matchedDispatchId: null };
}

// `fence` is the serve-lock check (lib/serve-lock.mjs verify; always true without the opt-in lock).
// It runs before every Mupot call, Orca alert mail, operator alert, and flights.json write: a tick
// that outlives its lock ends there, so it can neither duplicate a request nor overwrite the next
// server's flight state.
export function makeFlightReporter({
  orca,
  api,
  tenant,
  hostAgentId,
  key,
  agentId,
  flightSource: rawFlightSource = FLIGHT_SOURCE_LEGACY,
  targetsForBot = null,
  hostCredentialsFor = null,
  legacyTargets = [],
  alerter = null,
  allowLegacyTaskMarkers = false,
  missingGraceMs = FLIGHT_MISSING_GRACE_DEFAULT_MS,
  alertEscalateMs = FLIGHT_ALERT_ESCALATE_DEFAULT_MS,
  retryAlertMs = FLIGHT_RETRY_ALERT_DEFAULT_MS,
  orcaReadAlertMs = FLIGHT_ORCA_READ_ALERT_DEFAULT_MS,
  store: rawStore,
  log = () => {},
  fetchImpl,
  minGapMs = 5_000,
  failedGraceMs = FAILED_GRACE_MS,
  now = Date.now,
  call: rawCall = callFlightEndpoint,
  fence = () => true,
  handback = false,
  handbackMaxTries = HANDBACK_MAX_TRIES,
  handbackMaxCallsPerPass = HANDBACK_MAX_CALLS_PER_PASS,
  handbackTimeoutMs = HANDBACK_TIMEOUT_MS,
  // (creds, agentId) -> true | false | null: mupot's per-agent `handback` flag from whoami. Injectable for tests.
  handbackGrant = null,
}) {
  const handbackOn = handback === true;
  const flightSource = normalizeFlightSource(rawFlightSource);
  const orcaMode = flightSource === FLIGHT_SOURCE_ORCA;
  const resolveTargets = () => {
    const raw = typeof targetsForBot === "function"
      ? (targetsForBot() ?? new Map())
      : targetsForBot instanceof Map
        ? targetsForBot
        : new Map();
    const out = new Map();
    for (const [k, v] of raw.entries()) {
      const nk = normBotId(k);
      if (nk) out.set(nk, v);
    }
    return out;
  };
  const effectiveLegacyTargets = Array.isArray(legacyTargets) && legacyTargets.length > 0
    ? legacyTargets
    : (!orcaMode && agentId ? [{ agentId, api, tenant, hostAgentId, key }] : []);
  const fenced = () => new Error("serve lock no longer verified; tick stopped, nothing sent or saved");
  const store = {
    load: () => rawStore.load(),
    save: (v) => {
      if (!fence()) throw fenced();
      rawStore.save(v);
    },
  };
  const call = async (args) => {
    if (!fence()) throw fenced();
    return rawCall(args);
  };
  const raiseOperatorAlert = (keyStr, text) => {
    if (!fence()) throw fenced();
    alerter?.alert?.(keyStr, text);
  };
  const clearDispatchAlerts = (dispatchId, entry = null) => {
    for (const r of SELF_HEALING_REASONS) {
      alerter?.clear?.(`flights:${r}:${dispatchId}`);
      if (entry?.alerts?.[r]) delete entry.alerts[r].botNextAt;
    }
  };

  let running = false;
  let last = 0;
  let orcaReadFailSince = null;
  let activeFlights = null;
  let activeBotGen = null;
  let activeTargetGen = null;
  const lastTargetGen = new Map(); // botId -> last seen live target.enrollmentGen in this process
  const unknownWarned = new Map(); // dispatch -> state already logged as an unreadable outcome
  const legacyMarkerWarned = new Set(); // dispatch -> one-time deprecation warning emitted
  const base = { api, tenant, hostAgentId, key, fetchImpl };

  const currentGenFor = (botId) => {
    const nk = normBotId(botId);
    if (!nk) return 1;
    const g = activeBotGen?.[nk];
    return typeof g === "number" && Number.isInteger(g) && g >= 1 ? g : 1;
  };
  const getLiveTarget = (botId, expectedAgentId = null, expectedGen = null) => {
    const nk = normBotId(botId);
    if (!nk) return null;
    const t = resolveTargets().get(nk) ?? null;
    if (!t) return null;
    if (expectedAgentId && t.agentId !== expectedAgentId) return null;
    if (expectedGen != null && currentGenFor(nk) !== expectedGen) return null;
    if (activeTargetGen?.has(nk) && t.enrollmentGen !== activeTargetGen.get(nk)) return null;
    return t;
  };
  const isBotEnrollmentLive = (botId, expectedGen = null) => Boolean(getLiveTarget(botId, null, expectedGen));

  const credsFor = (known, targets) => {
    if (!orcaMode) {
      if (known?.host_agent_id) {
        if (typeof hostCredentialsFor === "function") {
          const h = hostCredentialsFor(known.host_agent_id);
          if (h) return { api: h.api, tenant: h.tenant, hostAgentId: h.hostAgentId, key: h.key, fetchImpl };
        }
        const lt = effectiveLegacyTargets.find((t) => t.hostAgentId === known.host_agent_id);
        if (lt) return { api: lt.api ?? api, tenant: lt.tenant ?? tenant, hostAgentId: lt.hostAgentId, key: lt.key, fetchImpl };
      }
      return base;
    }
    const knownBotId = normBotId(known?.bot_id);
    if (knownBotId) {
      const t = targets.get(knownBotId);
      if (t) return { api: t.api, tenant: t.tenant, hostAgentId: t.hostAgentId, key: t.key, fetchImpl };
    }
    if (known?.host_agent_id) {
      if (typeof hostCredentialsFor === "function") {
        const h = hostCredentialsFor(known.host_agent_id);
        if (h) return { api: h.api, tenant: h.tenant, hostAgentId: h.hostAgentId, key: h.key, fetchImpl };
      }
      for (const t of targets.values()) {
        if (t.hostAgentId === known.host_agent_id) {
          return { api: t.api, tenant: t.tenant, hostAgentId: t.hostAgentId, key: t.key, fetchImpl };
        }
      }
      const lt = effectiveLegacyTargets.find((t) => t.hostAgentId === known.host_agent_id);
      if (lt) return { api: lt.api ?? api, tenant: lt.tenant ?? tenant, hostAgentId: lt.hostAgentId, key: lt.key, fetchImpl };
    }
    if ((!known?.host_agent_id || known.host_agent_id === hostAgentId) && api && tenant && hostAgentId && key) return base;
    return null;
  };

  const apiOriginOf = (urlStr) => {
    try { return new URL(urlStr).origin; } catch { return null; }
  };

  // Deliver Layer 1 (orca.sendBotMail) and Layer 2 (alerter.alert) with durable flights.json dedupe.
  // Tracks per-recipient delivery so multi-bot conflicts only retry failed recipients, and revalidates
  // live enrollment right before sending any effect.
  const deliverAlert = async ({
    id,
    entry,
    reason,
    botIds = [],
    agentId: alertAgentId = null,
    repo = null,
    itemNumbers = [],
    flightId = null,
    code = null,
    apiUrl = null,
    immediateEscalate = IMMEDIATE_ESCALATE_REASONS.has(reason),
    requireEnrolled = !["flight_land_refused", "flight_held", "flight_start_refused"].includes(reason),
  }) => {
    if (!orcaMode) return;
    const recipientBots = [...new Set(botIds.map(normBotId).filter(Boolean))];
    const existingRec = entry.alerts?.[reason];
    if (requireEnrolled) {
      if (!recipientBots.some((b) => isBotEnrollmentLive(b, existingRec?.botEnrollmentGen?.[b] ?? entry?.enrollment_gen ?? null))) return;
    }
    entry.alerts ??= {};
    const rec = (entry.alerts[reason] ??= { botSentAt: null, botMessageId: null, escalatedAt: null });
    const effectiveCode = code ?? rec.code ?? null;
    if (effectiveCode != null) rec.code = effectiveCode;
    rec.botEnrollmentGen ??= {};
    for (const b of recipientBots) {
      if (rec.botEnrollmentGen[b] == null) rec.botEnrollmentGen[b] = currentGenFor(b);
    }
    const msg = formatAlertMessages({
      dispatchId: id,
      reason,
      botId: recipientBots[0] ?? normBotId(entry.bot_id) ?? null,
      agentId: alertAgentId ?? entry.agent_id ?? null,
      repo: repo ?? entry.repo ?? null,
      itemNumbers: itemNumbers.length ? itemNumbers : (entry.itemNumbers ?? []),
      flightId: flightId ?? entry.flight_id ?? null,
      code: effectiveCode,
      apiOrigin: apiOriginOf(apiUrl ?? api),
    });
    let botMailFailed = false;
    const sentByBot = rec.botSentByBot && typeof rec.botSentByBot === "object" && !Array.isArray(rec.botSentByBot)
      ? rec.botSentByBot
      : null;
    const pendingBots = recipientBots.filter((b) => !sentByBot?.[b]);
    if (
      rec.botSentAt == null
      && pendingBots.length > 0
      && (rec.botTries ?? 0) < MAX_BOT_MAIL_RETRIES
      && (rec.botNextAt == null || now() >= rec.botNextAt)
    ) {
      if (typeof orca.sendBotMail !== "function") {
        botMailFailed = true;
      } else {
        let anyAccepted = false;
        let lastMessageId = rec.botMessageId ?? null;
        for (const botId of pendingBots) {
          if (!isBotEnrollmentLive(botId, rec.botEnrollmentGen?.[botId])) continue; // seat revoked or re-enrolled mid-tick: stop queued handoff mail
          if (!fence()) throw fenced();
          try {
            const res = await orca.sendBotMail({ botId, type: "handoff", subject: msg.subject, body: msg.body });
            if (res?.accepted === true) {
              rec.botSentByBot ??= {};
              rec.botSentByBot[botId] = { sentAt: now(), messageId: res.messageId ?? null };
              anyAccepted = true;
              if (res.messageId) lastMessageId = res.messageId;
            } else {
              botMailFailed = true;
            }
          } catch (e) {
            if (!fence()) throw e;
            botMailFailed = true;
            log(`flight alert mail for ${id} (${reason}) to bot ${botId} failed: ${sanitizeToken(e?.message ?? "error", 120)}`);
          }
        }
        const remainingActive = recipientBots.filter((b) => isBotEnrollmentLive(b, rec.botEnrollmentGen?.[b]) && !rec.botSentByBot?.[b]);
        if (remainingActive.length === 0 && !botMailFailed) {
          if (anyAccepted || (rec.botSentByBot && Object.keys(rec.botSentByBot).length > 0)) {
            rec.botSentAt = now();
            rec.botMessageId = lastMessageId;
          }
          delete rec.botTries;
          delete rec.botNextAt;
        } else if (botMailFailed) {
          if (lastMessageId != null) rec.botMessageId = lastMessageId;
          rec.botTries = (rec.botTries ?? 0) + 1;
          if (rec.botTries < MAX_BOT_MAIL_RETRIES) {
            rec.botNextAt = now() + Math.min(PENDING_BASE_MS * 2 ** (rec.botTries - 1), PENDING_CAP_MS);
          } else {
            delete rec.botNextAt;
          }
        } else {
          delete rec.botTries;
          delete rec.botNextAt;
        }
      }
    }
    const shouldEscalate = reason !== "followup_handback_required" && rec.escalatedAt == null && (
      immediateEscalate
      || botMailFailed
      || alertEscalateMs === 0
      || (rec.botSentAt != null && now() - rec.botSentAt >= alertEscalateMs)
    );
    if (shouldEscalate) {
      if (requireEnrolled) {
        if (!recipientBots.some((b) => isBotEnrollmentLive(b, rec.botEnrollmentGen?.[b]))) return;
      }
      raiseOperatorAlert(`flights:${reason}:${id}`, msg.operatorText);
      rec.escalatedAt = now();
    }
  };

  const land = async (id, known, out, targets, retried = false) => {
    const creds = credsFor(known, targets);
    if (!creds) {
      log(`flight ${known.flight_id} land skipped for ${id}: no host credentials available`);
      return;
    }
    const r = await call({ ...creds, op: "land", clientRequestId: `${id}:land`, body: { flight_id: known.flight_id, outcome: known.outcome } });
    if (!r.ok && r.tasksComplete && known.outcome === "failed" && !retried) {
      // mupot refuses a host's failed land over work its gates already finished: land it succeeded.
      log(`flight ${known.flight_id}: mupot refused the failed land because every task is complete (flight_tasks_complete); landing succeeded instead`);
      known.outcome = "succeeded";
      return land(id, known, out, targets, true);
    }
    if (r.ok) {
      known.landed = true;
      known.at = now();
      out.landed++;
      log(`flight ${known.flight_id} landed (${known.outcome})`);
    } else if (r.alreadyLanded || (r.reason === "flight_not_live" && r.flight_status === "landed" && r.flight_cancelled !== true)) {
      // Mupot already landed this flight (e.g., via a lead or earlier reconciliation): reconcile cleanly, no alert.
      known.landed = true;
      known.settled = "landed";
      known.at = now();
      delete known.tries;
      delete known.nextAt;
      log(`flight ${known.flight_id}: mupot already shows it landed (flight_not_live); reconciled locally`);
    } else if (r.pending || r.retry) {
      const first = known.landed !== "pending";
      known.landed = "pending"; // retried from saved state, not from worker-list
      backoff(known, now);
      if (!r.pending) out.errors++;
      if (first) log(r.pending ? `flight ${known.flight_id}: worker done, tasks not complete yet; land pending` : `flight land for ${id} failed: ${r.reason}; will retry`);
    } else {
      known.landed = "refused"; // final for this dispatch
      known.at = now();
      out.errors++;
      log(`flight ${known.flight_id} land refused: ${r.reason}`);
      if (orcaMode && known.source !== FLIGHT_SOURCE_LEGACY) {
        const knownBotId = normBotId(known.bot_id);
        const t = knownBotId ? resolveTargets().get(knownBotId) : null;
        await deliverAlert({
          id,
          entry: known,
          reason: "flight_land_refused",
          botIds: knownBotId ? [knownBotId] : [],
          agentId: known.agent_id,
          flightId: known.flight_id,
          code: r.reason,
          apiUrl: t?.api ?? creds.api,
          immediateEscalate: true,
          requireEnrolled: false,
        });
      }
    }
  };
  // The flight's task ids: saved at start; for a flight started before 0.2.3, re-read from its Orca task text
  // (only in legacy_markers mode or when allowLegacyTaskMarkers is explicitly enabled).
  const flightTaskIds = async (id, known, targets) => {
    if (Array.isArray(known.task_ids) && known.task_ids.length) return known.task_ids;
    const knownBotId = normBotId(known?.bot_id);
    const t = knownBotId ? targets.get(knownBotId) : null;
    const allowLegacy = known?.source === FLIGHT_SOURCE_LEGACY
      || (t?.allowLegacyTaskMarkers !== undefined ? t.allowLegacyTaskMarkers === true : allowLegacyTaskMarkers === true);
    if (orcaMode && !allowLegacy) return null;
    try {
      const m = parseMarkers(await orca.workerTaskText(id));
      const expectedAgent = orcaMode ? (known.agent_id ?? t?.agentId) : agentId;
      if ((orcaMode || !expectedAgent || m.agent === expectedAgent) && m.taskIds.length) return (known.task_ids = m.taskIds);
    } catch {
      // unreadable: no task ids, so the fail-safe path below
    }
    return null;
  };
  // "succeeded" | "failed" | "wait" | "settled", with the reason for the log. Each task is read through the
  // host-signed task-status door; the client checks the answer echoes this flight and task (flights-client).
  const taskVerdict = async (id, known, targets) => {
    const creds = credsFor(known, targets);
    if (!creds) return { verdict: "failed", why: "no host credentials available" };
    const ids = await flightTaskIds(id, known, targets);
    if (!ids) return { verdict: "failed", why: "its mupot task ids are unknown" };
    let wait = null;
    for (const t of ids) {
      let r;
      try {
        r = await call({ ...creds, op: "task-status", clientRequestId: `${id}:status`, body: { flight_id: known.flight_id, task_id: t } });
      } catch (e) {
        if (!fence()) throw e; // the serve lock is gone: nothing more is sent or saved
        r = { ok: false, reason: "read_threw" };
      }
      if (!r?.ok) return { verdict: "failed", why: `mupot task ${t} could not be read (${cleanText(String(r?.reason ?? "read_failed")).slice(0, 64)})` };
      const a = r.answer;
      const cls = taskAnswerClass(a);
      if (cls === "settled") return { verdict: "settled", status: a.flight_status, cancelled: a.flight_cancelled };
      if (cls === "complete") continue;
      if (cls === "wait") { wait ??= { task: t, status: a.task_status }; continue; }
      return { verdict: "failed", why: `mupot task ${t} is ${a.task_status}` };
    }
    if (wait) return { verdict: "wait", ...wait };
    return { verdict: "succeeded", why: ids.length > 1 ? "its mupot tasks are complete" : `mupot task ${ids[0]} is complete` };
  };
  // A bare non-success state held past the grace: land by the task(s), or keep waiting. Returns true when it changed `known`.
  const settleBare = async (id, known, outcome, out, targets) => {
    const wait = known.reviewWait;
    if (wait && now() < (wait.nextAt ?? 0)) return false;
    const v = await taskVerdict(id, known, targets);
    if (v.verdict === "wait") {
      const checks = (wait?.checks ?? 0) + 1;
      known.reviewWait = { since: wait?.since ?? now(), checks, nextAt: now() + Math.min(REVIEW_RECHECK_BASE_MS * 2 ** (checks - 1), REVIEW_RECHECK_CAP_MS) };
      const state = v.status === "review" ? "is in review" : `is ${v.status} without its approving verdict yet`;
      if (!wait) log(`flight ${known.flight_id}: dispatch ${id} reads ${outcome} with no outcome, but mupot task ${v.task} ${state}; not landing failed, waiting for its verdict`);
      return true;
    }
    delete known.reviewWait;
    delete known.settleSeen;
    if (v.verdict === "settled") {
      // mupot already ended the flight (a lead, the watchdog) or it is not in the air: nothing to send.
      known.landed = true;
      known.settled = v.cancelled ? "cancelled" : v.status;
      known.at = now();
      log(`flight ${known.flight_id}: mupot already shows it ${known.settled}; not landing it from here`);
      return true;
    }
    known.outcome = v.verdict;
    log(v.verdict === "succeeded"
      ? `flight ${known.flight_id}: dispatch ${id} reads ${outcome} with no outcome, but ${v.why}; landing succeeded`
      : `flight ${known.flight_id}: dispatch ${id} reads ${outcome} with no outcome and ${v.why}; landing failed`);
    await land(id, known, out, targets);
    return true;
  };
  // ── Handback (see HANDBACK_* above). Returns true when it changed `known`. ─────────────────────────────
  const handbackBackoff = (tries) => now() + Math.min(HANDBACK_BASE_MS * 2 ** (tries - 1), HANDBACK_CAP_MS);
  // A settled handback keeps its outcome and PR URL, not the result prose (it would stay in flights.json forever).
  const settleHandback = (hb) => {
    delete hb.result;
    hb.at = now();
  };
  const handbackFallback = (known, reason, taskId = null) => {
    known.handback ??= {};
    if (taskId) {
      const t = known.handback.tasks[taskId];
      t.state = "fallback";
      t.reason = reason;
      delete t.nextAt;
    } else {
      known.handback.state = "fallback";
      known.handback.reason = reason;
      delete known.handback.nextAt;
      // Tasks still pending fall back with the flight: nothing more is sent for any of them.
      for (const t of Object.values(known.handback.tasks ?? {})) {
        if (t.state === "pending") {
          t.state = "fallback";
          t.reason = reason;
          delete t.nextAt;
        }
      }
      settleHandback(known.handback);
    }
    known.handback.at = now();
    log(`flight ${known.flight_id}: handback ${taskId ? `of task ${taskId} ` : ""}not done (${sanitizeToken(reason, 80)}); the task is handed in by hand as before`);
  };
  // The mupot agent a flight is for (its grant), or null when it cannot be told.
  const flightAgentOf = (known, targets) => {
    if (typeof known?.agent_id === "string" && known.agent_id) return known.agent_id;
    const knownBotId = normBotId(known?.bot_id);
    const t = knownBotId ? targets.get(knownBotId) : null;
    if (t?.agentId) return t.agentId;
    if (!orcaMode || known?.source === FLIGHT_SOURCE_LEGACY || !knownBotId) {
      const lts = effectiveLegacyTargets.filter((x) => !known?.host_agent_id || !x.hostAgentId || x.hostAgentId === known.host_agent_id);
      if (lts.length === 1) return lts[0].agentId ?? null;
    }
    return null;
  };
  // mupot's per-agent `handback` flag (whoami `granted[].handback`), one signed whoami per host at most every
  // HANDBACK_WHOAMI_TTL_MS. false only when whoami answered and explicitly said `handback: false` for this agent;
  // true when it said true; null when it said nothing (an older mupot) or could not be asked (the server decides).
  const whoamiCache = new Map(); // `${api}|${tenant}|${hostAgentId}` -> { at, granted }
  const defaultHandbackGrant = async (creds, agent) => {
    const k = `${creds.api}|${creds.tenant}|${creds.hostAgentId}`;
    let c = whoamiCache.get(k);
    if (!c || now() - c.at >= HANDBACK_WHOAMI_TTL_MS) {
      let granted = null;
      try {
        if (!fence()) throw fenced();
        // Bounded like a handback call (HANDBACK_TIMEOUT_MS, body included): a hung whoami never holds the land.
        const f = creds.fetchImpl ?? fetchImpl ?? fetch;
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), handbackTimeoutMs);
        let r;
        try {
          r = await whoamiByKey({ api: creds.api, tenant: creds.tenant, key: creds.key, fetchImpl: (url, init) => f(url, { ...init, signal: ac.signal }) });
        } finally {
          clearTimeout(timer);
        }
        if (r?.ok && r.hostAgentId === String(creds.hostAgentId ?? "").toLowerCase()) granted = r.granted;
      } catch (e) {
        if (!fence()) throw e;
      }
      c = { at: now(), granted };
      whoamiCache.set(k, c);
    }
    const g = Array.isArray(c.granted) ? c.granted.find((x) => x.agent_id === String(agent).toLowerCase()) : null;
    return typeof g?.handback === "boolean" ? g.handback : null;
  };
  const handbackAllowedFor = async (id, known, targets, creds) => {
    const ask = typeof handbackGrant === "function" ? handbackGrant : defaultHandbackGrant;
    const checkOne = async (agentIdToCheck) => {
      try {
        return await ask(creds, agentIdToCheck);
      } catch (e) {
        if (!fence()) throw e;
        return null;
      }
    };
    let agent = flightAgentOf(known, targets);
    if (!agent && (!orcaMode || known?.source === FLIGHT_SOURCE_LEGACY || !normBotId(known?.bot_id)) && typeof orca.workerTaskText === "function") {
      try {
        const m = parseMarkers(await orca.workerTaskText(id));
        if (!m.ambiguous && m.agent) {
          agent = m.agent;
          known.agent_id = m.agent;
        }
      } catch (e) {
        if (!fence()) throw e;
      }
    }
    if (agent) return (await checkOne(agent)) !== false;
    // Pre-existing legacy record without a persisted agent_id whose agent could not be uniquely resolved:
    // check candidate agents configured on this host and fail closed if any explicitly disables handback.
    const candidates = [
      ...new Set(
        [
          ...effectiveLegacyTargets.filter((x) => !creds?.hostAgentId || !x.hostAgentId || x.hostAgentId === creds.hostAgentId).map((x) => x.agentId),
          ...(orcaMode ? [...targets.values()].filter((x) => !creds?.hostAgentId || !x.hostAgentId || x.hostAgentId === creds.hostAgentId).map((x) => x.agentId) : []),
        ].filter((a) => typeof a === "string" && a),
      ),
    ];
    for (const cand of candidates) {
      if ((await checkOne(cand)) === false) return false;
    }
    return true;
  };
  // `persist` saves flights.json; it runs once the payload is frozen and BEFORE the first handback request, so a
  // crash or restart after mupot accepted a request replays the identical bytes.
  const handbackStep = async (id, known, targets, persist) => {
    if (!handbackOn || !known?.flight_id) return false;
    let hb = known.handback;
    if (hb && hb.state !== "pending") return false; // done or fallback: final
    if (known.landed === true || known.landed === "refused") {
      if (!hb) return false;
      handbackFallback(known, "flight_settled");
      return true;
    }
    if (hb?.pr_url) {
      // Nothing due yet: no request of any kind (whoami included) on this pass.
      if (!Object.values(hb.tasks ?? {}).some((t) => t.state === "pending" && !(t.nextAt && now() < t.nextAt))) return false;
    } else if (hb?.nextAt && now() < hb.nextAt) return false;
    const creds = credsFor(known, targets);
    if (!creds) { handbackFallback(known, "no_host_credentials"); return true; }
    // mupot said this agent may not hand back: no handback request, no alert; today's hand-in.
    if (!(await handbackAllowedFor(id, known, targets, creds))) {
      handbackFallback(known, "handback_off_for_agent");
      return true;
    }
    if (!hb?.pr_url) {
      const ids = await flightTaskIds(id, known, targets);
      if (!ids) { handbackFallback(known, "no_task_ids"); return true; }
      if (typeof orca.workerReport !== "function") { handbackFallback(known, "no_report"); return true; }
      let report;
      try {
        report = await orca.workerReport(id);
      } catch (e) {
        if (!fence()) throw e;
        const tries = (hb?.tries ?? 0) + 1;
        known.handback = hb = { state: "pending", tries, nextAt: handbackBackoff(tries) };
        if (tries >= handbackMaxTries) handbackFallback(known, "report_unreadable");
        return true;
      }
      let d = buildHandbackDraft(report);
      // Report URLs always win, including ambiguity. Orca metadata only fills an absent URL.
      if (!d.ok && d.reason === "no_pr_url" && typeof orca.workerPrUrl === "function") {
        try {
          const pr = await orca.workerPrUrl(id, known.bot_id);
          if (pr && extractPrUrls(pr).length === 1) d = buildHandbackDraft({ ...report, body: `${report.body ?? ""}\n${pr}` });
        } catch {
          // Missing or unreadable structured metadata preserves the existing manual hand-in fallback.
        }
      }
      if (!d.ok) { handbackFallback(known, d.reason); return true; }
      known.handback = hb = { state: "pending", pr_url: d.pr_url, result: d.result, tasks: Object.fromEntries(ids.map((t) => [t, { state: "pending", tries: 0 }])) };
      persist(); // frozen and on disk before anything is sent
    }
    let changed = false;
    let sent = 0;
    for (const [taskId, t] of Object.entries(hb.tasks ?? {})) {
      if (t.state !== "pending" || (t.nextAt && now() < t.nextAt)) continue;
      if (sent >= handbackMaxCallsPerPass) break; // the rest go out on a later pass, after the land
      sent++;
      changed = true;
      let r;
      try {
        r = await handbackFlightTask({ ...creds, call, timeoutMs: handbackTimeoutMs, flightClientRequestId: id, flight_id: known.flight_id, task_id: taskId, pr_url: hb.pr_url, result: hb.result });
      } catch (e) {
        if (!fence()) throw e;
        r = { ok: false, reason: "call_threw", retry: true };
      }
      if (r?.ok) {
        t.state = "done";
        t.submission_id = r.answer.submission_id;
        t.idempotent_replay = r.answer.idempotent_replay;
        t.at = now();
        delete t.nextAt;
        log(`flight ${known.flight_id}: task ${taskId} handed back for review (${sanitizeToken(r.answer.pr_repo, 120)}#${r.answer.pr_number}${r.answer.idempotent_replay ? ", replay" : ""})`);
      } else if (r?.retry) {
        t.tries = (t.tries ?? 0) + 1;
        t.reason = sanitizeToken(r.reason, 64);
        if (t.tries >= handbackMaxTries) handbackFallback(known, `retry_exhausted:${t.reason}`, taskId);
        else t.nextAt = handbackBackoff(t.tries);
      } else {
        handbackFallback(known, sanitizeToken(r?.reason ?? "refused", 64), taskId);
      }
    }
    const states = Object.values(hb.tasks ?? {}).map((t) => t.state);
    if (!states.includes("pending")) {
      hb.state = states.length && states.every((x) => x === "done") ? "done" : "fallback";
      settleHandback(hb);
      changed = true;
    }
    return changed;
  };
  const recordOrcaReadResult = (hadError, detail, active) => {
    if (!orcaMode) return;
    if (hadError) {
      if (!active) return;
      if (orcaReadFailSince === null) orcaReadFailSince = now();
      if (now() - orcaReadFailSince >= orcaReadAlertMs) {
        try {
          raiseOperatorAlert(
            "flights:orca-unreadable",
            `orca_records_unreadable: Orca flight records unreadable for >=${Math.floor((now() - orcaReadFailSince) / 1000)}s (${sanitizeToken(detail ?? "read_failed", 120)})`,
          );
        } catch {
          // fenced: do not alert
        }
      }
    } else if (orcaReadFailSince !== null) {
      orcaReadFailSince = null;
      alerter?.clear?.("flights:orca-unreadable");
    }
  };
  const runLegacyStart = async (id, w, outcome, known, flights, out, { markOrcaChecked = false, persistSkip = true, verifiedBots = null } = {}) => {
    if (known && !known.flight_id && now() < (known.nextAt ?? 0)) return false; // start backoff
    if (outcome !== "in_progress" || effectiveLegacyTargets.length === 0) return false;
    const entry = known ? { ...known } : {};
    delete entry.orcaReadBlocked;
    delete entry.orcaReadError;
    delete entry.firstSeenTerminal;
    if (Array.isArray(verifiedBots)) {
      const prev = Array.isArray(entry.legacyVerifiedBots) ? entry.legacyVerifiedBots : [];
      entry.legacyVerifiedBots = [...new Set([...prev, ...verifiedBots.map(normBotId).filter(Boolean)])];
    }
    let text;
    try {
      text = await orca.workerTaskText(id);
    } catch (e) {
      backoff(entry, now);
      flights[id] = entry;
      store.save(flights);
      out.errors++;
      if (entry.tries === 1) log(`dispatch ${id}: could not read its task (${e.message}); will retry`);
      return true;
    }
    const m = parseMarkers(text);
    const lt = !m.ambiguous && m.agent ? effectiveLegacyTargets.find((t) => t.agentId === m.agent) : null;
    if (!lt || !m.taskIds.length) {
      if (!persistSkip) return false;
      const why = m.ambiguous ? "ambiguous_agent" : !lt ? "not_this_seat" : "no_task_marker";
      flights[id] = { skipped: why, ...(markOrcaChecked ? { orca_checked: true } : {}), at: now() }; // successful read: final
      store.save(flights);
      log(`dispatch ${id}: ${why}; no flight started`);
      return true;
    }
    const goal = cleanText(`Orca worker ${id} (${w.agent ?? "agent"}) task ${w.taskId ?? "-"}`).slice(0, 300);
    const plain = { agent_id: lt.agentId, goal, task_ids: m.taskIds };
    const runtime = workerRuntime(w);
    const ltCreds = { api: lt.api ?? api, tenant: lt.tenant ?? tenant, hostAgentId: lt.hostAgentId ?? hostAgentId, key: lt.key ?? key, fetchImpl };
    let r = await call({ ...ltCreds, op: "start", clientRequestId: id, body: { ...plain, ...runtime } });
    if (!r.ok && r.reason === "bad_request" && Object.keys(runtime).length && RUNTIME_REFUSED.test(r.detail ?? "")) {
      log(`flight start for ${id}: mupot refused the worker runtime (${r.detail}); retrying without harness/model`);
      r = await call({ ...ltCreds, op: "start", clientRequestId: id, body: plain });
    }
    const hid = ltCreds.hostAgentId;
    const ltBotId = normBotId(lt.botId ?? lt.bot_id);
    if (r.ok && r.live === false) {
      flights[id] = {
        flight_id: r.flight_id,
        agent_id: lt.agentId,
        ...(ltBotId ? { bot_id: ltBotId } : {}),
        ...(hid ? { host_agent_id: hid } : {}),
        ...(orcaMode ? { source: FLIGHT_SOURCE_LEGACY } : {}),
        skipped: "held",
        at: now(),
      }; // clearance held it; not in the air, so never landed
      log(`flight ${r.flight_id} for dispatch ${id} is HELD by mupot clearance; not landed from here`);
    } else if (r.ok) {
      flights[id] = {
        flight_id: r.flight_id,
        agent_id: lt.agentId,
        ...(ltBotId ? { bot_id: ltBotId } : {}),
        ...(hid ? { host_agent_id: hid } : {}),
        ...(orcaMode ? { source: FLIGHT_SOURCE_LEGACY } : {}),
        landed: false,
        task_ids: m.taskIds,
      };
      out.started++;
      log(`flight ${r.flight_id} started for dispatch ${id}`);
    } else if (r.retry) {
      backoff(entry, now);
      flights[id] = entry;
      out.errors++;
      if (entry.tries === 1) log(`flight start for ${id} failed: ${r.reason}; will retry`);
    } else {
      flights[id] = { skipped: `refused:${r.reason}`, at: now() }; // permanent refusal: never resent
      out.errors++;
      log(`flight start for ${id} refused: ${r.reason}; not retried`);
    }
    store.save(flights);
    return true;
  };
  return {
    async tick({ force = false } = {}) {
      if (running || (!force && now() - last < minGapMs)) return { skipped: true };
      running = true;
      last = now();
      const out = { started: 0, landed: 0, errors: 0 };
      const targets = orcaMode ? resolveTargets() : new Map();
      activeTargetGen = new Map();
      for (const [bId, t] of targets.entries()) {
        if (t?.enrollmentGen !== undefined) activeTargetGen.set(bId, t.enrollmentGen);
      }
      let hadOrcaReadError = false;
      let lastOrcaReadError = null;
      let hasLiveFlights = false;
      try {
        let rows, complete;
        try {
          ({ rows, complete } = workerRows(await orca.listWorkers()));
        } catch (e) {
          hadOrcaReadError = true;
          lastOrcaReadError = e?.message ?? "listWorkers_failed";
          throw e;
        }
        const flights = store.load();
        activeFlights = flights;
        hasLiveFlights = Object.entries(flights).some(([id, f]) => id !== META_KEY && f?.flight_id && !f.landed);

        // In Orca-record mode, fetch `bot work list` once per tick for each configured flight-managed bot.
        const botWorkByBot = new Map();
        let botWorkComplete = true;
        const seededBotsThisTick = new Set();
        let botEnabledAt = null;
        let dirty = false;
        const saveFlights = () => {
          store.save(flights);
          dirty = false;
        };
        const dropRevokedDispatch = (id, entry, botId) => {
          clearDispatchAlerts(id, entry);
          flights[id] = { skipped: "unmanaged_bot", bot_id: botId, at: now() };
          saveFlights();
          log(`dispatch ${id}: bot ${botId} is no longer flight-enabled; no flight started`);
        };
        const ensureMeta = () => (
          flights[META_KEY] && typeof flights[META_KEY] === "object" && !Array.isArray(flights[META_KEY])
            ? flights[META_KEY]
            : (flights[META_KEY] = {})
        );
        const ensureMetaMap = (field) => {
          const meta = ensureMeta();
          return meta[field] && typeof meta[field] === "object" && !Array.isArray(meta[field])
            ? meta[field]
            : (meta[field] = {});
        };
        if (orcaMode) {
          // Track active enrollment and persist monotonic per-bot enrollment generations across
          // remove & re-add (and restarts in between): clear watermark and bump botEnrollmentGen
          // whenever a bot leaves targets, changes enrollmentGen, or remaps agentId, so re-enabling
          // it later seeds a fresh epoch and drops stale pre-revocation dispatches/alert retries.
          const existingMeta = flights[META_KEY] && typeof flights[META_KEY] === "object" && !Array.isArray(flights[META_KEY])
            ? flights[META_KEY]
            : null;
          const existingEnabledAt = existingMeta?.botEnabledAt && typeof existingMeta.botEnabledAt === "object" && !Array.isArray(existingMeta.botEnabledAt)
            ? existingMeta.botEnabledAt
            : null;
          const existingGen = existingMeta?.botEnrollmentGen && typeof existingMeta.botEnrollmentGen === "object" && !Array.isArray(existingMeta.botEnrollmentGen)
            ? existingMeta.botEnrollmentGen
            : null;
          const existingAgent = existingMeta?.botEnrollmentAgent && typeof existingMeta.botEnrollmentAgent === "object" && !Array.isArray(existingMeta.botEnrollmentAgent)
            ? existingMeta.botEnrollmentAgent
            : null;
          if (existingGen) {
            for (const bId of Object.keys(existingGen)) {
              const nb = normBotId(bId);
              const val = existingGen[bId];
              const valid = typeof val === "number" && Number.isInteger(val) && val >= 1;
              if (!nb || !valid) {
                delete existingGen[bId];
                dirty = true;
              } else if (nb !== bId) {
                const cur = typeof existingGen[nb] === "number" && Number.isInteger(existingGen[nb]) && existingGen[nb] >= 1 ? existingGen[nb] : 0;
                existingGen[nb] = Math.max(cur, val);
                delete existingGen[bId];
                dirty = true;
              }
            }
          }
          if (existingAgent) {
            for (const bId of Object.keys(existingAgent)) {
              const nb = normBotId(bId);
              if (!nb || !targets.has(nb)) {
                delete existingAgent[bId];
                dirty = true;
              } else if (nb !== bId) {
                if (typeof existingAgent[nb] !== "string" || !existingAgent[nb]) existingAgent[nb] = existingAgent[bId];
                delete existingAgent[bId];
                dirty = true;
              }
            }
          }
          activeBotGen = existingGen;
          const bumpBotGen = (nb) => {
            const g = ensureMetaMap("botEnrollmentGen");
            const prev = typeof g[nb] === "number" && Number.isInteger(g[nb]) && g[nb] >= 1 ? g[nb] : 1;
            g[nb] = prev + 1;
            activeBotGen = g;
            dirty = true;
          };
          if (existingEnabledAt) {
            for (const bId of Object.keys(existingEnabledAt)) {
              const nb = normBotId(bId);
              if (!nb) {
                delete existingEnabledAt[bId];
                dirty = true;
                continue;
              }
              if (nb !== bId) {
                if (typeof existingEnabledAt[nb] !== "number") existingEnabledAt[nb] = existingEnabledAt[bId];
                delete existingEnabledAt[bId];
                dirty = true;
              }
              const liveT = targets.get(nb);
              const prevTargetGen = lastTargetGen.get(nb);
              const targetGenChanged = Boolean(liveT && liveT.enrollmentGen !== undefined && prevTargetGen !== undefined && liveT.enrollmentGen !== prevTargetGen);
              const prevAgent = existingAgent?.[nb];
              const agentChanged = Boolean(liveT && typeof prevAgent === "string" && prevAgent && prevAgent !== liveT.agentId);
              if (!liveT || targetGenChanged || agentChanged) {
                delete existingEnabledAt[nb];
                if (existingAgent && nb in existingAgent) delete existingAgent[nb];
                bumpBotGen(nb);
                if (!liveT) lastTargetGen.delete(nb);
                else if (liveT.enrollmentGen !== undefined) lastTargetGen.set(nb, liveT.enrollmentGen);
                dirty = true;
              } else {
                if (typeof activeBotGen?.[nb] !== "number" || !Number.isInteger(activeBotGen[nb]) || activeBotGen[nb] < 1) {
                  const g = ensureMetaMap("botEnrollmentGen");
                  g[nb] = 1;
                  activeBotGen = g;
                  dirty = true;
                }
                if (existingAgent?.[nb] !== liveT.agentId) {
                  const a = ensureMetaMap("botEnrollmentAgent");
                  a[nb] = liveT.agentId;
                  dirty = true;
                }
                if (liveT.enrollmentGen !== undefined) lastTargetGen.set(nb, liveT.enrollmentGen);
              }
            }
            botEnabledAt = existingEnabledAt;
          }
        }
        if (orcaMode && targets.size > 0) {
          if (typeof orca.listBotWork !== "function") {
            botWorkComplete = false;
            hadOrcaReadError = true;
            lastOrcaReadError = "listBotWork_unavailable";
            out.errors++;
          } else {
            for (const botId of targets.keys()) {
              try {
                botWorkByBot.set(botId, await orca.listBotWork(botId));
              } catch (e) {
                botWorkComplete = false;
                hadOrcaReadError = true;
                lastOrcaReadError = e?.message ?? "listBotWork_failed";
                out.errors++;
                log(`flight tick: could not list bot work for ${botId} (${e.message})`);
              }
            }
          }
          // Per-bot activation watermark in flights.json (`__meta.botEnabledAt[botId]`):
          // seeded on the first complete tick where all managed bots' `bot work list` are read so
          // preexisting settled dispatches never trigger a startup storm or ~1000 secondary CLI probes.
          if (botWorkComplete) {
            botEnabledAt = ensureMetaMap("botEnabledAt");
            const genMap = ensureMetaMap("botEnrollmentGen");
            const agentMap = ensureMetaMap("botEnrollmentAgent");
            activeBotGen = genMap;
            for (const [botId, t] of targets.entries()) {
              if (!botWorkByBot.has(botId) || !getLiveTarget(botId, t.agentId)) continue;
              if (typeof botEnabledAt[botId] !== "number") {
                botEnabledAt[botId] = now();
                if (typeof genMap[botId] !== "number" || !Number.isInteger(genMap[botId]) || genMap[botId] < 1) {
                  genMap[botId] = 1;
                }
                agentMap[botId] = t.agentId;
                seededBotsThisTick.add(botId);
                dirty = true;
              }
              if (t?.enrollmentGen !== undefined) lastTargetGen.set(botId, t.enrollmentGen);
            }
          }
        }

        // Only new covered records persist this existing outcome field while running. Old records
        // without that observation are handled silently; saved alert intents replay independently.
        const observedCoveredRunning = new Set(Object.entries(flights)
          .filter(([, k]) => k?.parent_dispatch_id && Array.isArray(k.covered_task_ids) && k.outcome === "in_progress")
          .map(([id]) => id));
        const queueFollowupReminder = (id, known, w) => {
          if (!handbackOn || !orcaMode || workerOutcome(w) !== "succeeded" || !observedCoveredRunning.has(id)
            || (known.skipped && !known.skipped.startsWith("lineage_flight_")) || known.alerts?.followup_handback_required) return;
          const parent = flights[known.parent_dispatch_id];
          if (!parent || parent.flight_id !== known.parent_flight_id || parent.landed === true) return;
          const taskIds = known.covered_task_ids.filter(t => {
            const hb = parent.handback?.tasks?.[t];
            return hb?.state === "done" || hb?.state === "pending" || hb?.reason === "handback_already_used";
          });
          if (!taskIds.length || !getLiveTarget(known.bot_id, known.agent_id, known.enrollment_gen ?? 1)) return;
          known.alerts ??= {};
          known.alerts.followup_handback_required = { botSentAt: null, botMessageId: null, escalatedAt: null, code: taskIds.join(",") };
          known.outcome = "succeeded";
          // Freeze intent before any other success save, including the extra-task flight's handback.
          // A crash after mail acceptance but before saving acceptance may repeat that one mail.
          saveFlights();
        };
        for (const w of rows) {
          const id = w?.dispatchId;
          if (typeof id !== "string" || !id || id === META_KEY || !isLocalWorker(w)) continue;
          const rawKnown = flights[id];
          // On cutover from legacy_markers -> orca, reconsider prior marker-specific skips once
          // while keeping genuinely final records (held, refused, preexisting_settled, etc.) final.
          const reconsiderLegacySkip = orcaMode
            && targets.size > 0
            && rawKnown
            && !rawKnown.flight_id
            && !rawKnown.orca_checked
            && LEGACY_MARKER_SKIPS.has(rawKnown.skipped);
          const known = reconsiderLegacySkip ? null : rawKnown;
          queueFollowupReminder(id, known, w);
          if (known?.skipped) continue; // final
          const outcome = workerOutcome(w);
          if (known?.flight_id) {
            if (known.landed) continue;
            if (outcome === null && unknownWarned.get(id) !== w.state) {
              unknownWarned.set(id, w.state);
              log(`flight ${known.flight_id}: dispatch ${id} has no readable outcome (state ${cleanText(String(w.state)).slice(0, 40)}); not landed yet`);
            }
            if (isBareUnconfirmed(w, outcome)) {
              const seen = known.settleSeen;
              if (seen?.state !== outcome || typeof seen.at !== "number") {
                known.settleSeen = { state: outcome, at: now() };
                saveFlights();
                log(`flight ${known.flight_id}: dispatch ${id} reads ${outcome} with no outcome; landing only if it holds for ${failedGraceMs}ms`);
                continue;
              }
              if (now() - seen.at < failedGraceMs) continue;
              if (await settleBare(id, known, outcome, out, targets)) saveFlights();
              continue;
            } else if (outcome !== null && (known.settleSeen || known.reviewWait)) {
              // The bare state did not hold (corrected, or now explicit). An unreadable outcome is no
              // correction: the grace clock and any review wait are kept, and re-read on later ticks.
              delete known.settleSeen;
              delete known.reviewWait;
              if (!TERMINAL(outcome)) saveFlights();
            }
            if (TERMINAL(outcome)) {
              known.outcome = landOutcome(outcome);
              delete known.settleSeen;
              // Off by default. The handback is tried first (a bounded pass: HANDBACK_MAX_CALLS_PER_PASS) and never
              // blocks the land. A draft frozen before a crash or restart is replayed here, still ahead of the land.
              if (handbackOn && known.outcome === "succeeded" && (!known.handback || known.handback.state === "pending")) await handbackStep(id, known, targets, saveFlights);
              await land(id, known, out, targets);
              saveFlights();
            }
            continue;
          }

          if (!orcaMode) {
            await runLegacyStart(id, w, outcome, known, flights, out);
            continue;
          }

          // ── Orca-record mode ────────────────────────────────────────────────────────────────
          const knownBotId = normBotId(known?.bot_id);
          const knownGen = knownBotId ? (known?.enrollment_gen ?? 1) : null;
          if (knownBotId && !getLiveTarget(knownBotId, known?.agent_id, knownGen)) {
            // Seat was dropped/revoked (or re-enrolled in a newer generation) while dispatch was
            // unresolved: now out of scope, clear any open self-healing operator alerts immediately.
            dropRevokedDispatch(id, known, knownBotId);
            continue;
          }
          if (outcome === null) continue;
          if (targets.size === 0) {
            if (effectiveLegacyTargets.length > 0) {
              if (await runLegacyStart(id, w, outcome, known, flights, out, { markOrcaChecked: true })) dirty = false;
            }
            continue;
          }
          // Historical settled-worker guard: unknown (!known) rows already in a terminal state are
          // never scanned via secondary workerShow/showWorktree calls when absent from botWorkByBot,
          // and historical botWorkByBot rows from before botEnabledAt (or on a bot's initial seed
          // tick) are silently recorded as `preexisting_settled` without alerting.
          if (!known && TERMINAL(outcome)) {
            if (!botWorkComplete) continue; // defer until all managed-bot work reads succeed
            const primaryMatches = [];
            for (const [bId, workData] of botWorkByBot.entries()) {
              const hit = findWorkItemInBot(workData, id);
              if (hit) primaryMatches.push({ botId: bId, workItem: hit });
            }
            if (primaryMatches.length === 0) continue;
            const isPreexistingFor = ({ botId: bId, workItem }) => {
              if (seededBotsThisTick.has(bId)) return true;
              const enabledAt = botEnabledAt?.[bId];
              if (typeof enabledAt !== "number") return false;
              const startedMs = parseTimestampMs(workItem?.startedAt ?? w?.startedAt ?? w?.dispatchedAt);
              return startedMs !== null && startedMs < enabledAt;
            };
            if (primaryMatches.every(isPreexistingFor)) {
              flights[id] = { skipped: "preexisting_settled", bot_id: primaryMatches[0].botId, at: now() };
              dirty = true;
              continue;
            }
          }
          const entry = known ? { ...known } : {};
          const entryBotId = normBotId(entry.bot_id);
          if (entryBotId && entry.bot_id !== entryBotId) entry.bot_id = entryBotId;
          const ownerBackoff = !entryBotId && entry.nextAt && now() < entry.nextAt;
          if ((!TERMINAL(outcome) && entry.nextAt && now() < entry.nextAt) || ownerBackoff) {
            if (entry.orcaReadBlocked) {
              hadOrcaReadError = true;
              lastOrcaReadError ??= entry.orcaReadError ?? "orca_read_backoff";
            }
            if (!TERMINAL(outcome) && entry.startFailSince != null && now() - entry.startFailSince >= retryAlertMs && entryBotId) {
              const liveT = getLiveTarget(entryBotId, entry.agent_id, entry.enrollment_gen ?? 1);
              if (!liveT) {
                dropRevokedDispatch(id, entry, entryBotId);
                continue;
              }
              await deliverAlert({
                id,
                entry,
                reason: "flight_start_retry_exhausted",
                botIds: [entryBotId],
                agentId: entry.agent_id,
                code: entry.lastStartError,
                apiUrl: liveT.api,
                immediateEscalate: true,
              });
              flights[id] = entry;
              saveFlights();
            }
            continue;
          }

          let botId = entryBotId;
          let target = botId ? getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? 1) : null;
          let workerDetail = null;
          let ownerLineage = null;

          if (botId && !target) {
            // Seat was dropped/revoked while dispatch was unresolved: now out of scope, no alert.
            dropRevokedDispatch(id, entry, botId);
            continue;
          }

          if (!botId) {
            if (!botWorkComplete) {
              // Keep unverified dispatches unresolved until all managed-bot reads succeed so
              // an Orca-managed worker whose owning bot's listBotWork failed can never fall back
              // to untrusted legacy markers (and an ownership_conflict is never missed). Only a
              // dispatch already proven non-Orca against every currently unreadable bot on a
              // prior complete tick may continue its legacy start retry during an outage.
              const inReadableBotWork = [...botWorkByBot.values()].some((workData) => Boolean(findWorkItemInBot(workData, id)));
              const failedBots = [...targets.keys()].filter((b) => !botWorkByBot.has(b));
              const verifiedSet = Array.isArray(known?.legacyVerifiedBots)
                ? new Set(known.legacyVerifiedBots.map(normBotId).filter(Boolean))
                : null;
              const verifiedLegacyEligible = Boolean(
                verifiedSet
                && failedBots.length > 0
                && failedBots.every((b) => verifiedSet.has(b)),
              );
              if (!inReadableBotWork && verifiedLegacyEligible && !reconsiderLegacySkip && effectiveLegacyTargets.length > 0) {
                if (await runLegacyStart(id, w, outcome, known, flights, out, { persistSkip: false })) dirty = false;
              }
              continue;
            }
            let owner;
            try {
              owner = await resolveDispatchOwner({
                dispatchId: id,
                worker: w,
                botWorkByBot,
                showWorktree: orca.showWorktree,
                workerShow: orca.workerShow,
              });
            } catch (e) {
              hadOrcaReadError = true;
              lastOrcaReadError = e?.message ?? "owner_read_failed";
              entry.orcaReadBlocked = true;
              entry.orcaReadError = lastOrcaReadError;
              if (!known && TERMINAL(outcome)) entry.firstSeenTerminal = true;
              backoff(entry, now);
              flights[id] = entry;
              saveFlights();
              out.errors++;
              if (entry.tries === 1) log(`dispatch ${id}: could not read Orca ownership records (${e.message}); will retry`);
              continue;
            }
            workerDetail = owner.workerDetail ?? null;
            ownerLineage = Array.isArray(owner.lineage) && owner.lineage.length ? owner.lineage : null;
            delete entry.orcaReadBlocked;
            delete entry.orcaReadError;
            const ownerBotId = normBotId(owner.botId);
            const liveNow = resolveTargets();
            const isChild = isChildDispatch(workerDetail);
            // Classify child dispatches before ownership-conflict alerts so nested sub-workers
            // never page on conflict; in mixed mode, unowned/unmanaged dispatches still fall
            // through to legacy fleets.
            if (isChild && (owner.status === "conflict" || (owner.status === "owned" && ownerBotId && liveNow.has(ownerBotId)) || effectiveLegacyTargets.length === 0)) {
              flights[id] = { skipped: "sub_worker", ...(ownerBotId ? { bot_id: ownerBotId } : {}), at: now() };
              saveFlights();
              log(`dispatch ${id}: sub_worker (depth=${workerDetail?.dispatch?.depth ?? "?"}); no flight started`);
              continue;
            }
            if (owner.status === "conflict") {
              const conflictBotIds = [...new Set((owner.botIds ?? []).map(normBotId).filter(Boolean))];
              const managedConflictBots = conflictBotIds.filter((b) => liveNow.has(b));
              if (!managedConflictBots.length) {
                flights[id] = { skipped: "unmanaged_bot", at: now() };
                saveFlights();
                continue;
              }
              const conflictEntry = { ...entry, skipped: "ownership_conflict", conflict_bots: conflictBotIds, at: now() };
              delete conflictEntry.orcaReadBlocked;
              delete conflictEntry.orcaReadError;
              delete conflictEntry.firstSeenTerminal;
              delete conflictEntry.tries;
              delete conflictEntry.nextAt;
              const firstTarget = liveNow.get(managedConflictBots[0]);
              await deliverAlert({
                id,
                entry: conflictEntry,
                reason: "ownership_conflict",
                botIds: managedConflictBots,
                agentId: firstTarget?.agentId ?? null,
                repo: workerDetail?.worker?.startOptions?.repo ?? w.workspace ?? null,
                code: owner.reason,
                apiUrl: firstTarget?.api,
                immediateEscalate: true,
              });
              flights[id] = conflictEntry;
              saveFlights();
              out.errors++;
              log(`dispatch ${id}: ownership_conflict (${owner.reason}); no flight started`);
              continue;
            }
            if (owner.status === "unowned") {
              if (effectiveLegacyTargets.length > 0) {
                if (await runLegacyStart(id, w, outcome, known, flights, out, { markOrcaChecked: true, verifiedBots: [...botWorkByBot.keys()] })) dirty = false;
                continue;
              }
              flights[id] = { skipped: "unowned_by_bot", at: now() };
              saveFlights();
              continue;
            }
            botId = ownerBotId;
            target = botId ? liveNow.get(botId) ?? null : null;
            if (!target) {
              if (effectiveLegacyTargets.length > 0) {
                if (await runLegacyStart(id, w, outcome, known, flights, out, { markOrcaChecked: true, verifiedBots: [...botWorkByBot.keys()] })) dirty = false;
                continue;
              }
              flights[id] = { skipped: "unmanaged_bot", bot_id: botId, at: now() };
              saveFlights();
              log(`dispatch ${id}: owned by unmanaged bot ${botId}; no flight started`);
              continue;
            }
            entry.bot_id = botId;
            entry.agent_id = target.agentId;
            entry.host_agent_id = target.hostAgentId;
            entry.enrollment_gen = currentGenFor(botId);
            entry.firstSeenAt ??= now();
            entry.repo ??= workerDetail?.worker?.startOptions?.repo ?? owner.worktree?.worktree?.projectId ?? w.workspace ?? null;
            const detRuntime = resolveWorkerRuntime(w, workerDetail);
            if (Object.keys(detRuntime).length) entry.runtime ??= detRuntime;
          }

          const resolveEntryLineage = async () => {
            if (ownerLineage) {
              if (ownerLineage.length > 1) entry.lineage = ownerLineage;
              entry.lineageChecked = true;
              return ownerLineage;
            }
            if (entry.lineageChecked === true) {
              return Array.isArray(entry.lineage) && entry.lineage.length ? entry.lineage : [id];
            }
            const lin = await resolveDispatchLineage({ dispatchId: id, workerDetail, workerShow: orca.workerShow });
            if (lin.length > 1) entry.lineage = lin;
            entry.lineageChecked = true;
            return lin;
          };

          const recordLineageCovered = (ancestor, liveT, coveredIds = ancestor.task_ids) => {
            clearDispatchAlerts(id, entry);
            flights[id] = {
              bot_id: botId,
              agent_id: liveT?.agentId ?? entry.agent_id,
              host_agent_id: liveT?.hostAgentId ?? entry.host_agent_id,
              skipped: ancestor.landed ? "lineage_flight_landed" : "lineage_flight_live",
              parent_dispatch_id: ancestor.dispatchId,
              parent_flight_id: ancestor.flight_id,
              covered_task_ids: coveredIds,
              ...(handbackOn ? { outcome } : {}),
              enrollment_gen: entry.enrollment_gen ?? currentGenFor(botId),
              at: now(),
              ...(entry.repo ? { repo: entry.repo } : {}),
            };
            saveFlights();
            log(`dispatch ${id}: task(s) already covered by parent dispatch ${ancestor.dispatchId} flight ${ancestor.flight_id} (${ancestor.landed ? "landed" : "live"}); no duplicate flight started`);
          };

          if (TERMINAL(outcome)) {
            // If an unknown terminal dispatch lacked workItem.startedAt on a post-seed tick, also
            // check workerDetail.dispatch.dispatchedAt against botEnabledAt before alerting.
            const enabledAt = botEnabledAt?.[botId];
            if ((!known || known.firstSeenTerminal) && typeof enabledAt === "number") {
              const dispatchedMs = parseTimestampMs(workerDetail?.dispatch?.dispatchedAt ?? workerDetail?.dispatchedAt);
              if (dispatchedMs !== null && dispatchedMs < enabledAt) {
                flights[id] = { skipped: "preexisting_settled", bot_id: botId, at: now() };
                dirty = true;
                continue;
              }
            }
            const liveT = getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? currentGenFor(botId));
            if (!liveT) {
              dropRevokedDispatch(id, entry, botId);
              continue;
            }
            let termLineage;
            try {
              termLineage = await resolveEntryLineage();
            } catch (e) {
              hadOrcaReadError = true;
              lastOrcaReadError = e?.message ?? "lineage_read_failed";
              entry.orcaReadBlocked = true;
              entry.orcaReadError = lastOrcaReadError;
              backoff(entry, now);
              flights[id] = entry;
              saveFlights();
              out.errors++;
              if (entry.tries === 1) log(`dispatch ${id}: could not read Orca dispatch lineage (${e.message}); will retry`);
              continue;
            }
            const termCov = lineageFlightCoverage(flights, termLineage);
            if (termCov.ancestors.length > 0) {
              let uncoveredFound = false;
              if (typeof orca.listBotItems === "function") {
                let itemRes;
                try {
                  itemRes = await fetchOwnedBotItems(orca, botId, termLineage);
                } catch (e) {
                  hadOrcaReadError = true;
                  lastOrcaReadError = e?.message ?? "listBotItems_failed";
                  entry.orcaReadBlocked = true;
                  entry.orcaReadError = lastOrcaReadError;
                  backoff(entry, now);
                  flights[id] = entry;
                  saveFlights();
                  out.errors++;
                  if (entry.tries === 1) log(`dispatch ${id}: could not read Orca items for bot ${botId} (${e.message}); will retry`);
                  continue;
                }
                if (!itemRes.complete) {
                  hadOrcaReadError = true;
                  lastOrcaReadError = "listBotItems_incomplete";
                  entry.orcaReadBlocked = true;
                  entry.orcaReadError = lastOrcaReadError;
                  backoff(entry, now);
                  flights[id] = entry;
                  saveFlights();
                  out.errors++;
                  continue;
                }
                for (const item of itemRes.items) {
                  for (const tid of extractMupotTaskUrls(item.links, liveT.api)) {
                    if (!termCov.coveredTaskIds.has(tid)) uncoveredFound = true;
                  }
                }
              }
              if (!uncoveredFound) {
                recordLineageCovered(termCov.ancestors[0], liveT);
                continue;
              }
            }
            delete entry.orcaReadBlocked;
            delete entry.orcaReadError;
            delete entry.firstSeenTerminal;
            delete entry.tries;
            delete entry.nextAt;
            clearDispatchAlerts(id, entry);
            entry.skipped = "settled_without_flight";
            entry.at = now();
            await deliverAlert({
              id,
              entry,
              reason: "settled_without_flight",
              botIds: [botId],
              agentId: liveT.agentId,
              apiUrl: liveT.api,
              immediateEscalate: true,
            });
            flights[id] = entry;
            saveFlights();
            log(`dispatch ${id}: settled (${outcome}) without a flight; alerted bot ${botId} and operator`);
            continue;
          }

          if (outcome !== "in_progress") continue;

          // Resolve dispatch lineage (`followUpOf` / `retryOfDispatchId`) so reopened dispatches
          // inherit root-linked Orca items and recognize parent flights already covering their tasks.
          let lineage;
          try {
            lineage = await resolveEntryLineage();
          } catch (e) {
            hadOrcaReadError = true;
            lastOrcaReadError = e?.message ?? "lineage_read_failed";
            entry.orcaReadBlocked = true;
            entry.orcaReadError = lastOrcaReadError;
            backoff(entry, now);
            flights[id] = entry;
            saveFlights();
            out.errors++;
            if (entry.tries === 1) log(`dispatch ${id}: could not read Orca dispatch lineage (${e.message}); will retry`);
            continue;
          }

          // Resolve task_ids from owned Orca items across dispatch lineage (strict origin + UUID path matching).
          let ownedItems;
          let itemsComplete = true;
          try {
            if (typeof orca.listBotItems !== "function") throw new Error("listBotItems unavailable");
            const itemRes = await fetchOwnedBotItems(orca, botId, lineage);
            ownedItems = itemRes.items;
            itemsComplete = itemRes.complete;
          } catch (e) {
            hadOrcaReadError = true;
            lastOrcaReadError = e?.message ?? "listBotItems_failed";
            entry.orcaReadBlocked = true;
            entry.orcaReadError = lastOrcaReadError;
            backoff(entry, now);
            flights[id] = entry;
            saveFlights();
            out.errors++;
            if (entry.tries === 1) log(`dispatch ${id}: could not read Orca items for bot ${botId} (${e.message}); will retry`);
            continue;
          }
          if (!itemsComplete) {
            hadOrcaReadError = true;
            lastOrcaReadError = "listBotItems_incomplete";
            entry.orcaReadBlocked = true;
            entry.orcaReadError = lastOrcaReadError;
            backoff(entry, now);
            flights[id] = entry;
            saveFlights();
            out.errors++;
            if (entry.tries === 1) log(`dispatch ${id}: incomplete Orca item pagination for bot ${botId}; deferring flight start`);
            continue;
          }

          const taskIdSet = new Set();
          const reverseCandidateSet = new Set();
          for (const item of ownedItems) {
            const itemTasks = extractMupotTaskUrls(item.links, target.api);
            for (const tid of itemTasks) taskIdSet.add(tid);
            for (let i = itemTasks.length - 1; i >= 0; i--) reverseCandidateSet.add(itemTasks[i]);
          }
          let taskIds = [...taskIdSet];
          let reverseCandidates = [...reverseCandidateSet];

          if (taskIds.length > 50) {
            const liveT = getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? currentGenFor(botId));
            if (!liveT) {
              dropRevokedDispatch(id, entry, botId);
              continue;
            }
            delete entry.orcaReadBlocked;
            delete entry.orcaReadError;
            delete entry.firstSeenTerminal;
            delete entry.tries;
            delete entry.nextAt;
            clearDispatchAlerts(id, entry);
            entry.skipped = "too_many_task_links";
            entry.at = now();
            entry.itemNumbers = ownedItems.map((i) => i.number).filter((n) => n != null);
            await deliverAlert({
              id,
              entry,
              reason: "too_many_task_links",
              botIds: [botId],
              agentId: liveT.agentId,
              code: `count_${taskIds.length}`,
              apiUrl: liveT.api,
              immediateEscalate: true,
            });
            flights[id] = entry;
            saveFlights();
            out.errors++;
            log(`dispatch ${id}: too_many_task_links (${taskIds.length}); no flight started`);
            continue;
          }

          // Optional migration fallback: ONLY when explicitly opted in (`flight_allow_legacy_task_markers: true`).
          // Never trusts or reads `mupot-agent:`.
          const allowLegacy = target.allowLegacyTaskMarkers !== undefined ? target.allowLegacyTaskMarkers === true : allowLegacyTaskMarkers === true;
          if (taskIds.length === 0 && allowLegacy) {
            let text;
            try {
              text = await orca.workerTaskText(id);
            } catch (e) {
              hadOrcaReadError = true;
              lastOrcaReadError = e?.message ?? "workerTaskText_failed";
              entry.orcaReadBlocked = true;
              entry.orcaReadError = lastOrcaReadError;
              backoff(entry, now);
              flights[id] = entry;
              saveFlights();
              out.errors++;
              if (entry.tries === 1) log(`dispatch ${id}: could not read task text for legacy fallback (${e.message}); will retry`);
              continue;
            }
            const m = parseMarkers(text);
            if ((m.agent && m.agent !== target.agentId) || m.ambiguous) {
              log(`dispatch ${id}: ignoring mismatched mupot-agent marker in brief (using Orca owner agent ${target.agentId})`);
            }
            if (m.taskIds.length > 0) {
              taskIds = m.taskIds;
              reverseCandidates = [...taskIds].reverse();
              if (!legacyMarkerWarned.has(id)) {
                legacyMarkerWarned.add(id);
                log(`dispatch ${id}: started using legacy mupot-task marker; link the mupot task URL on the Orca item instead`);
              }
            }
          }

          delete entry.orcaReadBlocked;
          delete entry.orcaReadError;

          // Revalidate enrollment right before sending any effect (alert mail / operator alert / Mupot start).
          let liveTarget = getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? currentGenFor(botId));
          if (!liveTarget) {
            dropRevokedDispatch(id, entry, botId);
            continue;
          }

          // If an ancestor dispatch in the lineage already has a live or landed-succeeded flight
          // covering these tasks, avoid duplicate flight starts / flight_start_refused spam.
          const cov = lineageFlightCoverage(flights, lineage);
          const scopedCov = lineageFlightCoverage(flights, lineage, { bot_id: botId, agent_id: liveTarget.agentId, host_agent_id: liveTarget.hostAgentId, enrollment_gen: currentGenFor(botId) });
          const liveCoveredAncestor = scopedCov.ancestors.find((a) => !a.landed && a.task_ids.some((t) => taskIds.includes(t)));
          const liveCoveredIds = liveCoveredAncestor?.task_ids.filter((t) => taskIds.includes(t));
          if (cov.ancestors.length > 0) {
            if (taskIds.length === 0 && ownedItems.length === 0) {
              recordLineageCovered(cov.ancestors[0], liveTarget);
              continue;
            }
            if (taskIds.length > 0) {
              const uncovered = taskIds.filter((tid) => !cov.coveredTaskIds.has(tid));
              if (uncovered.length === 0) {
                recordLineageCovered(cov.ancestors[0], liveTarget);
                continue;
              }
              taskIds = uncovered;
              reverseCandidates = reverseCandidates.filter((tid) => !cov.coveredTaskIds.has(tid));
            }
          }

          if (taskIds.length === 0) {
            const missingReason = ownedItems.length === 0 ? "missing_item_link" : "missing_mupot_task";
            entry.missingSeenTicks = (entry.missingSeenTicks ?? 0) + 1;
            entry.itemNumbers = ownedItems.map((i) => i.number).filter((n) => n != null);
            delete entry.tries;
            delete entry.nextAt;
            if (entry.missingSeenTicks >= 2 && now() - entry.firstSeenAt >= missingGraceMs) {
              await deliverAlert({
                id,
                entry,
                reason: missingReason,
                botIds: [botId],
                agentId: liveTarget.agentId,
                itemNumbers: entry.itemNumbers,
                apiUrl: liveTarget.api,
                immediateEscalate: false,
              });
            }
            flights[id] = entry;
            saveFlights();
            continue;
          }

          // Valid task_ids resolved: start flight under the owning bot's configured mupot_agent_id.
          // If an Orca item links multiple task URLs and the combined start is refused with
          // 409 flight_task_already_landed / flight_task_already_done, fall through linked task URLs
          // individually in newest/last-linked-first order before failing cleanly.
          const itemLabel = ownedItems.length && ownedItems[0].number != null ? ` item #${ownedItems[0].number}` : "";
          const repoPart = entry.repo ? ` [${entry.repo}]` : "";
          const goal = cleanText(`Orca worker ${id} (${w.agent ?? "agent"})${itemLabel}${repoPart} task ${w.taskId ?? "-"}`).slice(0, 300);
          const liveRuntime = resolveWorkerRuntime(w, workerDetail);
          const runtime = Object.keys(liveRuntime).length ? liveRuntime : (entry.runtime ?? {});
          let stripRuntime = false;
          const attemptStart = async (candidateTaskIds) => {
            const curTarget = getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? currentGenFor(botId));
            if (!curTarget) return { revoked: true };
            liveTarget = curTarget;
            const plain = { agent_id: liveTarget.agentId, goal, task_ids: candidateTaskIds };
            const targetCreds = { api: liveTarget.api, tenant: liveTarget.tenant, hostAgentId: liveTarget.hostAgentId, key: liveTarget.key, fetchImpl };
            let res = await call({ ...targetCreds, op: "start", clientRequestId: id, body: stripRuntime ? plain : { ...plain, ...runtime } });
            if (!res.ok && res.reason === "bad_request" && !stripRuntime && Object.keys(runtime).length && RUNTIME_REFUSED.test(res.detail ?? "")) {
              const retryTarget = getLiveTarget(botId, entry.agent_id, entry.enrollment_gen ?? currentGenFor(botId));
              if (!retryTarget) return { revoked: true };
              liveTarget = retryTarget;
              stripRuntime = true;
              log(`flight start for ${id}: mupot refused the worker runtime (${res.detail}); retrying without harness/model`);
              const retryCreds = { api: liveTarget.api, tenant: liveTarget.tenant, hostAgentId: liveTarget.hostAgentId, key: liveTarget.key, fetchImpl };
              res = await call({ ...retryCreds, op: "start", clientRequestId: id, body: plain });
            }
            return { revoked: false, r: res, usedTaskIds: candidateTaskIds };
          };
          const firstAttempt = await attemptStart(taskIds);
          if (firstAttempt.revoked) {
            dropRevokedDispatch(id, entry, botId);
            continue;
          }
          let r = firstAttempt.r;
          let usedTaskIds = firstAttempt.usedTaskIds;
          if (!r.ok && ALREADY_FINISHED_TASK_ERRORS.has(r.reason) && reverseCandidates.length > 1) {
            if (!liveCoveredAncestor) log(`flight start for ${id}: multi-task start refused (${r.reason}); trying ${reverseCandidates.length} linked task URLs newest-first`);
            let revokedMidStart = false;
            for (const candTaskId of reverseCandidates) {
              const next = await attemptStart([candTaskId]);
              if (next.revoked) {
                revokedMidStart = true;
                break;
              }
              r = next.r;
              usedTaskIds = next.usedTaskIds;
              if (r.ok || r.retry || !ALREADY_FINISHED_TASK_ERRORS.has(r.reason)) break;
            }
            if (revokedMidStart) {
              dropRevokedDispatch(id, entry, botId);
              continue;
            }
          }
          if (!r.ok && !r.retry && ALREADY_FINISHED_TASK_ERRORS.has(r.reason) && liveCoveredAncestor) {
            recordLineageCovered(liveCoveredAncestor, liveTarget, liveCoveredIds);
            continue;
          }
          if (r.ok && r.live === false) {
            const heldEntry = {
              bot_id: botId,
              agent_id: liveTarget.agentId,
              host_agent_id: liveTarget.hostAgentId,
              ...(entry.enrollment_gen != null ? { enrollment_gen: entry.enrollment_gen } : {}),
              flight_id: r.flight_id,
              skipped: "held",
              at: now(),
              ...(entry.repo ? { repo: entry.repo } : {}),
              ...(entry.alerts ? { alerts: entry.alerts } : {}),
            };
            clearDispatchAlerts(id, heldEntry);
            await deliverAlert({
              id,
              entry: heldEntry,
              reason: "flight_held",
              botIds: [botId],
              agentId: liveTarget.agentId,
              flightId: r.flight_id,
              apiUrl: liveTarget.api,
              immediateEscalate: true,
              requireEnrolled: false,
            });
            flights[id] = heldEntry;
            log(`flight ${r.flight_id} for dispatch ${id} is HELD by mupot clearance; not landed from here`);
          } else if (r.ok) {
            clearDispatchAlerts(id, entry);
            flights[id] = {
              bot_id: botId,
              agent_id: liveTarget.agentId,
              host_agent_id: liveTarget.hostAgentId,
              flight_id: r.flight_id,
              landed: false,
              task_ids: usedTaskIds,
              enrollment_gen: entry.enrollment_gen ?? currentGenFor(botId),
              ...(handbackOn && liveCoveredAncestor ? { outcome: "in_progress" } : {}),
              ...(liveCoveredAncestor ? { parent_dispatch_id: liveCoveredAncestor.dispatchId, parent_flight_id: liveCoveredAncestor.flight_id, covered_task_ids: liveCoveredIds } : {}),
              ...(entry.repo ? { repo: entry.repo } : {}),
              ...(entry.alerts ? { alerts: entry.alerts } : {}),
            };
            out.started++;
            log(`flight ${r.flight_id} started for dispatch ${id} (bot ${botId}, agent ${liveTarget.agentId})`);
          } else if (r.retry) {
            entry.startFailSince ??= now();
            entry.lastStartError = r.reason;
            backoff(entry, now);
            out.errors++;
            if (now() - entry.startFailSince >= retryAlertMs) {
              await deliverAlert({
                id,
                entry,
                reason: "flight_start_retry_exhausted",
                botIds: [botId],
                agentId: liveTarget.agentId,
                code: r.reason,
                apiUrl: liveTarget.api,
                immediateEscalate: true,
              });
            }
            flights[id] = entry;
            if (entry.tries === 1) log(`flight start for ${id} failed: ${r.reason}; will retry`);
          } else {
            const refusedEntry = {
              bot_id: botId,
              agent_id: liveTarget.agentId,
              host_agent_id: liveTarget.hostAgentId,
              ...(entry.enrollment_gen != null ? { enrollment_gen: entry.enrollment_gen } : {}),
              skipped: `refused:${r.reason}`,
              at: now(),
              ...(entry.repo ? { repo: entry.repo } : {}),
              ...(entry.alerts ? { alerts: entry.alerts } : {}),
            };
            clearDispatchAlerts(id, refusedEntry);
            await deliverAlert({
              id,
              entry: refusedEntry,
              reason: "flight_start_refused",
              botIds: [botId],
              agentId: liveTarget.agentId,
              code: r.reason,
              apiUrl: liveTarget.api,
              immediateEscalate: true,
              requireEnrolled: false,
            });
            flights[id] = refusedEntry;
            out.errors++;
            log(`flight start for ${id} refused: ${r.reason}; not retried`);
          }
          saveFlights();
        }
        if (dirty) {
          saveFlights();
        }
        // A flight waiting on a task in review is re-read even after its dispatch leaves worker-list
        // (a workspace cleanup or an Orca restart). A dispatch still listed was handled above.
        const listedNow = new Set(rows.map((w) => w?.dispatchId));
        for (const [id, known] of Object.entries(flights)) {
          if (id === META_KEY) continue;
          if (known?.reviewWait && known.flight_id && !known.landed && !listedNow.has(id)) {
            if (await settleBare(id, known, known.settleSeen?.state ?? "failed", out, targets)) store.save(flights);
          }
        }
        // Pending handbacks retry from their frozen payload, independent of the worker still being listed.
        if (handbackOn) {
          for (const [id, known] of Object.entries(flights)) {
            if (id === META_KEY || known?.handback?.state !== "pending") continue;
            if (await handbackStep(id, known, targets, () => store.save(flights))) store.save(flights);
          }
        }
        // Pending lands retry from the stored outcome, independent of the worker still being listed.
        for (const [id, known] of Object.entries(flights)) {
          if (id === META_KEY) continue;
          if (known?.landed === "pending" && now() >= (known.nextAt ?? 0)) {
            await land(id, known, out, targets);
            store.save(flights);
          }
        }
        // If a managed bot's unresolved worker vanished from a complete worker-list before any flight
        // started, treat it as settled_without_flight so it neither slips past unnoticed nor leaks forever.
        if (orcaMode && complete) {
          let vanishedChanged = false;
          for (const [id, known] of Object.entries(flights)) {
            if (id === META_KEY || !known?.bot_id || known.flight_id || known.skipped || listedNow.has(id)) continue;
            const knownBotId = normBotId(known.bot_id);
            delete known.orcaReadBlocked;
            delete known.orcaReadError;
            clearDispatchAlerts(id, known);
            const t = knownBotId ? getLiveTarget(knownBotId, known.agent_id, known.enrollment_gen ?? 1) : null;
            const vanishedCov = lineageFlightCoverage(flights, Array.isArray(known.lineage) ? known.lineage : [id]);
            if (vanishedCov.ancestors.length > 0) {
              known.skipped = vanishedCov.ancestors[0].landed ? "lineage_flight_landed" : "lineage_flight_live";
              known.parent_dispatch_id = vanishedCov.ancestors[0].dispatchId;
              known.parent_flight_id = vanishedCov.ancestors[0].flight_id;
              known.at = now();
              log(`dispatch ${id}: disappeared from worker-list; covered by parent dispatch ${vanishedCov.ancestors[0].dispatchId} flight ${vanishedCov.ancestors[0].flight_id}`);
            } else if (t) {
              known.skipped = "settled_without_flight";
              known.at = now();
              await deliverAlert({
                id,
                entry: known,
                reason: "settled_without_flight",
                botIds: [knownBotId],
                agentId: known.agent_id ?? t.agentId,
                apiUrl: t.api,
                immediateEscalate: true,
              });
              log(`dispatch ${id}: disappeared from worker-list without a flight; alerted bot ${knownBotId} and operator`);
            } else {
              known.skipped = "unmanaged_bot";
              known.at = now();
            }
            vanishedChanged = true;
          }
          if (vanishedChanged) store.save(flights);
        }
        // Retry failed Layer 1 alert mail deliveries on backoff (bounded).
        if (orcaMode) {
          let retriedMail = false;
          for (const [id, known] of Object.entries(flights)) {
            if (id === META_KEY || !known?.alerts || known.orcaReadBlocked) continue;
            for (const [reason, rec] of Object.entries(known.alerts)) {
              if (!rec) continue;
              if (known.flight_id && !known.skipped && known.landed !== "refused" && reason !== "followup_handback_required") continue;
              if (reason === "followup_handback_required" && !handbackOn) continue;
              if (reason === "followup_handback_required") {
                const parent = flights[known.parent_dispatch_id];
                if (!parent || parent.flight_id !== known.parent_flight_id || parent.landed === true) continue;
                if (!String(rec.code ?? "").split(",").every(t => parent.handback?.tasks?.[t]?.state === "done" || parent.handback?.tasks?.[t]?.reason === "handback_already_used")) continue;
              }
              if (!rec || rec.botSentAt != null || (rec.botNextAt == null && reason !== "followup_handback_required") || now() < (rec.botNextAt ?? 0) || (rec.botTries ?? 0) >= MAX_BOT_MAIL_RETRIES) continue;
              const liveNow = resolveTargets();
              const sentByBot = rec.botSentByBot && typeof rec.botSentByBot === "object" && !Array.isArray(rec.botSentByBot)
                ? rec.botSentByBot
                : null;
              const rawBotIds = known.bot_id
                ? [known.bot_id]
                : (Array.isArray(known.conflict_bots) ? known.conflict_bots : []);
              const botIds = [...new Set(rawBotIds.map(normBotId).filter(Boolean))]
                .filter((b) => {
                  if (sentByBot?.[b]) return false;
                  const expectedGen = rec.botEnrollmentGen?.[b] ?? known.enrollment_gen ?? 1;
                  return isBotEnrollmentLive(b, expectedGen);
                });
              if (!botIds.length) {
                if (sentByBot && Object.keys(sentByBot).length > 0) rec.botSentAt = now();
                delete rec.botTries;
                delete rec.botNextAt;
                retriedMail = true;
                continue;
              }
              const t = liveNow.get(botIds[0]);
              const retryCode = rec.code
                ?? (reason === "flight_start_retry_exhausted" ? known.lastStartError ?? null : null)
                ?? (reason === "flight_start_refused" && typeof known.skipped === "string" && known.skipped.startsWith("refused:") ? known.skipped.slice("refused:".length) : null);
              await deliverAlert({
                id,
                entry: known,
                reason,
                botIds,
                agentId: known.agent_id ?? t?.agentId ?? null,
                flightId: known.flight_id ?? null,
                code: retryCode,
                apiUrl: t?.api,
                immediateEscalate: reason !== "followup_handback_required",
              });
              // Persist each reminder before attempting the next; a lost lock can repeat at most
              // the final accepted mail, never the whole batch.
              if (reason === "followup_handback_required") store.save(flights);
              else retriedMail = true;
            }
          }
          if (retriedMail) store.save(flights);
        }
        recordOrcaReadResult(hadOrcaReadError, lastOrcaReadError, targets.size > 0 || hasLiveFlights);
        // Prune settled entries (landed / refused / skipped) older than the retention, never one whose
        // dispatch is still listed (it would be re-evaluated and could be resent). Only from a complete
        // listing: a dispatch on an unread page is not "gone".
        if (!complete) return out;
        const listed = listedNow;
        for (const id of unknownWarned.keys()) if (!listed.has(id)) unknownWarned.delete(id);
        for (const id of legacyMarkerWarned) if (!listed.has(id)) legacyMarkerWarned.delete(id);
        let pruned = false;
        for (const [id, known] of Object.entries(flights)) {
          if (id === META_KEY) continue;
          const final = known?.landed === true || known?.landed === "refused" || known?.skipped;
          if (!final || listed.has(id)) continue;
          if (typeof known.at !== "number") { known.at = now(); pruned = true; } // legacy entry: start its clock, and save it
          else if (now() - known.at > RETAIN_MS) { delete flights[id]; pruned = true; }
        }
        if (pruned) store.save(flights);
      } catch (e) {
        if (hadOrcaReadError) {
          if (!hasLiveFlights && targets.size === 0) {
            try {
              const saved = store.load();
              hasLiveFlights = Object.entries(saved).some(([id, f]) => id !== META_KEY && f?.flight_id && !f.landed);
            } catch {
              // ignore store read error in catch path
            }
          }
          recordOrcaReadResult(true, lastOrcaReadError ?? e.message, targets.size > 0 || hasLiveFlights);
        }
        out.errors++;
        log(`flight tick failed: ${e.message}`);
      } finally {
        running = false;
        activeFlights = null;
        activeBotGen = null;
        activeTargetGen = null;
      }
      return out;
    },
    // Durably persist a bot enrollment removal/re-enrollment generation bump right when
    // grant_reload changes enrollment, so an immediate restart before the next flight tick
    // preserves the new generation and clears the old activation watermark.
    recordEnrollmentTransition(botIds) {
      if (!orcaMode) return false;
      const normalized = [...new Set((Array.isArray(botIds) ? botIds : [botIds]).map(normBotId).filter(Boolean))];
      if (!normalized.length) return false;
      const applyTo = (data) => {
        const meta = data[META_KEY] && typeof data[META_KEY] === "object" && !Array.isArray(data[META_KEY])
          ? data[META_KEY]
          : (data[META_KEY] = {});
        const enabledAt = meta.botEnabledAt && typeof meta.botEnabledAt === "object" && !Array.isArray(meta.botEnabledAt)
          ? meta.botEnabledAt
          : null;
        const agentMap = meta.botEnrollmentAgent && typeof meta.botEnrollmentAgent === "object" && !Array.isArray(meta.botEnrollmentAgent)
          ? meta.botEnrollmentAgent
          : null;
        const genMap = meta.botEnrollmentGen && typeof meta.botEnrollmentGen === "object" && !Array.isArray(meta.botEnrollmentGen)
          ? meta.botEnrollmentGen
          : (meta.botEnrollmentGen = {});
        for (const k of Object.keys(genMap)) {
          const nk = normBotId(k);
          const val = genMap[k];
          const valid = typeof val === "number" && Number.isInteger(val) && val >= 1;
          if (!nk || !valid) {
            delete genMap[k];
          } else if (nk !== k) {
            const cur = typeof genMap[nk] === "number" && Number.isInteger(genMap[nk]) && genMap[nk] >= 1 ? genMap[nk] : 0;
            genMap[nk] = Math.max(cur, val);
            delete genMap[k];
          }
        }
        for (const nb of normalized) {
          if (enabledAt) {
            for (const k of Object.keys(enabledAt)) {
              if (normBotId(k) === nb) delete enabledAt[k];
            }
          }
          if (agentMap) {
            for (const k of Object.keys(agentMap)) {
              if (normBotId(k) === nb) delete agentMap[k];
            }
          }
          const prev = typeof genMap[nb] === "number" && Number.isInteger(genMap[nb]) && genMap[nb] >= 1 ? genMap[nb] : 1;
          genMap[nb] = prev + 1;
        }
        return genMap;
      };
      try {
        const raw = activeFlights ? structuredClone(activeFlights) : store.load();
        const next = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        applyTo(next);
        store.save(next);
        if (activeFlights) {
          activeBotGen = applyTo(activeFlights);
        }
        for (const nb of normalized) lastTargetGen.delete(nb);
        return true;
      } catch (e) {
        log(`flight enrollment transition persist failed: ${e?.message ?? "error"}`);
        return false;
      }
    },
  };
}
