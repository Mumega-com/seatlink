// Host-signed task handback on a worker's PR (optional, off by default).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callFlightEndpoint, canonicalFlightMessage, handbackRequestKey, handbackFlightTask, handbackBody, parseHandbackAnswer, FLIGHT_OPS } from "../lib/flights-client.mjs";
import { makeFlightReporter, extractPrUrls, buildHandbackDraft, HANDBACK_MAX_TRIES, HANDBACK_MAX_PAYLOAD_BYTES } from "../lib/flights.mjs";
import { makeOrca } from "../lib/orca.mjs";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const T1 = "11111111-2222-3333-4444-555555555555";
const T2 = "22222222-3333-4444-5555-666666666666";
const TXT = (tasks = [T1]) => `Do thing\nmupot-agent:agent-helper\n${tasks.map((t) => `mupot-task:${t}`).join("\n")}\n`;
const PR = "https://github.com/example-org/example-repo/pull/42";
const REPORT = { outcome: "succeeded", subject: "PR opened", body: `Built it.\nPR: ${PR}\nArtifact: out.txt\nSHA256: ${"a".repeat(64)}` };
const sha256hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// A server for the flight door: verifies the envelope + signature, refuses reused nonces, starts/lands flights and
// answers handback per `handback(p, req)` -> [status, body]. Default: the documented 200, idempotent on replay.
function fakeServer({ handback = null } = {}) {
  const flights = new Map();
  const handed = new Map(); // `${flight}:${task}` -> payload text
  const calls = [];
  const nonces = new Set();
  const fetchImpl = async (url, init) => {
    const op = url.split("/").pop();
    assert.ok(url.endsWith(`/api/fleet/flights/${op}`));
    const req = JSON.parse(init.body);
    assert.equal(typeof req.payload, "string");
    const msg = canonicalFlightMessage({ tenant: "t", host_agent_id: req.host_agent_id, op, client_request_id: req.client_request_id, ts: req.ts, nonce: req.nonce, payload: req.payload });
    assert.ok(crypto.verify(null, msg, publicKey, Buffer.from(req.sig, "base64url")), "bad signature");
    const reply = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
    if (nonces.has(req.nonce)) return reply(409, { error: "replay" });
    nonces.add(req.nonce);
    const p = JSON.parse(req.payload);
    calls.push({ op, req, p });
    if (op === "start") {
      const ex = flights.get(req.client_request_id);
      if (ex) return reply(200, { ok: true, flight: { id: ex.id, live: true } });
      const id = `f-${flights.size + 1}`;
      flights.set(req.client_request_id, { id, status: "running", crid: req.client_request_id });
      return reply(201, { ok: true, flight: { id, status: "running", live: true } });
    }
    if (op === "handback") {
      if (handback) {
        const [status, body] = handback(p, req);
        return reply(status, body);
      }
      const f = [...flights.values()].find((x) => x.id === p.flight_id);
      if (!f) return reply(404, { error: "flight_not_found" });
      if (req.client_request_id !== handbackRequestKey(f.crid)) return reply(409, { error: "handback_request_key_mismatch" });
      const k = `${p.flight_id}:${p.task_id}`;
      if (handed.has(k)) {
        if (handed.get(k) !== req.payload) return reply(409, { error: "handback_already_used" });
        return reply(200, { ok: true, idempotent_replay: true, flight_id: p.flight_id, task_id: p.task_id, task_status: "review", submission_id: `sub-${k}`, pr_repo: "example-org/example-repo", pr_number: 42 });
      }
      handed.set(k, req.payload);
      return reply(200, { ok: true, idempotent_replay: false, flight_id: p.flight_id, task_id: p.task_id, task_status: "review", submission_id: `sub-${k}`, pr_repo: "example-org/example-repo", pr_number: 42 });
    }
    // land: with the task handed back the governed land is pending (the gate has not decided yet), as today.
    return reply(409, { error: "land_requires_independent_verdict" });
  };
  return { fetchImpl, flights, calls, handed };
}

function harness({ workers, tasks = [T1], report = REPORT, handback, server = {}, workerReport = null, alerter = null }) {
  const s = fakeServer(server);
  let mem = {};
  let clock = 1_000_000;
  const logs = [];
  let reportReads = 0;
  const orca = {
    listWorkers: async () => ({ workers: workers.list }),
    workerTaskText: async () => TXT(tasks),
    workerReport: workerReport ?? (async () => {
      reportReads++;
      return report;
    }),
  };
  const r = makeFlightReporter({
    orca, api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper",
    store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, log: (l) => logs.push(l), fetchImpl: s.fetchImpl,
    minGapMs: 0, now: () => clock, alerter, ...(handback === undefined ? {} : { handback }),
  });
  return { s, r, logs, mem: () => mem, reportReads: () => reportReads, tick: (ms = 0) => ((clock += ms), r.tick()) };
}
const running = (id = "ctx_1") => ({ list: [{ dispatchId: id, outcome: "in_progress", host: "local", agent: "claude/x" }] });
const settle = (w, outcome = "succeeded") => (w.list = [{ ...w.list[0], outcome, state: outcome }]);

// ── client ────────────────────────────────────────────────────────────────────────────────────────────────

test("client: handback is a flight op; the request key is 'handback:' + sha256hex(the flight's client_request_id), 73 chars", () => {
  assert.ok(FLIGHT_OPS.includes("handback"));
  for (const id of ["ctx_1", "a", "x".repeat(120), "ctx_0123456789ab"]) {
    const k = handbackRequestKey(id);
    assert.equal(k, `handback:${sha256hex(id)}`);
    assert.equal(k.length, 73);
    assert.match(k, /^[A-Za-z0-9_.:-]{1,120}$/, "fits the envelope's client_request_id rule");
  }
  assert.notEqual(handbackRequestKey("ctx_1"), handbackRequestKey("ctx_2"));
});

test("client: the body is exactly { flight_id, task_id, pr_url, result, evidence_refs? } in a fixed order", () => {
  assert.deepEqual(Object.keys(handbackBody({ result: "r", pr_url: "u", task_id: "t", flight_id: "f" })), ["flight_id", "task_id", "pr_url", "result"]);
  assert.deepEqual(handbackBody({ flight_id: "f", task_id: "t", pr_url: "u", result: "r", evidence_refs: [] }), { flight_id: "f", task_id: "t", pr_url: "u", result: "r" });
  assert.deepEqual(handbackBody({ flight_id: "f", task_id: "t", pr_url: "u", result: "r", evidence_refs: ["e1"] }).evidence_refs, ["e1"]);
});

test("client: a signed handback call, 200 parsed; a replay answers idempotent_replay; an answer for another task is bad_response", async () => {
  const s = fakeServer();
  s.flights.set("ctx_9", { id: "f-1", status: "running", crid: "ctx_9" });
  const args = { api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, fetchImpl: s.fetchImpl, flightClientRequestId: "ctx_9", flight_id: "f-1", task_id: T1, pr_url: PR, result: "done" };
  const a = await handbackFlightTask(args);
  assert.deepEqual(a, { ok: true, answer: { idempotent_replay: false, task_status: "review", submission_id: `sub-f-1:${T1}`, pr_repo: "example-org/example-repo", pr_number: 42 } });
  assert.equal(s.calls[0].op, "handback");
  assert.equal(s.calls[0].req.client_request_id, handbackRequestKey("ctx_9"));
  assert.deepEqual(s.calls[0].p, { flight_id: "f-1", task_id: T1, pr_url: PR, result: "done" });
  const b = await handbackFlightTask(args);
  assert.equal(b.answer.idempotent_replay, true);
  assert.notEqual(s.calls[0].req.nonce, s.calls[1].req.nonce, "every call signs under a fresh nonce");
  assert.equal(s.calls[0].req.payload, s.calls[1].req.payload, "same payload bytes");
  assert.equal((await handbackFlightTask({ ...args, result: "different" })).reason, "handback_already_used");
  assert.equal(parseHandbackAnswer({ ok: true, idempotent_replay: false, flight_id: "f-1", task_id: "other", task_status: "review", submission_id: "s", pr_repo: "o/r", pr_number: 1 }, { flight_id: "f-1", task_id: T1 }), null);
  assert.equal(parseHandbackAnswer({ ok: true, idempotent_replay: false, flight_id: "f-1", task_id: T1, task_status: "done", submission_id: "s", pr_repo: "o/r", pr_number: 1 }, { flight_id: "f-1", task_id: T1 }), null);
  const bad = await callFlightEndpoint({ ...args, op: "handback", clientRequestId: "handback:x", body: { flight_id: "f-1", task_id: T1 }, fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, flight_id: "f-1", task_id: "zzz" }) }) });
  assert.deepEqual(bad, { ok: false, reason: "bad_response", retry: false });
  assert.equal((await handbackFlightTask({ ...args, flightClientRequestId: "" })).reason, "bad_client_request_id");
});

test("client: handback errors are classified: replay/5xx/pr_unverified/grant_check transient; every 404 and other 4xx final", async () => {
  const hb = (status, error) => callFlightEndpoint({
    api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "handback", clientRequestId: handbackRequestKey("ctx_1"), body: { flight_id: "f", task_id: "t" },
    fetchImpl: async () => ({ ok: false, status, text: async () => (error === null ? "Not Found" : JSON.stringify({ error })) }),
  });
  for (const [st, code] of [[409, "replay"], [503, "handback_pr_unverified"], [503, "grant_check_unavailable"], [500, "internal"], [502, null]]) {
    assert.equal((await hb(st, code)).retry, true, `${st} ${code}`);
  }
  for (const [st, code] of [[404, "not_available"], [404, null], [404, "flight_not_found"], [403, "handback_not_enabled"], [403, "not_granted"], [409, "handback_already_used"], [409, "task_not_in_progress"], [409, "handback_request_key_mismatch"], [409, "flight_not_live"], [400, "bad_request"]]) {
    const r = await hb(st, code);
    assert.equal(r.retry, false, `${st} ${code}`);
    assert.equal(r.pending, undefined, "handback refusals are never a pending land");
  }
  assert.equal((await hb(404, "not_available")).reason, "not_available");
  assert.equal((await hb(404, null)).reason, "http_404", "a server without the route: final, not retried");
  const net = await callFlightEndpoint({ api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "handback", clientRequestId: "handback:x", body: {}, fetchImpl: async () => { throw new Error("boom"); } });
  assert.deepEqual(net, { ok: false, reason: "network", retry: true });
});

// ── draft (the worker's report) ───────────────────────────────────────────────────────────────────────────

test("draft: exactly one distinct GitHub PR URL is required; none or several means no handback", () => {
  assert.deepEqual(extractPrUrls(`see ${PR}. Also ${PR}/files and ${PR.toUpperCase().replace("HTTPS://GITHUB.COM", "https://github.com")}`), [PR]);
  assert.deepEqual(extractPrUrls("https://github.com/o/r/pull/12abc https://example.com/o/r/pull/1 http://github.com/o/r/pull/3"), []);
  assert.equal(buildHandbackDraft(null).reason, "no_report");
  assert.equal(buildHandbackDraft({ outcome: "failed", subject: "x", body: PR }).reason, "report_not_succeeded");
  assert.equal(buildHandbackDraft({ outcome: "succeeded", subject: " ", body: "" }).reason, "no_result");
  assert.equal(buildHandbackDraft({ outcome: "succeeded", subject: "done", body: "no link here" }).reason, "no_pr_url");
  assert.equal(buildHandbackDraft({ outcome: "succeeded", subject: "done", body: `${PR} and https://github.com/o/r/pull/7` }).reason, "ambiguous_pr_url");
  const d = buildHandbackDraft(REPORT);
  assert.deepEqual(d, { ok: true, pr_url: PR, result: `PR opened\n\n${REPORT.body}` });
});

test("draft: the result is cleaned and capped so the signed payload stays under the server's limit", () => {
  const huge = { outcome: "succeeded", subject: "s\u0000", body: `${PR}\n${"\u{1F600}".repeat(9000)}` };
  const d = buildHandbackDraft(huge);
  assert.equal(d.ok, true);
  assert.ok(d.result.isWellFormed());
  assert.ok(!d.result.includes("\u0000"));
  const bytes = Buffer.byteLength(JSON.stringify({ flight_id: "x".repeat(200), task_id: "x".repeat(200), pr_url: d.pr_url, result: d.result }));
  assert.ok(bytes <= HANDBACK_MAX_PAYLOAD_BYTES, `${bytes} bytes`);
});

test("orca.workerReport reads the worker's report from the dispatch task's result; no report is null", async () => {
  const exec = (cli, args, opts, cb) => {
    if (args[1] === "worker-show") return cb(null, JSON.stringify({ ok: true, result: { runId: "run_1", taskId: "task_1" } }));
    return cb(null, JSON.stringify({ ok: true, result: { tasks: [
      { id: "task_0", result: JSON.stringify({ provenance: "worker_report", outcome: "failed", subject: "no", body: "no" }) },
      { id: "task_1", result: JSON.stringify({ provenance: "worker_report", outcome: "succeeded", subject: "S", body: "B" }) },
    ] } }));
  };
  assert.deepEqual(await makeOrca({ cli: "orca", exec }).workerReport("ctx_1"), { outcome: "succeeded", subject: "S", body: "B" });
  const none = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: args[1] === "worker-show" ? { runId: "r", taskId: "t" } : { tasks: [{ id: "t", result: null }] } }));
  assert.equal(await makeOrca({ cli: "orca", exec: none }).workerReport("ctx_1"), null);
  const noRun = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: {} }));
  await assert.rejects(makeOrca({ cli: "orca", exec: noRun }).workerReport("ctx_1"), "no run/task yet is a failed read, not 'no report'");
});

// ── reporter ──────────────────────────────────────────────────────────────────────────────────────────────

test("default OFF: a settled worker lands exactly as before; no report read, no handback call", async () => {
  for (const handback of [undefined, false, "true", 1]) {
    const w = running();
    const h = harness({ workers: w, handback });
    await h.tick();
    settle(w);
    await h.tick();
    assert.deepEqual(h.s.calls.map((c) => c.op), ["start", "land"], `handback=${handback}`);
    assert.equal(h.reportReads(), 0);
    assert.equal(h.mem().ctx_1.handback, undefined);
    assert.equal(h.mem().ctx_1.landed, "pending");
  }
});

test("ON, happy path: each task is handed back (73-char key, frozen payload), then the land is sent as before", async () => {
  const w = running();
  const h = harness({ workers: w, handback: true, tasks: [T1, T2] });
  await h.tick();
  settle(w);
  await h.tick();
  assert.deepEqual(h.s.calls.map((c) => c.op), ["start", "handback", "handback", "land"]);
  const [a, b] = h.s.calls.filter((c) => c.op === "handback");
  assert.equal(a.req.client_request_id, `handback:${sha256hex("ctx_1")}`);
  assert.equal(a.req.client_request_id.length, 73);
  assert.deepEqual(a.p, { flight_id: "f-1", task_id: T1, pr_url: PR, result: `PR opened\n\n${REPORT.body}` });
  assert.equal(b.p.task_id, T2);
  const hb = h.mem().ctx_1.handback;
  assert.equal(hb.state, "done");
  assert.equal(hb.tasks[T1].state, "done");
  assert.equal(hb.tasks[T1].submission_id, `sub-f-1:${T1}`);
  assert.equal(h.mem().ctx_1.landed, "pending", "the land is untouched: pending until the gate decides");
  assert.ok(h.logs.some((l) => /task 1{8}-2222-3333-4444-5{12} handed back for review \(example-org\/example-repo#42\)/.test(l)));
  await h.tick(700_000);
  assert.equal(h.s.calls.filter((c) => c.op === "handback").length, 2, "a done handback is never resent");
});

test("ON: a transient answer retries with backoff, a fresh nonce and the same payload, even after the worker leaves the list", async () => {
  const w = running();
  let n = 0;
  const h = harness({ workers: w, handback: true, server: { handback: (p) => (++n <= 2 ? [503, { error: "handback_pr_unverified" }] : [200, { ok: true, idempotent_replay: false, flight_id: p.flight_id, task_id: p.task_id, task_status: "review", submission_id: "sub-1", pr_repo: "o/r", pr_number: 42 }]) } });
  await h.tick();
  settle(w);
  await h.tick();
  assert.equal(h.mem().ctx_1.handback.state, "pending");
  assert.equal(h.mem().ctx_1.handback.tasks[T1].tries, 1);
  await h.tick(1_000); // too soon
  assert.equal(n, 1);
  w.list = [];
  await h.tick(30_000);
  assert.equal(n, 2);
  await h.tick(30_000); // second backoff is 60s
  assert.equal(n, 2);
  await h.tick(31_000);
  assert.equal(n, 3);
  assert.equal(h.mem().ctx_1.handback.state, "done");
  const sent = h.s.calls.filter((c) => c.op === "handback");
  assert.equal(new Set(sent.map((c) => c.req.nonce)).size, 3, "fresh nonce every attempt");
  assert.equal(new Set(sent.map((c) => c.req.payload)).size, 1, "identical payload every attempt");
  assert.equal(new Set(sent.map((c) => c.req.client_request_id)).size, 1);
  assert.equal(h.reportReads(), 1, "the report is read once; retries use the frozen payload");
});

test("ON: a transient failure that never clears stops after the bounded tries and falls back, logged once", async () => {
  const w = running();
  const h = harness({ workers: w, handback: true, server: { handback: () => [503, { error: "grant_check_unavailable" }] } });
  await h.tick();
  settle(w);
  await h.tick();
  for (let i = 0; i < 20; i++) await h.tick(600_000);
  assert.equal(h.s.calls.filter((c) => c.op === "handback").length, HANDBACK_MAX_TRIES);
  const hb = h.mem().ctx_1.handback;
  assert.equal(hb.state, "fallback");
  assert.equal(hb.tasks[T1].reason, "retry_exhausted:grant_check_unavailable");
  assert.equal(h.logs.filter((l) => /handback of task .* not done/.test(l)).length, 1);
});

test("ON: a final refusal (404 not_available, 403 not enabled, 409 already used / not in progress) falls back once; no alert; land unaffected", async () => {
  for (const [status, error] of [[404, "not_available"], [403, "handback_not_enabled"], [409, "handback_already_used"], [409, "task_not_in_progress"], [404, null]]) {
    const w = running();
    const alerts = [];
    const h = harness({ workers: w, handback: true, alerter: { alert: (k, t) => alerts.push([k, t]), clear() {} }, server: { handback: () => [status, error === null ? "x" : { error }] } });
    await h.tick();
    settle(w);
    await h.tick();
    for (let i = 0; i < 5; i++) await h.tick(600_000);
    assert.equal(h.s.calls.filter((c) => c.op === "handback").length, 1, `${error}: never resent`);
    assert.equal(h.mem().ctx_1.handback.state, "fallback");
    assert.equal(h.mem().ctx_1.handback.tasks[T1].reason, error ?? `http_${status}`);
    assert.equal(h.logs.filter((l) => /handback .*not done/.test(l)).length, 1, "logged once");
    assert.deepEqual(alerts, [], "no alert storm");
    assert.ok(h.s.calls.some((c) => c.op === "land"), "the land is still sent");
  }
});

test("ON: no PR URL, several PR URLs, no report, or a failed worker: no handback call, today's flow", async () => {
  for (const [report, reason] of [
    [{ outcome: "succeeded", subject: "done", body: "no link" }, "no_pr_url"],
    [{ outcome: "succeeded", subject: "done", body: `${PR} https://github.com/o/r/pull/9` }, "ambiguous_pr_url"],
    [null, "no_report"],
  ]) {
    const w = running();
    const h = harness({ workers: w, handback: true, report });
    await h.tick();
    settle(w);
    await h.tick();
    await h.tick(600_000);
    assert.deepEqual(h.s.calls.map((c) => c.op).filter((o) => o !== "land"), ["start"], reason);
    assert.equal(h.mem().ctx_1.handback.state, "fallback");
    assert.equal(h.mem().ctx_1.handback.reason, reason);
  }
  const w = running();
  const h = harness({ workers: w, handback: true });
  await h.tick();
  w.list = [{ ...w.list[0], outcome: "failed" }];
  await h.tick();
  assert.equal(h.reportReads(), 0, "a failed worker never hands back");
  assert.equal(h.mem().ctx_1.handback, undefined);
});

test("ON: an unreadable Orca report is retried with backoff, then falls back", async () => {
  const w = running();
  let reads = 0;
  const h = harness({ workers: w, handback: true, workerReport: async () => { reads++; throw new Error("orca down"); } });
  await h.tick();
  settle(w);
  await h.tick();
  assert.equal(reads, 1);
  assert.equal(h.mem().ctx_1.handback.state, "pending");
  for (let i = 0; i < 20; i++) await h.tick(600_000);
  assert.equal(reads, HANDBACK_MAX_TRIES);
  assert.equal(h.mem().ctx_1.handback.state, "fallback");
  assert.equal(h.mem().ctx_1.handback.reason, "report_unreadable");
  assert.equal(h.s.calls.filter((c) => c.op === "handback").length, 0);
});

test("ON: a pending handback on a flight that has since landed stops without a call", async () => {
  const w = running();
  let n = 0;
  const h = harness({ workers: w, handback: true, server: { handback: () => (n++, [503, { error: "internal" }]) } });
  await h.tick();
  settle(w);
  await h.tick();
  h.mem().ctx_1.landed = true; // a later land went through
  await h.tick(600_000);
  assert.equal(n, 1);
  assert.equal(h.mem().ctx_1.handback.state, "fallback");
  assert.equal(h.mem().ctx_1.handback.reason, "flight_settled");
});

test("service: `handback: true` in fleets.json reaches the reporter; without it nothing is handed back", async () => {
  const { createSeatlink } = await import("../lib/service.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-"));
  const keyFile = path.join(dir, "host.key");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  for (const on of [true, false]) {
    const s = fakeServer();
    let mem = { ctx_s: { flight_id: "f-1", task_ids: [T1], host_agent_id: "orca-host" } };
    s.flights.set("ctx_s", { id: "f-1", status: "running", crid: "ctx_s" });
    const svc = createSeatlink({
      config: { mupot_api_url: "https://pot.example", mupot_tenant: "t", stream_watch_ms: 0, ...(on ? { handback: true } : {}), fleets: [{ name: "f", host: "mac", mode: "observe", flight_reporting: true, flight_agent_id: "agent-helper", host_agent_id: "orca-host", host_key_file: keyFile, seats: [] }] },
      orca: { listWorkers: async () => ({ workers: [{ dispatchId: "ctx_s", taskId: "task_1", state: "succeeded", host: "local" }] }), workerTaskText: async () => TXT(), workerReport: async () => REPORT },
      registry: { lookup: () => null }, state: { flightStore: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "mac", log: () => {}, herdrRunning: () => false, fetchImpl: s.fetchImpl,
    });
    await svc.start();
    for (let i = 0; i < 50 && !s.calls.some((c) => c.op === "land"); i++) await new Promise((r) => setTimeout(r, 10));
    svc.stop();
    assert.equal(s.calls.some((c) => c.op === "handback"), on, `handback=${on}`);
    assert.ok(s.calls.some((c) => c.op === "land"));
  }
});
