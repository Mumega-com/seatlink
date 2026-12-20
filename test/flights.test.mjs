import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { callFlightEndpoint, canonicalFlightMessage } from "../lib/flights-client.mjs";
import { makeFlightReporter, landOutcome, workerOutcome, workerRows, clampFailedGrace, workerRuntime } from "../lib/flights.mjs";
import { makeOrca } from "../lib/orca.mjs";

const TXT = "Do thing\nmupot-agent:agent-helper\nmupot-task:11111111-2222-3333-4444-555555555555\n";
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

// Fake mupot per docs/fleet/fleet-flights.md: verifies the envelope + signature, is idempotent on start,
// only lands flights it created, refuses reused nonces.
// `startKeys`: the start payload keys this mupot accepts. An OLD mupot (before the harness/model fields) knows only the first four and
// answers like the real one: 400 bad_request "unknown payload field: <key>". The current one also takes harness/model.
const NEW_START_KEYS = ["agent_id", "goal", "title", "task_ids", "harness", "model"];
// `taskStatus(p)`: the task-status answer as [status, body]. Without it the fake is a mupot older than #2608: the
// route is not there (404, no JSON), so a bare failed dispatch lands failed exactly as before seatlink 0.2.4.
function fakeMupot({ startKeys = NEW_START_KEYS, taskStatus = null } = {}) {
  const flights = new Map(); // client_request_id -> {id, payload, status}
  const calls = [];
  const nonces = new Set();
  const fetchImpl = async (url, init) => {
    const op = url.split("/").pop();
    assert.ok(url.endsWith(`/api/fleet/flights/${op}`));
    const req = JSON.parse(init.body);
    assert.deepEqual(Object.keys(req).sort(), ["client_request_id", "host_agent_id", "nonce", "payload", "sig", "ts"]);
    assert.equal(typeof req.payload, "string");
    assert.equal(init.headers.Authorization, undefined, "no bearer");
    const msg = canonicalFlightMessage({ tenant: "t", host_agent_id: req.host_agent_id, op, client_request_id: req.client_request_id, ts: req.ts, nonce: req.nonce, payload: req.payload });
    assert.ok(crypto.verify(null, msg, publicKey, Buffer.from(req.sig, "base64url")), "bad signature");
    const reply = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
    if (nonces.has(req.nonce)) return reply(409, { error: "replay" });
    nonces.add(req.nonce);
    const p = JSON.parse(req.payload);
    calls.push({ op, req, p });
    if (op === "start") {
      const extra = Object.keys(p).find((k) => !startKeys.includes(k));
      if (extra) return reply(400, { error: "bad_request", detail: `unknown payload field: ${extra}` });
      const ex = flights.get(req.client_request_id);
      if (ex) return ex.payload === req.payload ? reply(200, { ok: true, idempotent_replay: true, flight: { id: ex.id, live: true } }) : reply(409, { error: "client_request_id_conflict" });
      const id = `f-${flights.size + 1}`;
      flights.set(req.client_request_id, { id, payload: req.payload, status: "running" });
      return reply(201, { ok: true, flight: { id, status: "running", live: true } });
    }
    if (op === "task-status") {
      if (!taskStatus) return { ok: false, status: 404, text: async () => "Not Found" };
      const [status, body] = taskStatus(p);
      return reply(status, body);
    }
    const f = [...flights.values()].find((x) => x.id === p.flight_id);
    if (!f) return reply(404, { error: "flight_not_found" });
    f.status = p.outcome;
    return reply(200, { ok: true, flight_id: f.id, outcome: p.outcome, status: p.outcome === "succeeded" ? "landed" : "failed" });
  };
  return { fetchImpl, flights, calls };
}

function harness(workersRef, extra = {}, mupotOpts = {}) {
  const m = fakeMupot(mupotOpts);
  let mem = {};
  const store = { load: () => mem, save: (v) => { mem = structuredClone(v); } };
  const logs = [];
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: workersRef.list }), workerTaskText: async (id) => workersRef.text?.[id] ?? TXT }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store, log: (l) => logs.push(l), fetchImpl: m.fetchImpl, minGapMs: 0, ...extra });
  return { m, r, store, logs };
}

test("worker start creates a flight; done lands it; replay does nothing", async () => {
  const w = { list: [{ dispatchId: "ctx_1", taskId: "task_1", outcome: "in_progress", agent: "claude/x", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, "already started: no second start");
  assert.deepEqual(JSON.parse(m.flights.get("ctx_1").payload).agent_id, "agent-helper");
  assert.deepEqual(JSON.parse(m.flights.get("ctx_1").payload).task_ids, ["11111111-2222-3333-4444-555555555555"]);
  w.list = [{ ...w.list[0], outcome: "succeeded", state: "succeeded" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.equal(m.flights.get("ctx_1").status, "succeeded");
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 });
  assert.equal(m.calls.length, 2);
});

test("history already settled is never started; unknown flights are never landed", async () => {
  const w = { list: [{ dispatchId: "old", outcome: "succeeded", host: "local" }, { dispatchId: "rem", outcome: "in_progress", host: "remote" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 });
  assert.equal(m.calls.length, 0);
});

test("a transient start failure retries on the next tick and lands once", async () => {
  const w = { list: [{ dispatchId: "ctx_2", outcome: "in_progress", host: "local" }] };
  const m = fakeMupot();
  let down = true;
  const fetchImpl = async (u, i) => (down ? { ok: false, status: 503, text: async () => "{}" } : m.fetchImpl(u, i));
  let mem = {};
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, fetchImpl, minGapMs: 0, now: () => clock });
  let clock = 1_000_000;
  assert.equal((await r.tick()).errors, 1);
  down = false;
  assert.equal((await r.tick()).started, 0, "backing off: not retried yet");
  clock += 31_000;
  assert.equal((await r.tick()).started, 1);
});

test("a refused land is final for that dispatch; failure maps to failed/cancelled", async () => {
  assert.equal(landOutcome("succeeded"), "succeeded");
  assert.equal(landOutcome("cancelled"), "failed", "mupot knows only succeeded|failed");
  assert.equal(landOutcome("failed"), "failed");
  const w = { list: [{ dispatchId: "ctx_3", outcome: "in_progress", host: "local" }] };
  const { m, r, store } = harness(w);
  await r.tick();
  m.flights.clear(); // mupot refuses (flight_not_found)
  w.list = [{ dispatchId: "ctx_3", outcome: "failed", host: "local" }];
  assert.equal((await r.tick()).errors, 1);
  assert.equal(store.load().ctx_3.landed, "refused");
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 });
});

test("client: unconfigured and network errors never throw or leak the key", async () => {
  assert.equal((await callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: null, op: "start", clientRequestId: "a", body: {} })).reason, "not_configured");
  const r = await callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "start", clientRequestId: "a", body: {}, fetchImpl: async () => { throw new Error("boom"); } });
  assert.deepEqual(r, { ok: false, reason: "network", retry: true });
  assert.equal((await callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "start", clientRequestId: "bad id!", body: {} })).reason, "bad_client_request_id");
});

test("no marker = no flight, logged once, never guessed", async () => {
  const w = { list: [{ dispatchId: "ctx_9", outcome: "in_progress", host: "local" }], text: { ctx_9: "plain task, mentions task_123 and quotes mupot-task:11111111-2222-3333-4444-555555555555 inline" } };
  const { m, r, logs } = harness(w);
  assert.equal((await r.tick()).started, 0);
  await r.tick();
  assert.equal(m.calls.length, 0);
  assert.equal(logs.filter((l) => /no flight started/.test(l)).length, 1);
});

test("markers: deduped, lowercased, capped at 50", async () => {
  const { taskMarkers } = await import("../lib/flights.mjs");
  const u = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
  assert.deepEqual(taskMarkers(`mupot-task:${u(1).toUpperCase()}\nmupot-task:${u(1)}`), [u(1)]);
  assert.deepEqual(taskMarkers(`see mupot-task:${u(1)} inline\n> mupot-task:${u(2)}`), [], "only whole dedicated lines count");
  assert.equal(taskMarkers(Array.from({ length: 60 }, (_, i) => `mupot-task:${u(i)}`).join("\n")).length, 50);
});

test("land 409 flight_tasks_incomplete stays pending, retries on later ticks with backoff, then lands", async () => {
  const w = { list: [{ dispatchId: "ctx_4", outcome: "in_progress", host: "local" }] };
  let t = 1_000_000, incomplete = true;
  const calls = [];
  const call = async (a) => {
    calls.push(a.op);
    if (a.op === "start") return { ok: true, flight_id: "f-9" };
    return incomplete ? { ok: false, reason: "flight_tasks_incomplete", pending: true, retry: false } : { ok: true, flight_id: "f-9" };
  };
  let mem = {};
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT }, api: "x", tenant: "t", hostAgentId: "h", key: privateKey, agentId: "agent-helper", store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, minGapMs: 0, now: () => t, call });
  await r.tick();
  w.list = [{ ...w.list[0], outcome: "succeeded" }];
  await r.tick();
  assert.equal(mem.ctx_4.landed, "pending");
  await r.tick(); // too soon: no retry
  assert.deepEqual(calls, ["start", "land"]);
  t += 31_000;
  await r.tick(); // still incomplete: backoff doubles
  assert.equal(calls.length, 3);
  t += 40_000; // < 60s
  await r.tick();
  assert.equal(calls.length, 3);
  t += 30_000;
  incomplete = false;
  w.list = []; // worker no longer listed: retry still runs from the stored outcome
  assert.equal((await r.tick()).landed, 1);
  assert.equal(mem.ctx_4.landed, true);
});

test("client maps 409 flight_tasks_incomplete to pending", async () => {
  const r = await callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "land", clientRequestId: "a", body: {}, fetchImpl: async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ error: "flight_tasks_incomplete" }) }) });
  assert.deepEqual(r, { ok: false, reason: "flight_tasks_incomplete", pending: true, retry: false });
});

test("start sends a well-formed payload: lone surrogate and control chars are cleaned", async () => {
  const { cleanText } = await import("../lib/flights-client.mjs");
  const x = cleanText("a\ud800b\u0000c\n");
  assert.equal(x, "a\ufffdbc\n");
  assert.equal(x.isWellFormed(), true);
});

test("every governed land refusal is pending; flight_not_live is final; replay/503 are retryable; held flight is never landed", async () => {
  const mk = (status, error) => async () => ({ ok: false, status, text: async () => JSON.stringify({ error, task_ids: ["t"], next_step: "x" }) });
  const land = (fetchImpl) => callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "land", clientRequestId: "a", body: {}, fetchImpl });
  for (const c of ["flight_tasks_incomplete", "land_requires_result_submission", "land_requires_independent_verdict", "flight_transition_conflict"]) assert.equal((await land(mk(409, c))).pending, true, c);
  assert.deepEqual(await land(mk(409, "flight_not_live")), { ok: false, reason: "flight_not_live", retry: false });
  assert.equal((await land(mk(409, "replay"))).retry, true);
  assert.equal((await land(mk(503, "agent_check_unavailable"))).retry, true);
  assert.equal((await land(mk(403, "not_granted"))).retry, false);
  const w = { list: [{ dispatchId: "ctx_h", outcome: "in_progress", host: "local" }] };
  let mem = {};
  const call = async (a) => (a.op === "start" ? { ok: true, flight_id: "fh", live: false } : assert.fail("must not land"));
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT }, api: "x", tenant: "t", hostAgentId: "h", key: privateKey, agentId: "agent-helper", store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, minGapMs: 0, call });
  await r.tick();
  w.list = [{ ...w.list[0], outcome: "succeeded" }];
  await r.tick();
  assert.equal(mem.ctx_h.skipped, "held");
});

function reporter({ workers, text = TXT, call, taskText, agentId = "agent-helper" }) {
  let mem = {};
  let clock = 1_000_000;
  const logs = [];
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: workers.list }), workerTaskText: taskText ?? (async () => text) }, api: "x", tenant: "t", hostAgentId: "h", key: privateKey, agentId, store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, minGapMs: 0, now: () => clock, call, log: (l) => logs.push(l) });
  return { r, mem: () => mem, logs, tick: (ms = 0) => ((clock += ms), r.tick()) };
}

test("P2: a permanent start refusal is persisted and never resent", async () => {
  for (const reason of ["not_granted", "flight_task_not_found", "flight_task_already_done", "client_request_id_conflict"]) {
    let n = 0;
    const h = reporter({ workers: { list: [{ dispatchId: "ctx_r", outcome: "in_progress", host: "local" }] }, call: async () => (n++, { ok: false, reason, retry: false }) });
    await h.tick();
    await h.tick(700_000);
    await h.tick(700_000);
    assert.equal(n, 1, reason);
    assert.equal(h.mem().ctx_r.skipped, `refused:${reason}`);
  }
});

test("P2: a retryable start failure backs off 30s, 60s, ... capped at 10min", async () => {
  let n = 0;
  const h = reporter({ workers: { list: [{ dispatchId: "ctx_b", outcome: "in_progress", host: "local" }] }, call: async () => (n++, { ok: false, reason: "network", retry: true }) });
  await h.tick();
  await h.tick(29_000);
  assert.equal(n, 1);
  await h.tick(2_000); // 31s
  assert.equal(n, 2);
  await h.tick(59_000);
  assert.equal(n, 2);
  await h.tick(2_000); // 61s later
  assert.equal(n, 3);
  for (let i = 0; i < 8; i++) await h.tick(700_000);
  assert.ok(h.mem().ctx_b.nextAt - 1_000_000 > 0);
});

test("P2: a failed task read is retried, not read as 'no marker'; a successful read without marker is final", async () => {
  let fail = true, reads = 0, calls = 0;
  const h = reporter({ workers: { list: [{ dispatchId: "ctx_c", outcome: "in_progress", host: "local" }] }, taskText: async () => { reads++; if (fail) throw new Error("cli down"); return TXT; }, call: async () => (calls++, { ok: true, flight_id: "fc", live: true }) });
  await h.tick();
  assert.equal(h.mem().ctx_c.skipped, undefined);
  assert.equal(calls, 0);
  fail = false;
  await h.tick(31_000);
  assert.equal(calls, 1);
  assert.equal(h.mem().ctx_c.flight_id, "fc");
});

test("P2: only this seat's workers; the mupot-agent line must match", async () => {
  let calls = 0;
  const h = reporter({ workers: { list: [{ dispatchId: "ctx_o", outcome: "in_progress", host: "local" }] }, text: "mupot-agent:someone-else\nmupot-task:11111111-2222-3333-4444-555555555555", call: async () => (calls++, { ok: true, flight_id: "x", live: true }) });
  await h.tick();
  assert.equal(calls, 0);
  assert.equal(h.mem().ctx_o.skipped, "not_this_seat");
});

test("P2: a retryable land failure retries from saved state after the worker leaves worker-list", async () => {
  const w = { list: [{ dispatchId: "ctx_l", outcome: "in_progress", host: "local" }] };
  let lands = 0, ok = false;
  const h = reporter({ workers: w, call: async (a) => (a.op === "start" ? { ok: true, flight_id: "fl", live: true } : (lands++, ok ? { ok: true, flight_id: "fl" } : { ok: false, reason: "network", retry: true })) });
  await h.tick();
  w.list = [{ dispatchId: "ctx_l", outcome: "succeeded", host: "local" }];
  await h.tick();
  assert.equal(lands, 1);
  w.list = []; // aged out of --limit 100
  ok = true;
  await h.tick(31_000);
  assert.equal(lands, 2);
  assert.equal(h.mem().ctx_l.landed, true);
});

test("P1: the reporter built THROUGH service.mjs gets flight_agent_id and starts a flight", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createSeatlink } = await import("../lib/service.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flt-"));
  const keyFile = path.join(dir, "host.key");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  const m = fakeMupot();
  let mem = {};
  const svc = createSeatlink({
    config: { mupot_api_url: "https://pot.example", mupot_tenant: "t", stream_watch_ms: 0, fleets: [{ name: "f", host: "mac", mode: "observe", flight_reporting: true, flight_agent_id: "agent-helper", host_agent_id: "orca-host", host_key_file: keyFile, seats: [] }] },
    orca: { listWorkers: async () => ({ workers: [{ dispatchId: "ctx_s", taskId: "task_1", outcome: "in_progress", host: "local", agent: "claude/x" }] }), workerTaskText: async () => TXT },
    registry: { lookup: () => null }, state: { flightStore: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, getCursor: () => 0, setCursor() {}, receipt() {} },
    host: "mac", log: () => {}, herdrRunning: () => false, fetchImpl: m.fetchImpl,
  });
  await svc.start();
  for (let i = 0; i < 50 && !m.calls.length; i++) await new Promise((r) => setTimeout(r, 10));
  svc.stop();
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0].p.agent_id, "agent-helper");
  assert.deepEqual(m.calls[0].p.task_ids, ["11111111-2222-3333-4444-555555555555"]);
  assert.equal(mem.ctx_s.flight_id, "f-1");
});

test("markers: fenced, 4-space/tab indented and NBSP-padded lines do not count; conflicting agents are ambiguous", async () => {
  const { parseMarkers } = await import("../lib/flights.mjs");
  const U = "11111111-2222-3333-4444-555555555555";
  assert.deepEqual(parseMarkers("```\nmupot-task:" + U + "\n```").taskIds, []);
  assert.deepEqual(parseMarkers("~~~\nmupot-task:" + U + "\n~~~").taskIds, []);
  assert.deepEqual(parseMarkers("    mupot-task:" + U).taskIds, []);
  assert.deepEqual(parseMarkers("\tmupot-task:" + U).taskIds, []);
  assert.deepEqual(parseMarkers("\u00a0mupot-task:" + U).taskIds, []);
  assert.deepEqual(parseMarkers("mupot-task:" + U + "\u00a0").taskIds, []);
  assert.deepEqual(parseMarkers("```\nx\n```\nmupot-task:" + U).taskIds, [U]);
  assert.deepEqual(parseMarkers("  mupot-agent:a\nmupot-agent:a").agent, "a");
  assert.equal(parseMarkers("mupot-agent:a\nmupot-agent:b").ambiguous, true);
  assert.equal(parseMarkers("mupot-agent:ambiguous").ambiguous, false);
  // a shorter fence, or a fence with an info string, does not close a longer fence
  assert.deepEqual(parseMarkers("````\n```\nmupot-task:" + U + "\n````").taskIds, []);
  assert.deepEqual(parseMarkers("```\n```js\nmupot-task:" + U + "\n```").taskIds, []);
  assert.deepEqual(parseMarkers("```\nx\n````\nmupot-task:" + U).taskIds, [U]);
});

test("ambiguous mupot-agent lines skip the worker", async () => {
  let calls = 0;
  const h = reporter({ workers: { list: [{ dispatchId: "ctx_a", outcome: "in_progress", host: "local" }] }, text: "mupot-agent:agent-helper\nmupot-agent:other\nmupot-task:11111111-2222-3333-4444-555555555555", call: async () => (calls++, { ok: true, flight_id: "x", live: true }) });
  await h.tick();
  assert.equal(calls, 0);
  assert.equal(h.mem().ctx_a.skipped, "ambiguous_agent");
});

test("flights.json is pruned: old settled entries not in worker-list go; live and listed ones stay", async () => {
  const { RETAIN_MS } = await import("../lib/flights.mjs");
  const h = reporter({ workers: { list: [{ dispatchId: "ctx_keep", outcome: "succeeded", host: "local" }] }, call: async () => ({ ok: true, flight_id: "x" }) });
  // seed through a first tick, then age
  await h.tick();
  const seeded = h.mem();
  Object.assign(seeded, { old_done: { flight_id: "a", landed: true, at: 1 }, old_skip: { skipped: "no_task_marker", at: 1 }, ctx_keep: { skipped: "refused:x", at: 1 }, live: { flight_id: "b", landed: false, at: 1 }, pend: { flight_id: "c", landed: "pending", nextAt: 0 } });
  await h.tick(RETAIN_MS + 10);
  const m = h.mem();
  assert.equal(m.old_done, undefined);
  assert.equal(m.old_skip, undefined);
  assert.ok(m.ctx_keep, "still listed: kept");
  assert.ok(m.live && m.pend, "in-flight entries are never pruned");
});

// Orca's concise worker-list row: `outcome` is present only while it
// differs from `state`. Running: {state:"ready", outcome:"in_progress"}. Settled: {state:"succeeded"}.
test("Orca row shape: a settled row with only `state` lands (succeeded)", async () => {
  const w = { list: [{ dispatchId: "ctx_example0001", taskId: "task_example0001", state: "ready", outcome: "in_progress", liveness: "live", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  w.list = [{ dispatchId: "ctx_example0001", taskId: "task_example0001", state: "succeeded", liveness: "live", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.equal(m.flights.get("ctx_example0001").status, "succeeded");
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, "landed once");
});

test("Orca row shape: state-only failed / stopped / abandoned / cancelled land as failed once held past the grace", async () => {
  for (const state of ["failed", "stopped", "abandoned", "cancelled"]) {
    let t = 1_000_000;
    const w = { list: [{ dispatchId: `ctx_${state}`, state: "ready", outcome: "in_progress", host: "local" }] };
    const { m, r } = harness(w, { now: () => t });
    await r.tick();
    w.list = [{ dispatchId: `ctx_${state}`, state, host: "local" }];
    assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, `${state}: first sighting waits`);
    t += 119_999;
    assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, `${state}: still inside the grace`);
    t += 1;
    assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 }, `${state}: held 120s`);
    assert.equal(m.flights.get(`ctx_${state}`).status, "failed", state);
  }
});

// P1 (gate round 2): Orca corrects worker/dispatch failed -> succeeded (unobserved_prompt_report).
test("grace: bare failed corrected to succeeded within the grace lands succeeded, never failed", async () => {
  let t = 1_000_000;
  const w = { list: [{ dispatchId: "ctx_fix", state: "ready", outcome: "in_progress", host: "local" }] };
  const { m, r, store } = harness(w, { now: () => t });
  await r.tick();
  w.list = [{ dispatchId: "ctx_fix", state: "failed", host: "local" }];
  for (let i = 0; i < 4; i++) { assert.equal((await r.tick()).landed, 0); t += 20_000; }
  assert.equal(store.load().ctx_fix.settleSeen.state, "failed");
  w.list = [{ dispatchId: "ctx_fix", state: "succeeded", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.equal(m.flights.get("ctx_fix").status, "succeeded");
  assert.deepEqual(m.calls.filter((c) => c.op === "land").map((c) => c.p.outcome), ["succeeded"]);
  assert.equal(store.load().ctx_fix.settleSeen, undefined);
});

test("grace: a restart mid-grace keeps the persisted timer (neither resets nor skips it)", async () => {
  let t = 1_000_000;
  const w = { list: [{ dispatchId: "ctx_rs", state: "ready", outcome: "in_progress", host: "local" }] };
  const a = harness(w, { now: () => t });
  await a.r.tick();
  w.list = [{ dispatchId: "ctx_rs", state: "failed", host: "local" }];
  await a.r.tick(); // first sighting at t0
  t += 100_000;
  // "restart": a fresh reporter over the same saved flights.json and the same mupot
  const saved = a.store.load();
  let mem = structuredClone(saved);
  const store = { load: () => mem, save: (v) => { mem = structuredClone(v); } };
  const r2 = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store, fetchImpl: a.m.fetchImpl, minGapMs: 0, now: () => t });
  assert.deepEqual(await r2.tick(), { started: 0, landed: 0, errors: 0 }, "100s after first sighting: not reset to 0, not landed yet");
  assert.equal(mem.ctx_rs.settleSeen.at, 1_000_000, "first sighting kept across the restart");
  t += 20_000;
  assert.deepEqual(await r2.tick(), { started: 0, landed: 1, errors: 0 }, "120s from the original sighting");
  assert.equal(a.m.flights.get("ctx_rs").status, "failed");
});

test("grace: a bare state that changes restarts the clock; an explicit failed outcome is not delayed; bare succeeded is immediate", async () => {
  let t = 1_000_000;
  const w = { list: [{ dispatchId: "ctx_ch", state: "ready", outcome: "in_progress", host: "local" }, { dispatchId: "ctx_ex", state: "ready", outcome: "in_progress", host: "local" }] };
  const { m, r } = harness(w, { now: () => t });
  await r.tick();
  w.list = [{ dispatchId: "ctx_ch", state: "failed", host: "local" }, { dispatchId: "ctx_ex", state: "stopped", outcome: "failed", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 }, "explicit outcome lands now");
  assert.equal(m.flights.get("ctx_ex").status, "failed");
  t += 100_000;
  w.list = [{ dispatchId: "ctx_ch", state: "stopped", host: "local" }];
  assert.equal((await r.tick()).landed, 0, "state changed: new first sighting");
  t += 100_000;
  assert.equal((await r.tick()).landed, 0, "only 100s since the change");
  t += 20_000;
  assert.equal((await r.tick()).landed, 1);
  const w2 = { list: [{ dispatchId: "ctx_ok", state: "ready", outcome: "in_progress", host: "local" }] };
  const h2 = harness(w2, { now: () => t });
  await h2.r.tick();
  w2.list = [{ dispatchId: "ctx_ok", state: "succeeded", host: "local" }];
  assert.equal((await h2.r.tick()).landed, 1, "bare succeeded: no grace");
});

test("grace: clampFailedGrace default 120000, floor 30000", () => {
  assert.equal(clampFailedGrace(undefined), 120000);
  assert.equal(clampFailedGrace(0), 120000);
  assert.equal(clampFailedGrace("x"), 120000);
  assert.equal(clampFailedGrace(1000), 30000);
  assert.equal(clampFailedGrace(300000), 300000);
});

test("host: only local (or absent) rows are this host's; remote env ids and server names are skipped", async () => {
  const w = { list: [
    { dispatchId: "h_local", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "h_absent", state: "ready", outcome: "in_progress" },
    { dispatchId: "h_env", state: "ready", outcome: "in_progress", host: "env_7f3a" },
    { dispatchId: "h_srv", state: "ready", outcome: "in_progress", host: "remote-cloud" },
  ] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 2, landed: 0, errors: 0 });
  assert.deepEqual([...m.flights.keys()].sort(), ["h_absent", "h_local"]);
});

test("unknownWarned is pruned for dispatches no longer listed (a re-listed one warns again)", async () => {
  const w = { list: [{ dispatchId: "ctx_u", state: "ready", outcome: "in_progress", host: "local" }] };
  const { r, logs } = harness(w);
  await r.tick();
  w.list = [{ dispatchId: "ctx_u", state: "ready", host: "local" }];
  await r.tick();
  await r.tick();
  w.list = [];
  await r.tick(); // gone from a complete list: forgotten
  w.list = [{ dispatchId: "ctx_u", state: "ready", host: "local" }];
  await r.tick();
  assert.equal(logs.filter((l) => l.includes("no readable outcome")).length, 2);
});

test("partial listing: nothing is pruned when more pages remain", async () => {
  const old = Date.now() - 8 * 86_400_000;
  let mem = { gone: { flight_id: "f-x", landed: true, at: old } };
  const store = { load: () => mem, save: (v) => { mem = structuredClone(v); } };
  let complete = false;
  const r = makeFlightReporter({ orca: { listWorkers: async () => ({ workers: [], complete }) }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store, minGapMs: 0 });
  await r.tick();
  assert.ok(mem.gone, "partial list: kept");
  complete = true;
  await r.tick();
  assert.equal(mem.gone, undefined, "complete list: pruned");
});

test("orca.listWorkers follows nextCursor (bounded) and reports completeness", async () => {
  const pages = { "": { workers: [{ dispatchId: "a" }], nextCursor: "c1" }, c1: { workers: [{ dispatchId: "b" }], nextCursor: "c2" }, c2: { workers: [{ dispatchId: "c" }] } };
  const seen = [];
  const exec = (cli, args, opts, cb) => {
    const i = args.indexOf("--cursor");
    const c = i >= 0 ? args[i + 1] : "";
    seen.push({ c, cwd: opts.cwd });
    cb(null, JSON.stringify({ ok: true, result: pages[c] }));
  };
  const orca = makeOrca({ cli: "orca", exec });
  assert.deepEqual(await orca.listWorkers(), { workers: [{ dispatchId: "a" }, { dispatchId: "b" }, { dispatchId: "c" }], complete: true });
  assert.deepEqual(seen.map((s) => s.c), ["", "c1", "c2"]);
  assert.ok(seen.every((s) => s.cwd === "/"));
  const loop = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: { workers: [{ dispatchId: String(Math.random()) }], nextCursor: `n${Math.random()}` } }));
  const r = await makeOrca({ cli: "orca", exec: loop }).listWorkers(100, 10);
  assert.equal(r.workers.length, 10, "at most 10 pages");
  assert.equal(r.complete, false);
  const stuck = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: { workers: [], nextCursor: "same" } }));
  assert.equal((await makeOrca({ cli: "orca", exec: stuck }).listWorkers()).complete, false, "a repeated cursor stops, incomplete");
});

test("Orca row shape: a row with only `outcome` (no state) still starts and lands", async () => {
  const w = { list: [{ dispatchId: "ctx_o", outcome: "in_progress", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  w.list = [{ dispatchId: "ctx_o", outcome: "failed", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.equal(m.flights.get("ctx_o").status, "failed");
});

test("Orca row shape: `outcome` wins over `state` when both are present", async () => {
  const w = { list: [{ dispatchId: "ctx_both", state: "ready", outcome: "in_progress", host: "local" }] };
  const { m, r } = harness(w);
  await r.tick();
  w.list = [{ dispatchId: "ctx_both", state: "stopped", outcome: "succeeded", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
  assert.equal(m.flights.get("ctx_both").status, "succeeded");
});

test("Orca row shape: a bare non-terminal state is not an outcome: never started, never landed, logged once", async () => {
  const w = { list: [{ dispatchId: "ctx_r", state: "ready", host: "local" }] };
  const { m, r, logs } = harness(w);
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 }, "no projection: not started");
  w.list = [{ dispatchId: "ctx_r", state: "ready", outcome: "in_progress", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  w.list = [{ dispatchId: "ctx_r", state: "ready", host: "local" }]; // projection gone again: not "settled"
  await r.tick();
  await r.tick();
  assert.equal(m.flights.get("ctx_r").status, "running", "not landed as failed");
  assert.equal(logs.filter((l) => l.includes("no readable outcome")).length, 1);
  w.list = [{ dispatchId: "ctx_r", state: "succeeded", host: "local" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
});

test("Orca row shape: history settled with only `state` is never started", async () => {
  const w = { list: [{ dispatchId: "old1", state: "succeeded", host: "local" }, { dispatchId: "old2", state: "failed", liveness: "exited", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 0, landed: 0, errors: 0 });
  assert.equal(m.calls.length, 0);
});

test("workerRows/workerOutcome: CLI envelope unwrapped; a refused envelope is a failed read", async () => {
  assert.deepEqual(workerRows({ workers: [{ dispatchId: "a" }] }), { rows: [{ dispatchId: "a" }], complete: true });
  assert.deepEqual(workerRows({ ok: true, result: { workers: [{ dispatchId: "a" }] } }), { rows: [{ dispatchId: "a" }], complete: true });
  assert.deepEqual(workerRows({ ok: true, result: { workers: [], nextCursor: "c" } }), { rows: [], complete: false });
  assert.deepEqual(workerRows({ workers: [], complete: false }), { rows: [], complete: false });
  assert.deepEqual(workerRows(null), { rows: [], complete: true });
  assert.throws(() => workerRows({ ok: false, error: { code: "runtime_unavailable" } }), /worker-list refused: runtime_unavailable/);
  assert.equal(workerOutcome({ state: "succeeded" }), "succeeded");
  assert.equal(workerOutcome({ state: "ready", outcome: "in_progress" }), "in_progress");
  assert.equal(workerOutcome({ state: "ready" }), null);
  assert.equal(workerOutcome({ state: "unsupervised" }), null);
  assert.equal(workerOutcome({}), null);

  // Through the reporter: an enveloped list is read; a refused one counts as an error and touches nothing.
  const w = { list: [{ dispatchId: "ctx_env", state: "ready", outcome: "in_progress", host: "local" }] };
  const { m, logs } = harness(w);
  const env = makeFlightReporter({ orca: { listWorkers: async () => ({ ok: true, result: { workers: w.list } }), workerTaskText: async () => TXT }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store: { load: () => ({}), save() {} }, fetchImpl: m.fetchImpl, minGapMs: 0 });
  assert.deepEqual(await env.tick(), { started: 1, landed: 0, errors: 0 });
  const bad = makeFlightReporter({ orca: { listWorkers: async () => ({ ok: false, error: { code: "x" } }) }, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper", store: { load: () => ({}), save() { throw new Error("must not save"); } }, log: (l) => logs.push(l), fetchImpl: m.fetchImpl, minGapMs: 0 });
  assert.deepEqual(await bad.tick(), { started: 0, landed: 0, errors: 1 });
  assert.ok(logs.some((l) => l.includes("worker-list refused")));
});

// The flight records the worker's REAL harness/model (Orca's worker-list `agent`), not the seat's profile.
test("start sends the worker's harness and model from Orca's `agent` field, inside the signed payload", async () => {
  const w = { list: [{ dispatchId: "ctx_rt", taskId: "task_1", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  const p = JSON.parse(m.flights.get("ctx_rt").payload);
  assert.equal(p.harness, "claude");
  assert.equal(p.model, "claude-opus-5-5");
  assert.deepEqual(Object.keys(m.calls[0].req).sort(), ["client_request_id", "host_agent_id", "nonce", "payload", "sig", "ts"], "never an envelope field");
});

test("workerRuntime: split at the first '/', each half sent only if well-formed, never guessed", () => {
  assert.deepEqual(workerRuntime({ agent: "claude/claude-opus-5-5" }), { harness: "claude", model: "claude-opus-5-5" });
  assert.deepEqual(workerRuntime({ agent: "codex/gpt-5.6-terra" }), { harness: "codex", model: "gpt-5.6-terra" });
  assert.deepEqual(workerRuntime({ agent: "openrouter/meta/llama-3.3-70b" }), { harness: "openrouter", model: "meta/llama-3.3-70b" });
  assert.deepEqual(workerRuntime({ agent: "claude" }), { harness: "claude" });
  assert.deepEqual(workerRuntime({ agent: "claude/" }), { harness: "claude" });
  assert.deepEqual(workerRuntime({ agent: "/claude-opus-5-5" }), { model: "claude-opus-5-5" });
  assert.deepEqual(workerRuntime({ agent: "claude code/opus 5" }), {});
  assert.deepEqual(workerRuntime({ agent: `${"h".repeat(65)}/${"m".repeat(129)}` }), {});
  assert.deepEqual(workerRuntime({ agent: "claude\u200b/claude-opus-5-5\n" }), {});
  assert.deepEqual(workerRuntime({ agent: null }), {});
  assert.deepEqual(workerRuntime({}), {});
  assert.deepEqual(workerRuntime({ agent: 7 }), {});
});

test("a worker with no `agent` still starts, with no harness/model keys", async () => {
  const w = { list: [{ dispatchId: "ctx_na", outcome: "in_progress", host: "local" }] };
  const { m, r } = harness(w);
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  const p = JSON.parse(m.flights.get("ctx_na").payload);
  assert.ok(!("harness" in p) && !("model" in p));
});

test("deploy order: an OLD mupot refusing the runtime fields gets ONE retry without them, same dispatch id; the flight starts", async () => {
  const w = { list: [{ dispatchId: "ctx_old", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }] };
  const { m, r, logs, store } = harness(w, {}, { startKeys: ["agent_id", "goal", "title", "task_ids"] });
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  assert.equal(m.calls.length, 2);
  assert.equal(m.calls[0].req.client_request_id, "ctx_old");
  assert.equal(m.calls[1].req.client_request_id, "ctx_old", "a 400 at parse wrote no flight, so the same id is a fresh request");
  assert.ok("harness" in m.calls[0].p && "model" in m.calls[0].p);
  assert.ok(!("harness" in m.calls[1].p) && !("model" in m.calls[1].p));
  assert.equal(store.load().ctx_old.flight_id, "f-1");
  assert.ok(logs.some((l) => /retrying without harness\/model/.test(l)), logs.join("\n"));
  w.list = [{ ...w.list[0], outcome: "succeeded" }];
  assert.deepEqual(await r.tick(), { started: 0, landed: 1, errors: 0 });
});

test("the retry also covers mupot refusing a harness/model value (detail 'harness:' / 'model:')", async () => {
  const m = fakeMupot();
  const seen = [];
  const fetchImpl = async (u, i) => {
    const p = JSON.parse(JSON.parse(i.body).payload);
    seen.push(p);
    if ("model" in p) return { ok: false, status: 400, text: async () => JSON.stringify({ error: "bad_request", detail: "model: optional; 1-128 chars" }) };
    return m.fetchImpl(u, i);
  };
  const w = { list: [{ dispatchId: "ctx_bad", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }] };
  const { r } = harness(w, { fetchImpl });
  assert.deepEqual(await r.tick(), { started: 1, landed: 0, errors: 0 });
  assert.equal(seen.length, 2);
  assert.ok(!("harness" in seen[1]) && !("model" in seen[1]));
});

test("the retry is ONCE: a second 400 is a final refusal; an unrelated 400 is never retried", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: false, status: 400, text: async () => JSON.stringify({ error: "bad_request", detail: "unknown payload field: harness" }) }; };
  const w = { list: [{ dispatchId: "ctx_twice", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }] };
  const a = harness(w, { fetchImpl });
  assert.deepEqual(await a.r.tick(), { started: 0, landed: 0, errors: 1 });
  assert.equal(calls, 2);
  assert.equal(a.store.load().ctx_twice.skipped, "refused:bad_request");
  assert.deepEqual(await a.r.tick(), { started: 0, landed: 0, errors: 0 });
  assert.equal(calls, 2, "final: never resent");

  calls = 0;
  const goalBad = async () => { calls++; return { ok: false, status: 400, text: async () => JSON.stringify({ error: "bad_request", detail: "goal: 1-2000 chars, no control characters" }) }; };
  const b = harness({ list: [{ dispatchId: "ctx_goal", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }] }, { fetchImpl: goalBad });
  assert.deepEqual(await b.r.tick(), { started: 0, landed: 0, errors: 1 });
  assert.equal(calls, 1);

  calls = 0;
  const noRuntime = async () => { calls++; return { ok: false, status: 400, text: async () => JSON.stringify({ error: "bad_request", detail: "unknown payload field: harness" }) }; };
  const c = harness({ list: [{ dispatchId: "ctx_none", outcome: "in_progress", host: "local" }] }, { fetchImpl: noRuntime });
  await c.r.tick();
  assert.equal(calls, 1, "nothing to drop: no retry");
});

test("client: a refusal carries mupot's detail (short, cleaned) so the caller can tell which field was refused", async () => {
  const mk = (detail) => async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "bad_request", detail }) });
  const base = { api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "start", clientRequestId: "ctx_d", body: {} };
  assert.equal((await callFlightEndpoint({ ...base, fetchImpl: mk("unknown payload field: harness") })).detail, "unknown payload field: harness");
  assert.equal((await callFlightEndpoint({ ...base, fetchImpl: mk("x\u0000y".padEnd(400, "z")) })).detail.length, 200);
  assert.equal((await callFlightEndpoint({ ...base, fetchImpl: mk(7) })).detail, undefined);
});

test("Slice 1a default: flight_source defaults to legacy_markers (no Orca record calls or alerts when omitted)", async () => {
  const alerts = [];
  let botWorkCalls = 0;
  let mem = {};
  const m = fakeMupot();
  const r = makeFlightReporter({
    orca: {
      listWorkers: async () => ({ workers: [{ dispatchId: "ctx_def", outcome: "in_progress", host: "local" }], complete: true }),
      workerTaskText: async () => "no markers here",
      listBotWork: async () => { botWorkCalls++; return { items: [] }; },
      sendBotMail: async () => { throw new Error("must not send alert mail in legacy_markers default"); },
    },
    api: "https://pot.example",
    tenant: "t",
    hostAgentId: "host1",
    key: privateKey,
    agentId: "agent-helper",
    alerter: { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} },
    store: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } },
    fetchImpl: m.fetchImpl,
    minGapMs: 0,
  });
  await r.tick();
  assert.equal(botWorkCalls, 0);
  assert.deepEqual(alerts, []);
  assert.equal(mem.ctx_def.skipped, "not_this_seat");
});

test("legacy_markers start persists host_agent_id for cutover safety", async () => {
  let mem = {};
  const m = fakeMupot();
  const r = makeFlightReporter({
    orca: {
      listWorkers: async () => ({ workers: [{ dispatchId: "ctx_hid", outcome: "in_progress", host: "local" }], complete: true }),
      workerTaskText: async () => TXT,
    },
    api: "https://pot.example",
    tenant: "t",
    hostAgentId: "host-persist-1",
    key: privateKey,
    agentId: "agent-helper",
    store: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } },
    fetchImpl: m.fetchImpl,
    minGapMs: 0,
  });
  await r.tick();
  assert.equal(mem.ctx_hid.flight_id, "f-1");
  assert.equal(mem.ctx_hid.host_agent_id, "host-persist-1");
  assert.equal(mem.ctx_hid.agent_id, "agent-helper");
});

test("client: 409 flight_not_live exposes flight_status and marks alreadyLanded only for non-cancelled landed", async () => {
  const land = (body) => callFlightEndpoint({
    api: "https://x",
    tenant: "t",
    hostAgentId: "h",
    key: privateKey,
    op: "land",
    clientRequestId: "ctx_nl:land",
    body: { flight_id: "f-1", outcome: "succeeded" },
    fetchImpl: async () => ({ ok: false, status: 409, text: async () => JSON.stringify(body) }),
  });
  assert.deepEqual(await land({ error: "flight_not_live", flight_status: "landed" }), {
    ok: false,
    reason: "flight_not_live",
    retry: false,
    flight_status: "landed",
    alreadyLanded: true,
  });
  assert.deepEqual(await land({ error: "flight_not_live", flight_status: "failed" }), {
    ok: false,
    reason: "flight_not_live",
    retry: false,
    flight_status: "failed",
  });
  assert.deepEqual(await land({ error: "flight_not_live", flight_status: "landed", flight_cancelled: true }), {
    ok: false,
    reason: "flight_not_live",
    retry: false,
    flight_status: "landed",
    flight_cancelled: true,
  });
  assert.deepEqual(await land({ error: "flight_not_live" }), {
    ok: false,
    reason: "flight_not_live",
    retry: false,
  });
});
