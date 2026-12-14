// A dispatch that reads failed with no outcome (held past the grace) is checked against the flight's mupot
// task(s) before it lands failed. 0.2.3 read them with task_get and a seat token file; seats that sign in through
// their harness have no such token, so a finished flight could still land failed. 0.2.4 reads each
// task through mupot's host-signed task-status door (#2608) with the host key, and handles mupot's 409
// flight_tasks_complete (a failed land over finished work) by landing succeeded instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeFlightReporter, taskAnswerClass, FAILED_GRACE_MS } from "../lib/flights.mjs";
import { callFlightEndpoint, canonicalFlightMessage, parseTaskStatusAnswer } from "../lib/flights-client.mjs";

const T1 = "11111111-2222-3333-4444-555555555555";
const T2 = "22222222-3333-4444-5555-666666666666";
const TXT = `Do thing\nmupot-agent:agent-helper\nmupot-task:${T1}\n`;
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

// The answer mupot gives for one task. `complete` follows the governed land's rule unless set.
const answer = (flight_id, task_id, task_status, extra = {}) => ({
  ok: true, flight_id, task_id, flight_status: "running", flight_cancelled: false, task_status,
  latest_verdict: task_status === "approved" ? "approved" : null, complete: task_status === "approved", ...extra,
});

// A fake mupot after #2608: verifies every signature (op from the route), answers task-status from `tasks`
// (task id -> answer fields, or a [httpStatus, body] / "network" override), and, like M3, refuses a failed land
// with 409 flight_tasks_complete when every task of the flight is complete.
function fakeMupot({ tasks, landReply } = {}) {
  const calls = [];
  let flight = null;
  const fetchImpl = async (url, init) => {
    const op = url.split("/").pop();
    const req = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, undefined, "no bearer, ever");
    const msg = canonicalFlightMessage({ tenant: "t", host_agent_id: req.host_agent_id, op, client_request_id: req.client_request_id, ts: req.ts, nonce: req.nonce, payload: req.payload });
    assert.ok(crypto.verify(null, msg, publicKey, Buffer.from(req.sig, "base64url")), `bad signature for ${op}`);
    const p = JSON.parse(req.payload);
    calls.push({ op, crid: req.client_request_id, p });
    const reply = (status, o) => ({ ok: status < 300, status, text: async () => (typeof o === "string" ? o : JSON.stringify(o)) });
    if (op === "start") {
      flight = { id: "fv", task_ids: p.task_ids, status: "running" };
      return reply(201, { ok: true, flight: { id: "fv", status: "running", live: true } });
    }
    if (op === "task-status") {
      const t = tasks[p.task_id];
      if (t === "network") throw new TypeError("fetch failed");
      if (Array.isArray(t)) return reply(t[0], t[1]);
      if (!t) return reply(404, { error: "flight_not_found" });
      return reply(200, { ...answer(p.flight_id, p.task_id, t.task_status), flight_status: flight?.status ?? "running", ...t });
    }
    if (op === "land") {
      if (landReply) { const lr = landReply(p); if (lr) return reply(lr[0], lr[1]); }
      const ids = flight?.task_ids ?? [T1];
      const allComplete = ids.every((id) => tasks[id] && !Array.isArray(tasks[id]) && typeof tasks[id] === "object" && (tasks[id].complete ?? tasks[id].task_status === "approved"));
      if (p.outcome === "failed" && allComplete) return reply(409, { error: "flight_tasks_complete", flight_id: p.flight_id, flight_status: "running", next_step: "land succeeded" });
      if (flight) flight.status = p.outcome === "succeeded" ? "landed" : "failed";
      return reply(200, { ok: true, flight_id: p.flight_id, outcome: p.outcome, status: flight?.status });
    }
    return reply(404, "Not Found");
  };
  return { fetchImpl, calls, lands: () => calls.filter((c) => c.op === "land").map((c) => c.p.outcome), reads: () => calls.filter((c) => c.op === "task-status").map((c) => c.p.task_id) };
}

// One flight started, then its dispatch reads bare `failed` from the next tick on.
function setup({ tasks = {}, text = TXT, initial, landReply } = {}) {
  let clock = 1_000_000;
  let mem = structuredClone(initial ?? {});
  const logs = [];
  const m = fakeMupot({ tasks, landReply });
  const w = { list: [{ dispatchId: "ctx_v", state: "ready", outcome: "in_progress", host: "local" }] };
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => text }, api: "https://pot.example", tenant: "t", hostAgentId: "orca-host", key: privateKey, agentId: "agent-helper", store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, minGapMs: 0, now: () => clock, log: (l) => logs.push(l), fetchImpl: m.fetchImpl });
  const tick = (ms = 0) => ((clock += ms), r.tick());
  // Start the flight, flip the dispatch to bare failed, and run the grace out (first sighting + 120s).
  const toGraceEnd = async () => {
    if (!initial) await tick();
    w.list = [{ dispatchId: "ctx_v", state: "failed", host: "local" }];
    await tick();
    return tick(FAILED_GRACE_MS);
  };
  return { w, tasks, m, logs, mem: () => mem, tick, toGraceEnd };
}

test("complete: the bare failed dispatch lands succeeded; the read is a host-signed task-status for this flight and task", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "approved" } } });
  assert.deepEqual(await h.toGraceEnd(), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(h.m.lands(), ["succeeded"]);
  const read = h.m.calls.find((c) => c.op === "task-status");
  assert.deepEqual(read.p, { flight_id: "fv", task_id: T1 }, "exactly flight_id and task_id");
  assert.equal(read.crid, "ctx_v:status");
  assert.equal(h.mem().ctx_v.outcome, "succeeded");
  assert.ok(h.logs.some((l) => l.includes(`mupot task ${T1} is complete; landing succeeded`)));
  // An ungated `done` is complete too (mupot's flag, not seatlink's guess).
  const d = setup({ tasks: { [T1]: { task_status: "done", complete: true } } });
  assert.equal((await d.toGraceEnd()).landed, 1);
  assert.deepEqual(d.m.lands(), ["succeeded"]);
});

test("in review: no failed landing; the flight waits, re-reads with backoff, then lands succeeded once complete", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "review" } } });
  assert.deepEqual(await h.toGraceEnd(), { started: 0, landed: 0, errors: 0 });
  assert.deepEqual(h.m.lands(), []);
  assert.equal(h.m.reads().length, 1);
  assert.equal(h.mem().ctx_v.landed, false);
  assert.equal(h.mem().ctx_v.reviewWait.checks, 1);
  assert.ok(h.logs.some((l) => l.includes(`mupot task ${T1} is in review; not landing failed`)));
  await h.tick(29_000);
  assert.equal(h.m.reads().length, 1, "no re-read inside 30s");
  await h.tick(2_000);
  assert.equal(h.m.reads().length, 2, "re-read after 30s");
  await h.tick(59_000);
  assert.equal(h.m.reads().length, 2, "then 60s");
  assert.deepEqual(h.m.lands(), [], "still in review: never landed failed");
  h.tasks[T1] = { task_status: "approved" };
  assert.deepEqual(await h.tick(2_000), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(h.m.lands(), ["succeeded"]);
  assert.equal(h.mem().ctx_v.reviewWait, undefined);
  assert.equal(h.logs.filter((l) => l.includes("in review")).length, 1, "the wait is logged once");
  assert.deepEqual(await h.tick(700_000), { started: 0, landed: 0, errors: 0 }, "landed once");
});

test("submitted but its approving verdict not in yet (gated done, approved without verdict): waits like review", async () => {
  for (const t of [{ task_status: "done", complete: false }, { task_status: "approved", latest_verdict: null, complete: false }, { task_status: "review", latest_verdict: "rejected" }]) {
    const h = setup({ tasks: { [T1]: t } });
    assert.equal((await h.toGraceEnd()).landed, 0, JSON.stringify(t));
    assert.deepEqual(h.m.lands(), [], JSON.stringify(t));
    assert.ok(h.mem().ctx_v.reviewWait, JSON.stringify(t));
  }
});

test("unchanged failed path: rejected, open, in_progress, blocked land failed as before", async () => {
  for (const status of ["rejected", "open", "in_progress", "blocked"]) {
    const h = setup({ tasks: { [T1]: { task_status: status, latest_verdict: status === "rejected" ? "rejected" : null } } });
    assert.deepEqual(await h.toGraceEnd(), { started: 0, landed: 1, errors: 0 }, status);
    assert.deepEqual(h.m.lands(), ["failed"], status);
    assert.ok(h.logs.some((l) => l.includes(`mupot task ${T1} is ${status}; landing failed`)), status);
  }
});

test("route error or an answer seatlink cannot trust: the unchanged failed path (never succeeded), reason logged", async () => {
  const cases = [
    ["old mupot, no route", [404, "Not Found"], "http_404"],
    ["not readable", [404, { error: "flight_not_found" }], "flight_not_found"],
    ["grant revoked", [403, { error: "not_granted" }], "not_granted"],
    ["grant read down", [503, { error: "grant_check_unavailable" }], "grant_check_unavailable"],
    ["unknown vocabulary", [503, { error: "status_unavailable" }], "status_unavailable"],
    ["bad signature", [401, { error: "unauthorized" }], "unauthorized"],
    ["network", "network", "network"],
    ["non-JSON 200", [200, "<html>proxy</html>"], "bad_response"],
    ["echoes another task", [200, answer("fv", T2, "approved")], "bad_response"],
    ["echoes another flight", [200, answer("f-other", T1, "approved")], "bad_response"],
    ["unknown task status", [200, answer("fv", T1, "cancelled", { complete: true })], "bad_response"],
    ["unknown flight status", [200, answer("fv", T1, "approved", { flight_status: "gone" })], "bad_response"],
    ["complete not a boolean", [200, answer("fv", T1, "approved", { complete: "true" })], "bad_response"],
    ["ok missing", [200, { ...answer("fv", T1, "approved"), ok: undefined }], "bad_response"],
  ];
  for (const [label, t, reason] of cases) {
    const h = setup({ tasks: { [T1]: t } });
    assert.deepEqual(await h.toGraceEnd(), { started: 0, landed: 1, errors: 0 }, label);
    assert.deepEqual(h.m.lands(), ["failed"], label);
    assert.ok(h.logs.some((l) => l.includes(`could not be read (${reason}); landing failed`)), `${label}: ${h.logs.join(" | ")}`);
  }
});

test("409 flight_tasks_complete: a refused failed land lands succeeded instead, once", async () => {
  // The read is refused (so seatlink takes the failed path), but every task is in fact complete: mupot (M3)
  // refuses the failed land, and seatlink lands succeeded instead.
  const x = setup({
    tasks: { [T1]: [503, { error: "grant_check_unavailable" }] },
    landReply: (p) => (p.outcome === "failed" ? [409, { error: "flight_tasks_complete", flight_id: p.flight_id, flight_status: "running", next_step: "land succeeded" }] : null),
  });
  assert.deepEqual(await x.toGraceEnd(), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(x.m.lands(), ["failed", "succeeded"]);
  assert.equal(x.mem().ctx_v.outcome, "succeeded");
  assert.equal(x.mem().ctx_v.landed, true);
  assert.ok(x.logs.some((l) => l.includes("flight_tasks_complete); landing succeeded instead")));
  assert.deepEqual(await x.tick(700_000), { started: 0, landed: 0, errors: 0 }, "landed once");
});

test("409 flight_tasks_complete also covers an explicit failed outcome; a succeeded land then pending is retried as succeeded", async () => {
  let clock = 1_000_000;
  let mem = {};
  let gates = "incomplete";
  const m = fakeMupot({
    tasks: { [T1]: { task_status: "approved" } },
    landReply: (p) => {
      if (p.outcome === "failed") return [409, { error: "flight_tasks_complete", flight_id: p.flight_id, flight_status: "running", next_step: "land succeeded" }];
      if (gates === "incomplete") return [409, { error: "land_requires_independent_verdict", task_ids: [T1], next_step: "wait" }];
      return null;
    },
  });
  const w = { list: [{ dispatchId: "ctx_x", state: "ready", outcome: "in_progress", host: "local" }] };
  const logs = [];
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT }, api: "https://pot.example", tenant: "t", hostAgentId: "orca-host", key: privateKey, agentId: "agent-helper", store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, minGapMs: 0, now: () => clock, log: (l) => logs.push(l), fetchImpl: m.fetchImpl });
  await r.tick();
  w.list = [{ dispatchId: "ctx_x", state: "stopped", outcome: "failed", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, "explicit failed -> 409 tasks complete -> succeeded -> pending");
  assert.deepEqual(m.lands(), ["failed", "succeeded"]);
  assert.equal(mem.ctx_x.landed, "pending");
  assert.equal(mem.ctx_x.outcome, "succeeded");
  gates = "done";
  w.list = [];
  clock += 31_000;
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(m.lands(), ["failed", "succeeded", "succeeded"], "the pending retry sends succeeded, never failed again");
});

test("the flight watchdog: a flight mupot already failed, cancelled or landed settles locally and nothing is sent", async () => {
  for (const [fs_, cancelled, want] of [["failed", false, "failed"], ["failed", true, "cancelled"], ["landed", false, "landed"]]) {
    const h = setup({ tasks: { [T1]: { task_status: "review" } } });
    await h.toGraceEnd();
    assert.ok(h.mem().ctx_v.reviewWait, "waiting first");
    h.tasks[T1] = { task_status: "review", flight_status: fs_, flight_cancelled: cancelled };
    assert.deepEqual(await h.tick(31_000), { started: 0, landed: 0, errors: 0 }, want);
    assert.deepEqual(h.m.lands(), [], `${want}: no land sent`);
    assert.equal(h.mem().ctx_v.landed, true, want);
    assert.equal(h.mem().ctx_v.settled, want);
    assert.equal(h.mem().ctx_v.reviewWait, undefined, want);
    assert.ok(h.logs.some((l) => l.includes(`mupot already shows it ${want}`)), want);
    const n = h.m.reads().length;
    await h.tick(700_000);
    assert.equal(h.m.reads().length, n, `${want}: never read again`);
  }
});

test("several tasks: complete + review waits; review + rejected lands failed; all complete lands succeeded", async () => {
  const two = `mupot-agent:agent-helper\nmupot-task:${T1}\nmupot-task:${T2}\n`;
  const a = setup({ text: two, tasks: { [T1]: { task_status: "approved" }, [T2]: { task_status: "review" } } });
  assert.equal((await a.toGraceEnd()).landed, 0);
  assert.ok(a.mem().ctx_v.reviewWait);
  a.tasks[T2] = { task_status: "approved" };
  assert.equal((await a.tick(31_000)).landed, 1);
  assert.deepEqual(a.m.lands(), ["succeeded"]);
  assert.ok(a.logs.some((l) => l.includes("its mupot tasks are complete; landing succeeded")));
  const b = setup({ text: two, tasks: { [T1]: { task_status: "review" }, [T2]: { task_status: "rejected", latest_verdict: "rejected" } } });
  assert.equal((await b.toGraceEnd()).landed, 1);
  assert.deepEqual(b.m.lands(), ["failed"]);
  const c = setup({ text: two, tasks: { [T1]: { task_status: "review" }, [T2]: [503, { error: "grant_check_unavailable" }] } });
  assert.equal((await c.toGraceEnd()).landed, 1, "a read error on any task: the failed path");
  assert.deepEqual(c.m.lands(), ["failed"]);
});

test("a waiting flight is still settled after its dispatch leaves worker-list (workspace cleanup, Orca restart)", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "review" } } });
  await h.toGraceEnd();
  h.w.list = [];
  await h.tick(31_000);
  assert.equal(h.m.reads().length, 2, "re-read without the dispatch listed");
  assert.deepEqual(h.m.lands(), []);
  h.tasks[T1] = { task_status: "approved" };
  assert.deepEqual(await h.tick(61_000), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(h.m.lands(), ["succeeded"]);
});

test("an unreadable outcome while the flight waits keeps the wait, also after the dispatch then leaves worker-list", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "review" } } });
  await h.toGraceEnd();
  h.w.list = [{ dispatchId: "ctx_v", state: "ready", host: "local" }]; // no outcome workerOutcome can read
  assert.deepEqual(await h.tick(1_000), { started: 0, landed: 0, errors: 0 });
  assert.ok(h.mem().ctx_v.reviewWait, "review wait kept");
  assert.ok(h.mem().ctx_v.settleSeen, "grace sighting kept");
  h.w.list = [];
  await h.tick(31_000);
  assert.equal(h.m.reads().length, 2, "re-read without the dispatch listed");
  assert.deepEqual(h.m.lands(), []);
  h.tasks[T1] = { task_status: "approved" };
  assert.deepEqual(await h.tick(61_000), { started: 0, landed: 1, errors: 0 });
  assert.deepEqual(h.m.lands(), ["succeeded"]);
});

test("a dispatch corrected to succeeded while the flight waits lands succeeded and drops the wait", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "review" } } });
  await h.toGraceEnd();
  h.w.list = [{ dispatchId: "ctx_v", state: "succeeded", host: "local" }];
  assert.equal((await h.tick(1_000)).landed, 1);
  assert.deepEqual(h.m.lands(), ["succeeded"]);
  assert.equal(h.mem().ctx_v.reviewWait, undefined);
});

test("a flight saved before 0.2.3 (no task_ids) recovers them from its Orca task text", async () => {
  const h = setup({ tasks: { [T1]: { task_status: "approved" } }, initial: { ctx_v: { flight_id: "fv", landed: false } } });
  assert.equal((await h.toGraceEnd()).landed, 1);
  assert.deepEqual(h.m.reads(), [T1]);
  assert.deepEqual(h.m.lands(), ["succeeded"]);
});

test("the start saves the flight's task ids", async () => {
  const h = setup();
  await h.tick();
  assert.deepEqual(h.mem().ctx_v.task_ids, [T1]);
});

test("taskAnswerClass follows mupot's documented precedence", () => {
  const a = (task_status, extra = {}) => answer("fv", T1, task_status, extra);
  assert.equal(taskAnswerClass(a("review", { flight_status: "landed" })), "settled");
  assert.equal(taskAnswerClass(a("approved", { flight_status: "failed" })), "settled");
  assert.equal(taskAnswerClass(a("open", { flight_status: "held" })), "settled");
  assert.equal(taskAnswerClass(a("done", { complete: true, latest_verdict: "rejected" })), "complete", "an ungated done is complete even with an old rejection");
  assert.equal(taskAnswerClass(a("approved")), "complete");
  for (const s of ["review"]) assert.equal(taskAnswerClass(a(s)), "wait");
  assert.equal(taskAnswerClass(a("done", { complete: false })), "wait");
  assert.equal(taskAnswerClass(a("approved", { complete: false, latest_verdict: null })), "wait");
  for (const s of ["open", "in_progress", "blocked", "rejected"]) assert.equal(taskAnswerClass(a(s)), "failed", s);
  assert.equal(taskAnswerClass(a("running", { flight_status: "waiting" })), "failed", "an unknown task status never waits or succeeds");
});

test("parseTaskStatusAnswer: only an answer that echoes the ids, in the documented vocabulary", () => {
  const ids = { flight_id: "fv", task_id: T1 };
  const good = answer("fv", T1, "review", { latest_verdict: "rejected" });
  assert.deepEqual(parseTaskStatusAnswer(good, ids), { flight_status: "running", flight_cancelled: false, task_status: "review", latest_verdict: "rejected", complete: false });
  for (const bad of [null, "x", { ...good, ok: false }, { ...good, flight_id: "f2" }, { ...good, task_id: T2 }, { ...good, flight_status: "cancelled" }, { ...good, flight_cancelled: 0 }, { ...good, task_status: "failed" }, { ...good, latest_verdict: "maybe" }, { ...good, latest_verdict: undefined }, { ...good, complete: 1 }]) {
    assert.equal(parseTaskStatusAnswer(bad, ids), null, JSON.stringify(bad));
  }
});

test("client: task-status signs op task-status to /api/fleet/flights/task-status; a failed land 409 flight_tasks_complete is tasksComplete", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    seen.push({ url, req, headers: init.headers });
    const op = url.split("/").pop();
    assert.ok(crypto.verify(null, canonicalFlightMessage({ tenant: "t", host_agent_id: "h", op, client_request_id: req.client_request_id, ts: req.ts, nonce: req.nonce, payload: req.payload }), publicKey, Buffer.from(req.sig, "base64url")));
    const p = JSON.parse(req.payload);
    if (op === "task-status") return { ok: true, status: 200, text: async () => JSON.stringify(answer(p.flight_id, p.task_id, "approved")) };
    return { ok: false, status: 409, text: async () => JSON.stringify({ error: "flight_tasks_complete", flight_id: p.flight_id, flight_status: "running", next_step: "x" }) };
  };
  const base = { api: "https://pot.example/", tenant: "t", hostAgentId: "h", key: privateKey, fetchImpl };
  const r = await callFlightEndpoint({ ...base, op: "task-status", clientRequestId: "ctx_1:status", body: { flight_id: "fv", task_id: T1 } });
  assert.deepEqual(r, { ok: true, answer: { flight_status: "running", flight_cancelled: false, task_status: "approved", latest_verdict: "approved", complete: true } });
  assert.equal(seen[0].url, "https://pot.example/api/fleet/flights/task-status");
  assert.equal(seen[0].headers.Authorization, undefined);
  // A start/land signature does not verify as task-status: the op is a signed line.
  const landMsg = canonicalFlightMessage({ tenant: "t", host_agent_id: "h", op: "land", client_request_id: seen[0].req.client_request_id, ts: seen[0].req.ts, nonce: seen[0].req.nonce, payload: seen[0].req.payload });
  assert.equal(crypto.verify(null, landMsg, publicKey, Buffer.from(seen[0].req.sig, "base64url")), false);
  const l = await callFlightEndpoint({ ...base, op: "land", clientRequestId: "ctx_1:land", body: { flight_id: "fv", outcome: "failed" } });
  assert.equal(l.ok, false);
  assert.equal(l.reason, "flight_tasks_complete");
  assert.equal(l.tasksComplete, true);
  assert.equal(l.retry, false);
  assert.equal(l.pending, undefined, "not a governed pending code");
});

test("service.mjs: the read signs with the host key; no token file, no /mcp call", async () => {
  const { createSeatlink } = await import("../lib/service.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tvs-"));
  const keyFile = path.join(dir, "host.key");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, body, auth: init?.headers?.Authorization });
    const res = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
    if (url.endsWith("/api/fleet/flights/task-status")) {
      const p = JSON.parse(body.payload);
      return res(200, answer(p.flight_id, p.task_id, "approved"));
    }
    if (url.endsWith("/api/fleet/flights/land")) return res(200, { ok: true, flight_id: JSON.parse(body.payload).flight_id });
    return res(404, {});
  };
  // A flight already in the air whose dispatch has read bare failed for well past the grace. The seat has no token file.
  let mem = { ctx_w: { flight_id: "fw", landed: false, task_ids: [T1], settleSeen: { state: "failed", at: 0 } } };
  const logs = [];
  const svc = createSeatlink({
    config: { mupot_api_url: "https://pot.example", mupot_tenant: "t", stream_watch_ms: 0, fleets: [{ name: "f", host: "mac", mode: "observe", flight_reporting: true, flight_agent_id: "agent-helper", host_agent_id: "orca-host", host_key_file: keyFile, seats: [{ seat: "helper", mupot_agent_id: "agent-helper", enabled: false }] }] },
    orca: { listWorkers: async () => ({ workers: [{ dispatchId: "ctx_w", state: "failed", host: "local" }] }), workerTaskText: async () => TXT },
    registry: { lookup: () => null }, state: { flightStore: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, getCursor: () => 0, setCursor() {}, receipt() {} },
    host: "mac", log: (l) => logs.push(l), herdrRunning: () => false, fetchImpl,
  });
  await svc.start();
  for (let i = 0; i < 100 && mem.ctx_w.landed !== true; i++) await new Promise((r) => setTimeout(r, 10));
  svc.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  const read = calls.find((c) => c.url.endsWith("/api/fleet/flights/task-status"));
  assert.ok(read, `task-status read made; logs: ${logs.join(" | ")}`);
  assert.equal(read.auth, undefined, "no bearer");
  assert.equal(read.body.host_agent_id, "orca-host");
  assert.equal(read.body.client_request_id, "ctx_w:status");
  assert.deepEqual(JSON.parse(read.body.payload), { flight_id: "fw", task_id: T1 });
  assert.equal(calls.some((c) => c.url.endsWith("/mcp")), false, "no token-based task_get");
  assert.equal(logs.some((l) => l.includes("no mupot token")), false);
  assert.equal(mem.ctx_w.landed, true);
  assert.equal(mem.ctx_w.outcome, "succeeded");
});
