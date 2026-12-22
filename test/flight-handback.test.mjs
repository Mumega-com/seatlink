// Host-signed task handback on a worker's PR (optional, off by default).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callFlightEndpoint, canonicalFlightMessage, handbackRequestKey, handbackFlightTask, handbackBody, parseHandbackAnswer, handbackRetryable, FLIGHT_OPS } from "../lib/flights-client.mjs";
import { makeFlightReporter, extractPrUrls, buildHandbackDraft, HANDBACK_MAX_TRIES, HANDBACK_MAX_PAYLOAD_BYTES, HANDBACK_MAX_CALLS_PER_PASS, HANDBACK_TIMEOUT_MS, HANDBACK_WHOAMI_TTL_MS } from "../lib/flights.mjs";
import { makeOrca, dispatchPrUrl } from "../lib/orca.mjs";
import { parseGranted, whoamiByKey } from "../lib/host-identity.mjs";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const T1 = "11111111-2222-3333-4444-555555555555";
const T2 = "22222222-3333-4444-5555-666666666666";
const TXT = (tasks = [T1]) => `Do thing\nmupot-agent:agent-helper\n${tasks.map((t) => `mupot-task:${t}`).join("\n")}\n`;
const PR = "https://github.com/example-org/example-repo/pull/42";
const REPORT = { outcome: "succeeded", subject: "PR opened", body: `Built it.\nPR: ${PR}\nArtifact: out.txt\nSHA256: ${"a".repeat(64)}` };
const sha256hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// A server for the flight door: verifies the envelope + signature, refuses reused nonces, starts/lands flights and
// answers handback per `handback(p, req)` -> [status, body]. Default: the documented 200, idempotent on replay.
// whoami (POST /api/fleet/events/whoami) answers per `whoami()` -> [status, body]; default 404 (an older mupot).
function fakeServer({ handback = null, whoami = null } = {}) {
  const flights = new Map();
  const handed = new Map(); // `${flight}:${task}` -> payload text
  const calls = [];
  const whoamiCalls = [];
  const nonces = new Set();
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/api/fleet/events/whoami")) {
      whoamiCalls.push(JSON.parse(init.body));
      const [status, body] = whoami ? whoami() : [404, { error: "not_found" }];
      return { ok: status < 300, status, headers: { get: () => "application/json" }, json: async () => body, text: async () => JSON.stringify(body) };
    }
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
  return { fetchImpl, flights, calls, handed, whoamiCalls };
}

function harness({ workers, tasks = [T1], report = REPORT, handback, server = {}, s: shared = null, mem: initialMem = {}, fence, call, workerReport = null, alerter = null, clock: startClock = 1_000_000 }) {
  const s = shared ?? fakeServer(server);
  let mem = structuredClone(initialMem);
  let clock = startClock;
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
    minGapMs: 0, now: () => clock, alerter, ...(handback === undefined ? {} : { handback }), ...(fence ? { fence } : {}), ...(call ? { call } : {}),
  });
  return { s, r, orca, logs, mem: () => mem, reportReads: () => reportReads, tick: (ms = 0) => ((clock += ms), r.tick()) };
}
const running = (id = "ctx_1") => ({ list: [{ dispatchId: id, outcome: "in_progress", host: "local", agent: "claude/x" }] });
const settle = (w, outcome = "succeeded") => (w.list = [{ ...w.list[0], outcome, state: outcome }]);

test("dispatch metadata PR: none, one, two, foreign repository and other dispatch", () => {
  const remote = "git@github.com:example-org/example-repo.git";
  const row = (url, dispatchId = "ctx_1") => ({ dispatchId, pr: { url, state: "open" } });
  assert.equal(dispatchPrUrl([], "ctx_1", remote), null);
  assert.equal(dispatchPrUrl([row(PR)], "ctx_1", remote), PR);
  assert.equal(dispatchPrUrl([row(PR), row(PR.replace("42", "43"))], "ctx_1", remote), null);
  assert.equal(dispatchPrUrl([row("https://github.com/other/repo/pull/42")], "ctx_1", remote), null);
  assert.equal(dispatchPrUrl([row(PR, "ctx_other")], "ctx_1", remote), null);
  assert.equal(dispatchPrUrl([row(PR)], "ctx_1", "https://evil.example/example-org/example-repo"), null);
});

for (const state of ["closed", "merged", "draft", null, undefined]) test(`R8 metadata PR requires open state: ${state}`, () => {
  assert.equal(dispatchPrUrl([{ dispatchId: "ctx_1", pr: { url: PR, state } }], "ctx_1", "https://github.com/example-org/example-repo.git"), null);
});

test("Orca PR adapter binds the exact dispatch to its workspace registered repository", async () => {
  const calls = [];
  const orca = makeOrca({ exec: (cli, args, opts, cb) => {
    calls.push(args);
    assert.equal(opts.cwd, "/");
    let result;
    if (args[0] === "orchestration") result = { dispatch: { id: "ctx_1" }, worker: { dispatchId: "ctx_1", worktreeId: "repo::/workspace" } };
    else if (args[0] === "worktree") result = { worktree: { repoId: "repo-id" } };
    else if (args[0] === "repo") result = { repo: { gitRemoteIdentity: { remoteUrl: "https://github.com/example-org/example-repo.git" } } };
    else result = { items: [{ dispatchId: "ctx_1", pr: { url: PR, state: "open" } }, { dispatchId: "ctx_other", pr: { url: PR.replace("42", "99"), state: "open" } }] };
    cb(null, JSON.stringify({ ok: true, result }));
  } });
  assert.equal(await orca.workerPrUrl("ctx_1", "bot-id"), PR);
  assert.deepEqual(calls.map(a => a.slice(0, 2)), [["orchestration", "worker-show"], ["worktree", "show"], ["repo", "show"], ["bot", "work"]]);
  assert.ok(calls[1].includes("id:repo::/workspace"));
  assert.ok(calls[2].includes("id:repo-id"));
});

for (const body of ["No URL", PR, `${PR} https://github.com/other/repo/pull/1`]) test(`report URL precedence: ${body}`, async () => {
  const workers = running();
  const h = harness({ workers, handback: true, report: { outcome: "succeeded", subject: "done", body } });
  let reads = 0;
  // The injected adapter stands in for Orca's structured records, never worker prose.
  h.orca.workerPrUrl = async () => { reads++; return PR.replace("42", "43"); };
  await h.tick(); settle(workers); await h.tick();
  const calls = h.s.calls.filter(c => c.op === "handback");
  assert.equal(reads, body === "No URL" ? 1 : 0);
  assert.equal(calls.length, body.includes("other/repo") ? 0 : 1);
  if (calls.length) assert.equal(calls[0].p.pr_url, body === "No URL" ? PR.replace("42", "43") : PR);
});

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

test("client: handback errors are classified by status: 409 replay and any 5xx transient; every 404 and other 4xx final", async () => {
  const hb = (status, error) => callFlightEndpoint({
    api: "https://x", tenant: "t", hostAgentId: "h", key: privateKey, op: "handback", clientRequestId: handbackRequestKey("ctx_1"), body: { flight_id: "f", task_id: "t" },
    fetchImpl: async () => ({ ok: false, status, text: async () => (error === null ? "Not Found" : JSON.stringify({ error })) }),
  });
  for (const [st, code] of [[409, "replay"], [503, "handback_pr_unverified"], [503, "grant_check_unavailable"], [500, "internal"], [502, null]]) {
    assert.equal((await hb(st, code)).retry, true, `${st} ${code}`);
  }
  for (const [st, code] of [[503, "replay"], [500, "handback_already_used"], [504, null]]) {
    assert.equal((await hb(st, code)).retry, true, `${st} ${code}: any 5xx is transient`);
  }
  for (const [st, code] of [[404, "not_available"], [404, null], [404, "flight_not_found"], [403, "handback_not_enabled"], [403, "not_granted"], [409, "handback_already_used"], [409, "task_not_in_progress"], [409, "handback_request_key_mismatch"], [409, "flight_not_live"], [400, "bad_request"],
    // A transient code name under the wrong status is final: the code is bound to its documented status.
    [404, "replay"], [400, "replay"], [403, "replay"], [404, "handback_pr_unverified"], [404, "grant_check_unavailable"], [409, "handback_pr_unverified"], [409, "grant_check_unavailable"], [400, "agent_check_unavailable"], [409, "agent_check_unavailable"]]) {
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

test("draft: the PR URL must stand on its own: a clean left boundary, no '.'/'..'/'.git' repo, nothing glued on", () => {
  for (const ok of [`PR: ${PR}`, `(${PR})`, `[link](${PR})`, `<${PR}>`, `"${PR}"`, `**${PR}**`, `${PR}.`, `${PR}/files`, `${PR}#discussion`, `- ${PR}, done`]) {
    assert.deepEqual(extractPrUrls(ok), [PR], ok);
  }
  for (const bad of [
    `x${PR}`, `see:${PR}`, `https://evil.example/?u=${PR}`, `https://evil.example/${PR}`, `a.${PR}`, `=${PR}`, `%2F${PR}`,
    "https://github.com/o/./pull/1", "https://github.com/o/../pull/1", "https://github.com/o/.git/pull/1", "https://github.com/-o/r/pull/1",
    `${PR}-x`, `${PR}_x`, `${PR}abc`, "https://github.com.evil.example/o/r/pull/1",
  ]) {
    assert.deepEqual(extractPrUrls(bad), [], bad);
  }
  assert.deepEqual(extractPrUrls("https://github.com/o/.github/pull/6"), ["https://github.com/o/.github/pull/6"], "a dot-led repo name is still a repo");
  assert.equal(buildHandbackDraft({ outcome: "succeeded", subject: "done", body: `redirect https://evil.example/r?to=${PR}` }).reason, "no_pr_url");
});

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

// An Orca CLI stand-in: worker-show per dispatch, one task-list. `dispatches`: id -> { taskId, terminal }.
const orcaExec = ({ dispatches, tasks }) => (cli, args, opts, cb) => {
  if (args[1] === "worker-show") {
    const id = args[args.indexOf("--dispatch") + 1];
    const d = dispatches[id];
    return cb(null, JSON.stringify({ ok: true, result: d ? { dispatchId: id, runId: "run_1", ...d } : {} }));
  }
  return cb(null, JSON.stringify({ ok: true, result: { tasks } }));
};
const wr = (o) => JSON.stringify({ provenance: "worker_report", outcome: "succeeded", subject: "S", body: "B", ...o });

test("orca.workerReport reads the worker's report from the dispatch task's result; no report is null", async () => {
  const exec = orcaExec({ dispatches: { ctx_1: { taskId: "task_1", terminal: "term_a" } }, tasks: [
    { id: "task_0", result: wr({ outcome: "failed", reportedBy: "term_a" }) },
    { id: "task_1", dispatch_id: null, result: wr({ reportedBy: "term_a", completedBy: "term_a" }) },
  ] });
  assert.deepEqual(await makeOrca({ cli: "orca", exec }).workerReport("ctx_1"), { outcome: "succeeded", subject: "S", body: "B" });
  const none = orcaExec({ dispatches: { ctx_1: { taskId: "t", terminal: "term_a" } }, tasks: [{ id: "t", result: null }] });
  assert.equal(await makeOrca({ cli: "orca", exec: none }).workerReport("ctx_1"), null);
  const noRun = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: {} }));
  await assert.rejects(makeOrca({ cli: "orca", exec: noRun }).workerReport("ctx_1"), "no run/task yet is a failed read, not 'no report'");
});

test("orca.workerReport is dispatch-scoped: a report from a later dispatch of the same task is never returned for an earlier one", async () => {
  // One Orca task, dispatched twice (a retry). Its `result` holds the LATER dispatch's report.
  const dispatches = { ctx_1: { taskId: "task_1", terminal: "term_first" }, ctx_2: { taskId: "task_1", terminal: "term_second" } };
  const later = wr({ body: "later PR https://github.com/o/r/pull/2", reportedBy: "term_second", completedBy: "term_second" });
  const orcaFor = (tasks) => makeOrca({ cli: "orca", exec: orcaExec({ dispatches, tasks }) });
  assert.equal(await orcaFor([{ id: "task_1", result: later }]).workerReport("ctx_1"), null, "settling ctx_1 must not hand back ctx_2's PR");
  assert.equal((await orcaFor([{ id: "task_1", result: later }]).workerReport("ctx_2")).body, "later PR https://github.com/o/r/pull/2");
  // The task row names its current dispatch: a later one owns the task even if the terminal matched.
  const first = wr({ reportedBy: "term_first", completedBy: "term_first" });
  assert.equal(await orcaFor([{ id: "task_1", dispatch_id: "ctx_2", result: first }]).workerReport("ctx_1"), null);
  assert.ok(await orcaFor([{ id: "task_1", dispatch_id: "ctx_1", result: first }]).workerReport("ctx_1"));
  // A report that names another dispatch, or whose reporter fields disagree, is not this dispatch's.
  assert.equal(await orcaFor([{ id: "task_1", result: wr({ reportedBy: "term_first", dispatchId: "ctx_2" }) }]).workerReport("ctx_1"), null);
  assert.equal(await orcaFor([{ id: "task_1", result: wr({ reportedBy: "term_first", completedBy: "term_second" }) }]).workerReport("ctx_1"), null);
  // No provenance to check (no reporter field, or no terminal named for the dispatch): null, never a guess.
  assert.equal(await orcaFor([{ id: "task_1", result: wr({}) }]).workerReport("ctx_1"), null);
  const noTerminal = makeOrca({ cli: "orca", exec: orcaExec({ dispatches: { ctx_1: { taskId: "task_1" } }, tasks: [{ id: "task_1", result: first }] }) });
  assert.equal(await noTerminal.workerReport("ctx_1"), null);
  // worker-show answering for another dispatch id is not this dispatch.
  const wrongShow = (cli, args, opts, cb) => cb(null, JSON.stringify({ ok: true, result: args[1] === "worker-show" ? { dispatchId: "ctx_9", runId: "run_1", taskId: "task_1", terminal: "term_first" } : { tasks: [{ id: "task_1", result: first }] } }));
  assert.equal(await makeOrca({ cli: "orca", exec: wrongShow }).workerReport("ctx_1"), null);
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

test("ON: the frozen draft is saved to flights.json BEFORE the first request; a crash after mupot accepted replays identical bytes", async () => {
  const w = running();
  let crashed = false;
  let savedAtFirstSend = null;
  const s = fakeServer();
  const orig = s.fetchImpl;
  let h;
  s.fetchImpl = async (url, init) => {
    if (url.endsWith("/handback") && savedAtFirstSend === null) savedAtFirstSend = structuredClone(h.mem().ctx_1?.handback ?? null);
    const res = await orig(url, init);
    if (url.endsWith("/handback")) crashed = true; // mupot accepted; the process dies before anything else is saved
    return res;
  };
  h = harness({ workers: w, handback: true, s, fence: () => !crashed });
  await h.tick();
  settle(w);
  await h.tick().catch(() => {});
  assert.equal(savedAtFirstSend?.pr_url, PR, "the draft was on disk when the first request went out");
  assert.equal(savedAtFirstSend?.result, `PR opened\n\n${REPORT.body}`);
  assert.equal(savedAtFirstSend?.tasks[T1].state, "pending");
  const first = s.calls.filter((c) => c.op === "handback");
  assert.equal(first.length, 1);
  assert.equal(h.mem().ctx_1.landed, false, "nothing after the request was saved (the crash)");
  // Restart: same flights.json and server; the worker's report has since changed. The frozen bytes are replayed
  // (no new read), still ahead of the land, and mupot answers idempotently.
  const h2 = harness({ workers: w, handback: true, s, mem: h.mem(), report: { outcome: "succeeded", subject: "edited", body: "https://github.com/o/r/pull/9" } });
  await h2.tick();
  const sent = s.calls.filter((c) => c.op === "handback");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].req.payload, sent[0].req.payload, "byte-identical payload after the restart");
  assert.notEqual(sent[1].req.nonce, sent[0].req.nonce);
  assert.equal(h2.reportReads(), 0, "the report is not read again");
  assert.deepEqual(s.calls.slice(-2).map((c) => c.op), ["handback", "land"], "replayed before the land");
  assert.equal(h2.mem().ctx_1.handback.state, "done");
  assert.equal(h2.mem().ctx_1.handback.tasks[T1].idempotent_replay, true);
});

test("ON: sequential handbacks before the land are bounded: at most HANDBACK_MAX_CALLS_PER_PASS calls, each with a short timeout", async () => {
  const many = Array.from({ length: HANDBACK_MAX_CALLS_PER_PASS + 3 }, (_, i) => `${String(i).padStart(8, "0")}-2222-3333-4444-555555555555`);
  const w = running();
  const timeouts = [];
  const h = harness({ workers: w, handback: true, tasks: many, call: (args) => (args.op === "handback" && timeouts.push(args.timeoutMs), callFlightEndpoint(args)) });
  await h.tick();
  settle(w);
  await h.tick();
  const ops = h.s.calls.map((c) => c.op);
  const landAt = ops.indexOf("land");
  assert.equal(ops.slice(0, landAt).filter((o) => o === "handback").length, HANDBACK_MAX_CALLS_PER_PASS, "the land waits for at most the cap");
  assert.ok(timeouts.length > 0 && timeouts.every((t) => t === HANDBACK_TIMEOUT_MS));
  await h.tick(1_000);
  assert.equal(h.s.calls.filter((c) => c.op === "handback").length, many.length, "the rest go out on later passes, after the land");
  assert.equal(new Set(h.s.calls.filter((c) => c.op === "handback").map((c) => c.p.task_id)).size, many.length, "each task once");
  assert.equal(h.mem().ctx_1.handback.state, "done");
});

test("ON: a settled handback drops the result prose from flights.json (accepted or final fallback); a pending one keeps it", async () => {
  const w = running();
  const h = harness({ workers: w, handback: true });
  await h.tick();
  settle(w);
  await h.tick();
  assert.equal(h.mem().ctx_1.handback.state, "done");
  assert.equal("result" in h.mem().ctx_1.handback, false);
  assert.equal(h.mem().ctx_1.handback.pr_url, PR, "the PR URL is kept");
  for (const answer of [[403, { error: "handback_not_enabled" }], [503, { error: "grant_check_unavailable" }]]) {
    const w2 = running();
    const h2 = harness({ workers: w2, handback: true, server: { handback: () => answer } });
    await h2.tick();
    settle(w2);
    await h2.tick();
    if (answer[0] === 503) {
      assert.equal(h2.mem().ctx_1.handback.state, "pending");
      assert.equal(typeof h2.mem().ctx_1.handback.result, "string", "a pending handback keeps its frozen result");
      for (let i = 0; i < 20; i++) await h2.tick(600_000);
    }
    assert.equal(h2.mem().ctx_1.handback.state, "fallback");
    assert.equal("result" in h2.mem().ctx_1.handback, false, `${answer[0]}: dropped once settled`);
  }
  const w3 = running();
  const h3 = harness({ workers: w3, handback: true, server: { handback: () => [503, { error: "internal" }] } });
  await h3.tick();
  settle(w3);
  await h3.tick();
  h3.mem().ctx_1.landed = true;
  await h3.tick(600_000);
  assert.equal(h3.mem().ctx_1.handback.reason, "flight_settled");
  assert.equal("result" in h3.mem().ctx_1.handback, false);
});

test("whoami: an optional boolean `handback` per granted agent is parsed; anything else is left out", async () => {
  const A = "agent-helper";
  assert.equal(parseGranted([{ agent_id: A, handback: true }])[0].handback, true);
  assert.equal(parseGranted([{ agent_id: A, handback: false }])[0].handback, false);
  assert.equal("handback" in parseGranted([{ agent_id: A }])[0], false, "omitted stays omitted");
  for (const v of ["false", 0, 1, null, {}, "true"]) assert.equal("handback" in parseGranted([{ agent_id: A, handback: v }])[0], false, `non-boolean ${JSON.stringify(v)} ignored`);
  const json = (body) => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => body });
  const r = await whoamiByKey({ api: "https://x", tenant: "t", key: privateKey, fetchImpl: async () => json({ ok: true, agent_id: "host1", tenant: "t", granted: [{ agent_id: A, handback: false }, { agent_id: "other", handback: "no" }] }) });
  assert.deepEqual(r.granted.map((g) => g.handback), [false, undefined]);
});

test("ON + whoami: `handback: false` for the flight's agent skips quietly (no request, no alert); true or omitted hands back", async () => {
  const grant = (v) => [200, { ok: true, agent_id: "host1", tenant: "t", granted: [{ agent_id: "agent-helper", ...(v === undefined ? {} : { handback: v }) }, { agent_id: "someone-else", handback: false }] }];
  for (const [label, whoami, expectHandback] of [
    ["false", () => grant(false), false],
    ["true", () => grant(true), true],
    ["omitted", () => grant(undefined), true],
    ["non-boolean", () => grant("false"), true],
    ["older mupot (404)", () => [404, { error: "not_found" }], true],
    ["whoami for another host", () => [200, { ok: true, agent_id: "host2", tenant: "t", granted: [{ agent_id: "agent-helper", handback: false }] }], true],
  ]) {
    const w = running();
    const alerts = [];
    const h = harness({ workers: w, handback: true, server: { whoami }, alerter: { alert: (k, t) => alerts.push([k, t]), clear() {} } });
    await h.tick();
    settle(w);
    await h.tick();
    await h.tick(600_000);
    assert.equal(h.s.whoamiCalls.length >= 1, true, label);
    assert.equal(h.s.calls.some((c) => c.op === "handback"), expectHandback, label);
    assert.ok(h.s.calls.some((c) => c.op === "land"), `${label}: the land is sent as before`);
    assert.deepEqual(alerts, [], `${label}: no alert`);
    if (!expectHandback) {
      assert.equal(h.mem().ctx_1.handback.state, "fallback");
      assert.equal(h.mem().ctx_1.handback.reason, "handback_off_for_agent");
      assert.equal(h.reportReads(), 0, "not even the report is read");
      assert.equal(h.logs.filter((l) => /handback .*not done/.test(l)).length, 1, "one log line");
    } else assert.equal(h.mem().ctx_1.handback.state, "done", label);
  }
  // OFF: no whoami is asked at all.
  const w = running();
  const off = harness({ workers: w, server: { whoami: () => grant(true) } });
  await off.tick();
  settle(w);
  await off.tick();
  assert.equal(off.s.whoamiCalls.length, 0);
});

test("ON + whoami: one whoami answer is reused for HANDBACK_WHOAMI_TTL_MS; a flip to false stops a pending retry", async () => {
  let flag = true;
  let n = 0;
  const w = running();
  const h = harness({ workers: w, handback: true, server: {
    whoami: () => [200, { ok: true, agent_id: "host1", tenant: "t", granted: [{ agent_id: "agent-helper", handback: flag }] }],
    handback: () => (n++, [503, { error: "handback_pr_unverified" }]),
  } });
  await h.tick();
  settle(w);
  await h.tick();
  assert.equal(n, 1);
  assert.equal(h.s.whoamiCalls.length, 1);
  await h.tick(30_000); // retry due, whoami still cached
  assert.equal(n, 2);
  assert.equal(h.s.whoamiCalls.length, 1);
  flag = false;
  await h.tick(HANDBACK_WHOAMI_TTL_MS + 1_000); // cache expired: asked again, now false
  assert.equal(h.s.whoamiCalls.length, 2);
  assert.equal(n, 2, "no further handback request");
  assert.equal(h.mem().ctx_1.handback.state, "fallback");
  assert.equal(h.mem().ctx_1.handback.reason, "handback_off_for_agent");
  assert.equal(h.mem().ctx_1.handback.tasks[T1].state, "fallback");
  assert.equal("result" in h.mem().ctx_1.handback, false);
});

test("ON + whoami: a whoami that never answers is cut off by the handback timeout; the handback and land go on", async () => {
  const w = running();
  const s = fakeServer();
  const orig = s.fetchImpl;
  let signalled = false;
  s.fetchImpl = (url, init) => {
    if (!url.endsWith("/api/fleet/events/whoami")) return orig(url, init);
    signalled = init.signal instanceof AbortSignal;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  };
  let mem = {};
  const r = makeFlightReporter({
    orca: { listWorkers: async () => ({ workers: w.list }), workerTaskText: async () => TXT(), workerReport: async () => REPORT },
    api: "https://x", tenant: "t", hostAgentId: "host1", key: privateKey, agentId: "agent-helper",
    store: { load: () => mem, save: (v) => (mem = structuredClone(v)) }, fetchImpl: s.fetchImpl, minGapMs: 0, handback: true, handbackTimeoutMs: 20,
  });
  await r.tick();
  settle(w);
  await r.tick();
  assert.equal(signalled, true);
  assert.deepEqual(s.calls.map((c) => c.op), ["start", "handback", "land"]);
});

test("client: handbackRetryable binds each transient code to its documented status", () => {
  assert.equal(handbackRetryable(409, "replay"), true);
  assert.equal(handbackRetryable(503, "handback_pr_unverified"), true);
  assert.equal(handbackRetryable(503, "grant_check_unavailable"), true);
  assert.equal(handbackRetryable(500, "anything"), true);
  for (const [st, code] of [[404, "replay"], [409, "handback_pr_unverified"], [404, "grant_check_unavailable"], [400, "replay"], [409, "handback_already_used"], [429, "replay"], [600, "replay"]]) {
    assert.equal(handbackRetryable(st, code), false, `${st} ${code}`);
  }
});

test("service: `handback: true` in fleets.json reaches the reporter; without it nothing is handed back", async (t) => {
  const { createSeatlink } = await import("../lib/service.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

test("draft: ..git / ...git / .git.git suffix normalization edge cases are rejected while valid .git suffixes normalize", () => {
  for (const bad of [
    "https://github.com/example-org/..git/pull/1",
    "https://github.com/example-org/...git/pull/2",
    "https://github.com/example-org/.git.git/pull/3",
  ]) {
    assert.deepEqual(extractPrUrls(bad), [], bad);
  }
  assert.deepEqual(extractPrUrls("https://github.com/example-org/example-repo.git/pull/42"), [PR]);
  assert.deepEqual(extractPrUrls("https://github.com/example-org/.github.git/pull/6"), ["https://github.com/example-org/.github/pull/6"]);
});

test("legacy multi-target handback: runLegacyStart persists agent_id so whoami handback:false is honored per agent", async () => {
  const s = fakeServer({
    whoami: () => [200, {
      ok: true,
      agent_id: "host1",
      tenant: "t",
      granted: [
        { agent_id: "agent-a", handback: true },
        { agent_id: "agent-b", handback: false },
      ],
    }],
  });
  let mem = {};
  let clock = 1_000_000;
  const workers = [
    { dispatchId: "ctx_a", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_b", outcome: "in_progress", host: "local" },
  ];
  const texts = {
    ctx_a: TXT([T1]).replace("agent-helper", "agent-a"),
    ctx_b: TXT([T2]).replace("agent-helper", "agent-b"),
  };
  const r = makeFlightReporter({
    orca: {
      listWorkers: async () => ({ workers }),
      workerTaskText: async (id) => texts[id],
      workerReport: async () => REPORT,
    },
    api: "https://x",
    tenant: "t",
    hostAgentId: "host1",
    key: privateKey,
    legacyTargets: [
      { agentId: "agent-a", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" },
      { agentId: "agent-b", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" },
    ],
    store: { load: () => mem, save: (v) => (mem = structuredClone(v)) },
    fetchImpl: s.fetchImpl,
    minGapMs: 0,
    now: () => clock,
    handback: true,
  });
  await r.tick();
  assert.equal(mem.ctx_a.agent_id, "agent-a", "runLegacyStart must persist agent_id");
  assert.equal(mem.ctx_b.agent_id, "agent-b", "runLegacyStart must persist agent_id");

  workers[0] = { dispatchId: "ctx_a", outcome: "succeeded", state: "succeeded", host: "local" };
  workers[1] = { dispatchId: "ctx_b", outcome: "succeeded", state: "succeeded", host: "local" };
  await r.tick();

  const hbCalls = s.calls.filter((c) => c.op === "handback");
  assert.equal(hbCalls.length, 1, "only agent-a (handback:true) hands back; agent-b (handback:false) must be skipped");
  assert.equal(hbCalls[0].p.task_id, T1);
  assert.equal(mem.ctx_a.handback.state, "done");
  assert.equal(mem.ctx_b.handback.state, "fallback");
  assert.equal(mem.ctx_b.handback.reason, "handback_off_for_agent");
});

test("legacy pre-existing records without agent_id (multi-target and mixed Orca mode) still honor whoami handback:false", async () => {
  // 1. Two legacy targets, pre-existing persisted record without agent_id:
  //    - ctx_text resolves agent-b from workerTaskText -> skipped
  //    - ctx_notext cannot read workerTaskText -> fails closed because a candidate on host1 has handback:false
  const s1 = fakeServer({
    whoami: () => [200, {
      ok: true,
      agent_id: "host1",
      tenant: "t",
      granted: [
        { agent_id: "agent-a", handback: true },
        { agent_id: "agent-b", handback: false },
      ],
    }],
  });
  s1.flights.set("ctx_text", { id: "f-1", status: "running", crid: "ctx_text" });
  s1.flights.set("ctx_notext", { id: "f-2", status: "running", crid: "ctx_notext" });
  let mem1 = {
    ctx_text: { flight_id: "f-1", host_agent_id: "host1", landed: false, task_ids: [T1] },
    ctx_notext: { flight_id: "f-2", host_agent_id: "host1", landed: false, task_ids: [T2] },
  };
  const r1 = makeFlightReporter({
    orca: {
      listWorkers: async () => ({
        workers: [
          { dispatchId: "ctx_text", outcome: "succeeded", state: "succeeded", host: "local" },
          { dispatchId: "ctx_notext", outcome: "succeeded", state: "succeeded", host: "local" },
        ],
      }),
      workerTaskText: async (id) => {
        if (id === "ctx_text") return TXT([T1]).replace("agent-helper", "agent-b");
        throw new Error("task gone");
      },
      workerReport: async () => REPORT,
    },
    api: "https://x",
    tenant: "t",
    hostAgentId: "host1",
    key: privateKey,
    legacyTargets: [
      { agentId: "agent-a", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" },
      { agentId: "agent-b", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" },
    ],
    store: { load: () => mem1, save: (v) => (mem1 = structuredClone(v)) },
    fetchImpl: s1.fetchImpl,
    minGapMs: 0,
    handback: true,
  });
  await r1.tick();
  assert.equal(s1.calls.filter((c) => c.op === "handback").length, 0, "neither record may bypass handback:false");
  assert.equal(mem1.ctx_text.agent_id, "agent-b");
  assert.equal(mem1.ctx_text.handback.reason, "handback_off_for_agent");
  assert.equal(mem1.ctx_notext.handback.reason, "handback_off_for_agent");

  // 2. Mixed / Orca mode with an existing legacy flight record lacking agent_id: honors handback:false
  const BOT_A = "00000000-0000-4000-8000-000000000003";
  const s2 = fakeServer({
    whoami: () => [200, {
      ok: true,
      agent_id: "host1",
      tenant: "t",
      granted: [
        { agent_id: "agent-orca", handback: true },
        { agent_id: "agent-legacy", handback: false },
      ],
    }],
  });
  s2.flights.set("ctx_mixed_leg", { id: "f-leg", status: "running", crid: "ctx_mixed_leg" });
  let mem2 = {
    ctx_mixed_leg: { flight_id: "f-leg", host_agent_id: "host1", source: "legacy_markers", landed: false, task_ids: [T1] },
  };
  const r2 = makeFlightReporter({
    orca: {
      listWorkers: async () => ({
        workers: [{ dispatchId: "ctx_mixed_leg", outcome: "succeeded", state: "succeeded", host: "local" }],
        complete: true,
      }),
      listBotWork: async () => ({ items: [] }),
      workerReport: async () => REPORT,
    },
    api: "https://x",
    tenant: "t",
    hostAgentId: "host1",
    key: privateKey,
    flightSource: "orca",
    targetsForBot: () => new Map([[BOT_A, { agentId: "agent-orca", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" }]]),
    legacyTargets: [
      { agentId: "agent-legacy", hostAgentId: "host1", key: privateKey, tenant: "t", api: "https://x" },
    ],
    store: { load: () => mem2, save: (v) => (mem2 = structuredClone(v)) },
    fetchImpl: s2.fetchImpl,
    minGapMs: 0,
    handback: true,
  });
  await r2.tick();
  assert.equal(s2.calls.filter((c) => c.op === "handback").length, 0, "mixed mode must honor handback:false for legacy record");
  assert.equal(mem2.ctx_mixed_leg.handback.state, "fallback");
  assert.equal(mem2.ctx_mixed_leg.handback.reason, "handback_off_for_agent");
});
