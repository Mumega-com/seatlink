// Orca -> mupot flight lifecycle. Orca owns who is running; mupot records it. On each tick
// (startup; then an Orca agent.status.changed event in the plugin host, or the flight_tick_ms
// timer in run-headless.mjs, which gets no events) list Orca's supervised workers and:
//   a worker newly in progress + explicit `mupot-task:<uuid>` marker(s) -> signed `start`
//   a started worker that settled                                       -> signed `land`
// No agent call is involved, and seatlink never touches task status. Orca has no plugin event for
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

import { callFlightEndpoint, cleanText } from "./flights-client.mjs";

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

// `fence` is the serve-lock check (lib/serve-lock.mjs verify; always true without the opt-in lock).
// It runs before every Mupot call and every flights.json write: a tick that outlives its lock ends
// there, so it can neither duplicate a request nor overwrite the next server's flight state.
export function makeFlightReporter({ orca, api, tenant, hostAgentId, key, agentId, store: rawStore, log = () => {}, fetchImpl, minGapMs = 5_000, failedGraceMs = FAILED_GRACE_MS, now = Date.now, call: rawCall = callFlightEndpoint, fence = () => true }) {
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
  let running = false;
  let last = 0;
  const unknownWarned = new Map(); // dispatch -> state already logged as an unreadable outcome
  const base = { api, tenant, hostAgentId, key, fetchImpl };
  const land = async (id, known, out, retried = false) => {
    const r = await call({ ...base, op: "land", clientRequestId: `${id}:land`, body: { flight_id: known.flight_id, outcome: known.outcome } });
    if (!r.ok && r.tasksComplete && known.outcome === "failed" && !retried) {
      // mupot refuses a host's failed land over work its gates already finished: land it succeeded.
      log(`flight ${known.flight_id}: mupot refused the failed land because every task is complete (flight_tasks_complete); landing succeeded instead`);
      known.outcome = "succeeded";
      return land(id, known, out, true);
    }
    if (r.ok) {
      known.landed = true;
      known.at = now();
      out.landed++;
      log(`flight ${known.flight_id} landed (${known.outcome})`);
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
    }
  };
  // The flight's task ids: saved at start; for a flight started before 0.2.3, re-read from its Orca task text.
  const flightTaskIds = async (id, known) => {
    if (Array.isArray(known.task_ids) && known.task_ids.length) return known.task_ids;
    try {
      const m = parseMarkers(await orca.workerTaskText(id));
      if (m.agent === agentId && m.taskIds.length) return (known.task_ids = m.taskIds);
    } catch {
      // unreadable: no task ids, so the fail-safe path below
    }
    return null;
  };
  // "succeeded" | "failed" | "wait" | "settled", with the reason for the log. Each task is read through the
  // host-signed task-status door; the client checks the answer echoes this flight and task (flights-client).
  const taskVerdict = async (id, known) => {
    const ids = await flightTaskIds(id, known);
    if (!ids) return { verdict: "failed", why: "its mupot task ids are unknown" };
    let wait = null;
    for (const t of ids) {
      let r;
      try {
        r = await call({ ...base, op: "task-status", clientRequestId: `${id}:status`, body: { flight_id: known.flight_id, task_id: t } });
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
  const settleBare = async (id, known, outcome, out) => {
    const wait = known.reviewWait;
    if (wait && now() < (wait.nextAt ?? 0)) return false;
    const v = await taskVerdict(id, known);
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
    await land(id, known, out);
    return true;
  };
  return {
    async tick({ force = false } = {}) {
      if (running || (!force && now() - last < minGapMs)) return { skipped: true };
      running = true;
      last = now();
      const out = { started: 0, landed: 0, errors: 0 };
      try {
        const { rows, complete } = workerRows(await orca.listWorkers());
        const flights = store.load();
        for (const w of rows) {
          const id = w?.dispatchId;
          if (typeof id !== "string" || !id || !isLocalWorker(w)) continue;
          const known = flights[id];
          if (known?.skipped) continue; // final
          const outcome = workerOutcome(w);
          if (known && !known.flight_id) {
            if (now() < (known.nextAt ?? 0)) continue; // start backoff
          } else if (known?.flight_id) {
            if (known.landed) continue;
            if (outcome === null && unknownWarned.get(id) !== w.state) {
              unknownWarned.set(id, w.state);
              log(`flight ${known.flight_id}: dispatch ${id} has no readable outcome (state ${cleanText(String(w.state)).slice(0, 40)}); not landed yet`);
            }
            if (isBareUnconfirmed(w, outcome)) {
              const seen = known.settleSeen;
              if (seen?.state !== outcome || typeof seen.at !== "number") {
                known.settleSeen = { state: outcome, at: now() };
                store.save(flights);
                log(`flight ${known.flight_id}: dispatch ${id} reads ${outcome} with no outcome; landing only if it holds for ${failedGraceMs}ms`);
                continue;
              }
              if (now() - seen.at < failedGraceMs) continue;
              if (await settleBare(id, known, outcome, out)) store.save(flights);
              continue;
            } else if (outcome !== null && (known.settleSeen || known.reviewWait)) {
              // The bare state did not hold (corrected, or now explicit). An unreadable outcome is no
              // correction: the grace clock and any review wait are kept, and re-read on later ticks.
              delete known.settleSeen;
              delete known.reviewWait;
              if (!TERMINAL(outcome)) store.save(flights);
            }
            if (TERMINAL(outcome)) {
              known.outcome = landOutcome(outcome);
              delete known.settleSeen;
              await land(id, known, out);
              store.save(flights);
            }
            continue;
          }
          if (outcome !== "in_progress" || !agentId) continue;
          const entry = known ?? {};
          let text;
          try {
            text = await orca.workerTaskText(id);
          } catch (e) {
            backoff(entry, now);
            flights[id] = entry;
            store.save(flights);
            out.errors++;
            if (entry.tries === 1) log(`dispatch ${id}: could not read its task (${e.message}); will retry`);
            continue;
          }
          const m = parseMarkers(text);
          if (m.agent !== agentId || !m.taskIds.length) {
            const why = m.ambiguous ? "ambiguous_agent" : m.agent !== agentId ? "not_this_seat" : "no_task_marker";
            flights[id] = { skipped: why, at: now() }; // successful read: final
            store.save(flights);
            log(`dispatch ${id}: ${why}; no flight started`);
            continue;
          }
          const goal = cleanText(`Orca worker ${id} (${w.agent ?? "agent"}) task ${w.taskId ?? "-"}`).slice(0, 300);
          const plain = { agent_id: agentId, goal, task_ids: m.taskIds };
          const runtime = workerRuntime(w);
          let r = await call({ ...base, op: "start", clientRequestId: id, body: { ...plain, ...runtime } });
          if (!r.ok && r.reason === "bad_request" && Object.keys(runtime).length && RUNTIME_REFUSED.test(r.detail ?? "")) {
            log(`flight start for ${id}: mupot refused the worker runtime (${r.detail}); retrying without harness/model`);
            r = await call({ ...base, op: "start", clientRequestId: id, body: plain });
          }
          if (r.ok && r.live === false) {
            flights[id] = { flight_id: r.flight_id, skipped: "held", at: now() }; // clearance held it; not in the air, so never landed
            log(`flight ${r.flight_id} for dispatch ${id} is HELD by mupot clearance; not landed from here`);
          } else if (r.ok) {
            flights[id] = { flight_id: r.flight_id, landed: false, task_ids: m.taskIds };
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
        }
        // A flight waiting on a task in review is re-read even after its dispatch leaves worker-list
        // (a workspace cleanup or an Orca restart). A dispatch still listed was handled above.
        const listedNow = new Set(rows.map((w) => w?.dispatchId));
        for (const [id, known] of Object.entries(flights)) {
          if (known?.reviewWait && known.flight_id && !known.landed && !listedNow.has(id)) {
            if (await settleBare(id, known, known.settleSeen?.state ?? "failed", out)) store.save(flights);
          }
        }
        // Pending lands retry from the stored outcome, independent of the worker still being listed.
        for (const [id, known] of Object.entries(flights)) {
          if (known?.landed === "pending" && now() >= (known.nextAt ?? 0)) {
            await land(id, known, out);
            store.save(flights);
          }
        }
        // Prune settled entries (landed / refused / skipped) older than the retention, never one whose
        // dispatch is still listed (it would be re-evaluated and could be resent). Only from a complete
        // listing: a dispatch on an unread page is not "gone".
        if (!complete) return out;
        const listed = listedNow;
        for (const id of unknownWarned.keys()) if (!listed.has(id)) unknownWarned.delete(id);
        let pruned = false;
        for (const [id, known] of Object.entries(flights)) {
          const final = known?.landed === true || known?.landed === "refused" || known?.skipped;
          if (!final || listed.has(id)) continue;
          if (typeof known.at !== "number") { known.at = now(); pruned = true; } // legacy entry: start its clock, and save it
          else if (now() - known.at > RETAIN_MS) { delete flights[id]; pruned = true; }
        }
        if (pruned) store.save(flights);
      } catch (e) {
        out.errors++;
        log(`flight tick failed: ${e.message}`);
      } finally {
        running = false;
      }
      return out;
    },
  };
}
