// Orca-record flight reporting (Slice 1a): build flights from Orca's structured records
// (`bot work list`, `worker-show --full`, `worktree show`, `bot item list`) and alert loudly
// whenever a managed flight-enabled bot's worker fails to obtain or maintain a flight.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  makeFlightReporter,
  extractMupotTaskUrls,
  isChildDispatch,
  resolveDispatchOwner,
  resolveDispatchLineage,
  lineageFlightCoverage,
  normalizeFlightSource,
  clampMissingGrace,
  clampAlertEscalate,
  clampRetryAlert,
  clampOrcaReadAlert,
  FAILED_GRACE_MS,
  MAX_BOT_MAIL_RETRIES,
} from "../lib/flights.mjs";
import { canonicalFlightMessage } from "../lib/flights-client.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { makeAlerter } from "../lib/alerts.mjs";
import { createSeatlink } from "../lib/service.mjs";

const API = "https://mupot.example.com";
const TENANT = "example-tenant";
const HOST_ID = "00000000-0000-4000-8000-000000000001";
const AGENT_ALPHA = "00000000-0000-4000-8000-000000000002";
const BOT_ALPHA = "00000000-0000-4000-8000-000000000003";
const AGENT_BETA = "00000000-0000-4000-8000-000000000004";
const BOT_BETA = "00000000-0000-4000-8000-000000000005";
const AGENT_OBSERVER = "00000000-0000-4000-8000-000000000006";
const BOT_OBSERVER = "00000000-0000-4000-8000-000000000007";
const BOT_UNMANAGED = "00000000-0000-4000-8000-000000000008";
const AGENT_DYNAMIC = "00000000-0000-4000-8000-000000000009";
const BOT_DYNAMIC = "00000000-0000-4000-8000-00000000000a";
const TASK_1 = "00000000-0000-4000-8000-000000000091";
const TASK_2 = "00000000-0000-4000-8000-000000000092";
const TASK_3 = "00000000-0000-4000-8000-000000000093";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

function makeTarget(botId, agentId, extra = {}) {
  return {
    agentId,
    seat: `seat-${botId.slice(-2)}`,
    fleet: "example-fleet",
    hostAgentId: HOST_ID,
    key: privateKey,
    tenant: TENANT,
    api: API,
    ...extra,
  };
}

function makeFakeMupot({ startReply = null, landReply = null, taskStatusReply = null } = {}) {
  const calls = [];
  const flights = new Map();
  let seq = 0;
  const fetchImpl = async (url, init) => {
    const op = url.split("/").pop();
    const req = JSON.parse(init.body);
    const msg = canonicalFlightMessage({
      tenant: TENANT,
      host_agent_id: req.host_agent_id,
      op,
      client_request_id: req.client_request_id,
      ts: req.ts,
      nonce: req.nonce,
      payload: req.payload,
    });
    assert.ok(crypto.verify(null, msg, publicKey, Buffer.from(req.sig, "base64url")), `bad sig for ${op}`);
    const p = JSON.parse(req.payload);
    calls.push({ op, crid: req.client_request_id, p });
    const reply = (status, o) => ({ ok: status < 300, status, text: async () => (typeof o === "string" ? o : JSON.stringify(o)) });
    if (op === "start") {
      if (startReply) {
        const custom = startReply(p, req);
        if (custom) return reply(custom[0], custom[1]);
      }
      if (!flights.has(req.client_request_id)) {
        flights.set(req.client_request_id, { id: `flt-${++seq}`, agent_id: p.agent_id, task_ids: p.task_ids, status: "running", live: true });
      }
      const f = flights.get(req.client_request_id);
      return reply(201, { ok: true, flight: f });
    }
    if (op === "land") {
      if (landReply) {
        const custom = landReply(p, req);
        if (custom) return reply(custom[0], custom[1]);
      }
      const f = [...flights.values()].find((x) => x.id === p.flight_id);
      if (!f) return reply(404, { error: "flight_not_found" });
      f.status = p.outcome === "succeeded" ? "landed" : "failed";
      return reply(200, { ok: true, flight_id: f.id, outcome: p.outcome, status: f.status });
    }
    if (op === "task-status") {
      if (taskStatusReply) {
        const custom = taskStatusReply(p, req);
        if (custom) return reply(custom[0], custom[1]);
      }
      return reply(200, {
        ok: true,
        flight_id: p.flight_id,
        task_id: p.task_id,
        flight_status: "running",
        flight_cancelled: false,
        task_status: "approved",
        latest_verdict: "approved",
        complete: true,
      });
    }
    return reply(404, "Not Found");
  };
  return { fetchImpl, calls, flights };
}

function makeTestHarness({
  targets = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]),
  workers = [],
  botWork = {},
  botItems = {},
  workerDetails = {},
  worktrees = {},
  taskText = {},
  sendBotMailImpl = null,
  mupotOpts = {},
  reporterOpts = {},
  initialMem = {},
} = {}) {
  let clock = 1_000_000;
  let mem = structuredClone(initialMem);
  const logs = [];
  const mails = [];
  const alerts = [];
  let mailSeq = 0;
  const alerter = {
    open: new Map(),
    alert(key, text) {
      this.open.set(key, text);
      alerts.push({ key, text, at: clock });
      return true;
    },
    clear(key) {
      this.open.delete(key);
    },
    isOpen(key) {
      return this.open.has(key);
    },
  };
  const state = { workers, botWork, botItems, workerDetails, worktrees, taskText };
  let workerTaskTextCalls = 0;
  const orca = {
    async listWorkers() {
      if (typeof state.workers === "function") return state.workers();
      return { workers: state.workers, complete: true };
    },
    async listBotWork(botId) {
      if (typeof state.botWork === "function") return state.botWork(botId);
      const v = state.botWork[botId];
      if (v instanceof Error) throw v;
      return { botName: "bot", items: v ?? [], workspaces: [] };
    },
    async listBotItems(botId, opts) {
      if (typeof state.botItems === "function") return state.botItems(botId, opts);
      const v = state.botItems[botId];
      if (v instanceof Error) throw v;
      const items = v ?? [];
      if (opts?.link?.startsWith("dispatch:")) {
        const dispatchId = opts.link.slice("dispatch:".length);
        return {
          botId,
          items: items.filter((it) => (it.links ?? []).some((l) => l.kind === "dispatch" && l.ref === dispatchId)),
        };
      }
      return { botId, items };
    },
    async workerShow(dispatchId, opts) {
      assert.equal(opts?.full, true, "workerShow must be called with { full: true }");
      if (typeof state.workerDetails === "function") return state.workerDetails(dispatchId, opts);
      const d = state.workerDetails[dispatchId];
      if (d instanceof Error) throw d;
      return d ?? {
        dispatchId,
        runId: `run_${dispatchId}`,
        dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 },
        worker: { startOptions: { repo: "example-org/example-repo" } },
      };
    },
    async showWorktree(selector) {
      if (typeof state.worktrees === "function") return state.worktrees(selector);
      const wt = state.worktrees[selector];
      if (wt instanceof Error) throw wt;
      if (wt === undefined) {
        const err = new Error("not found");
        err.code = "not_found";
        throw err;
      }
      return wt;
    },
    async workerTaskText(dispatchId) {
      workerTaskTextCalls++;
      if (typeof state.taskText === "function") return state.taskText(dispatchId);
      const t = state.taskText[dispatchId];
      if (t instanceof Error) throw t;
      return t ?? "";
    },
    async sendBotMail(args) {
      mails.push({ ...args, at: clock });
      if (sendBotMailImpl) return sendBotMailImpl(args);
      return { accepted: true, verified: true, messageId: `msg_${++mailSeq}` };
    },
  };
  const mupot = makeFakeMupot(mupotOpts);
  const store = {
    load: () => structuredClone(mem),
    save: (v) => { mem = structuredClone(v); },
  };
  const reporter = makeFlightReporter({
    orca,
    api: API,
    tenant: TENANT,
    flightSource: "orca",
    targetsForBot: typeof targets === "function" ? targets : () => targets,
    alerter,
    store,
    log: (m) => logs.push(m),
    fetchImpl: mupot.fetchImpl,
    minGapMs: 0,
    now: () => clock,
    ...reporterOpts,
  });
  return {
    reporter,
    orca,
    mupot,
    alerter,
    state,
    logs,
    mails,
    alerts,
    store,
    mem: () => mem,
    now: () => clock,
    advance: (ms) => { clock += ms; },
    workerTaskTextCalls: () => workerTaskTextCalls,
    tick: (ms = 0, opts = {}) => { clock += ms; return reporter.tick(opts); },
  };
}

// ── 1. Orca CLI read-only anonymous wrappers ─────────────────────────────────────────────────────

test("orca wrappers: listBotWork, listBotItems, showWorktree, workerShow run anonymous with cwd=/", async () => {
  const seen = [];
  const exec = (cli, args, opts, cb) => {
    seen.push({ cli, args, cwd: opts.cwd, env: opts.env });
    cb(null, JSON.stringify({ ok: true, result: { ok: 1 } }));
  };
  const saved = {
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
  };
  process.env.ORCA_AGENT_SESSION_ID = "sess-leak";
  process.env.ORCA_TERMINAL_HANDLE = "term-leak";
  process.env.CODEX_THREAD_ID = "codex-leak";
  try {
    const orca = makeOrca({ cli: "orca", exec });
    await orca.listBotWork(BOT_ALPHA);
    await orca.listBotItems(BOT_ALPHA, { all: true, link: "dispatch:ctx_1", limit: 50, cursor: "cur_1" });
    await orca.showWorktree("id:wt_1");
    await orca.workerShow("ctx_1", { full: true });
    await orca.workerShow("ctx_2");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(seen.length, 5);
  assert.deepEqual(seen[0].args, ["bot", "work", "list", "--bot", BOT_ALPHA, "--json"]);
  assert.deepEqual(seen[1].args, ["bot", "item", "list", "--bot", BOT_ALPHA, "--all", "--link", "dispatch:ctx_1", "--limit", "50", "--cursor", "cur_1", "--json"]);
  assert.deepEqual(seen[2].args, ["worktree", "show", "--worktree", "id:wt_1", "--json"]);
  assert.deepEqual(seen[3].args, ["orchestration", "worker-show", "--dispatch", "ctx_1", "--full", "--json"]);
  assert.deepEqual(seen[4].args, ["orchestration", "worker-show", "--dispatch", "ctx_2", "--json"]);
  for (const call of seen) {
    assert.equal(call.cwd, "/");
    assert.equal(call.env.ORCA_AGENT_SESSION_ID, undefined);
    assert.equal(call.env.ORCA_TERMINAL_HANDLE, undefined);
    assert.equal(call.env.CODEX_THREAD_ID, undefined);
  }
});

// ── 2. Config clamping & pure helpers ────────────────────────────────────────────────────────────

test("config clamps: defaults, floors, and zero escalation allowed", () => {
  assert.equal(normalizeFlightSource(undefined), "legacy_markers");
  assert.equal(normalizeFlightSource("legacy_markers"), "legacy_markers");
  assert.equal(normalizeFlightSource("orca"), "orca");
  assert.equal(normalizeFlightSource("unknown"), "legacy_markers");

  assert.equal(clampMissingGrace(undefined), 60_000);
  assert.equal(clampMissingGrace(5_000), 30_000);
  assert.equal(clampMissingGrace(90_000), 90_000);

  assert.equal(clampAlertEscalate(undefined), 600_000);
  assert.equal(clampAlertEscalate(0), 0);
  assert.equal(clampAlertEscalate(-1), 600_000);
  assert.equal(clampAlertEscalate(120_000), 120_000);

  assert.equal(clampRetryAlert(undefined), 300_000);
  assert.equal(clampRetryAlert(10_000), 60_000);
  assert.equal(clampRetryAlert(180_000), 180_000);

  assert.equal(clampOrcaReadAlert(undefined), 300_000);
  assert.equal(clampOrcaReadAlert(10_000), 60_000);
  assert.equal(clampOrcaReadAlert(240_000), 240_000);
});

test("extractMupotTaskUrls: strict origin, path UUID regex, dedupe, and rejects unsafe URLs", () => {
  const links = [
    { kind: "url", ref: `${API}/tasks/${TASK_1.toUpperCase()}` },
    { kind: "url", ref: `${API}/tasks/${TASK_1}/` },
    { kind: "url", ref: `${API}/api/tasks/${TASK_2}` },
    // Cross-origin host, scheme, and port — MUST be rejected
    { kind: "url", ref: `https://evil.example.com/tasks/${TASK_3}` },
    { kind: "url", ref: `http://mupot.example.com/tasks/${TASK_3}` },
    { kind: "url", ref: `https://mupot.example.com:8443/tasks/${TASK_3}` },
    // Credentials, query strings, fragments, extra path segments, backslashes, non-url kinds — MUST be rejected
    { kind: "url", ref: `https://user:pass@mupot.example.com/tasks/${TASK_3}` },
    { kind: "url", ref: `${API}/tasks/${TASK_3}?foo=bar` },
    { kind: "url", ref: `${API}/tasks/${TASK_3}?` },
    { kind: "url", ref: `${API}/tasks/${TASK_3}#frag` },
    { kind: "url", ref: `${API}/tasks/${TASK_3}#` },
    { kind: "url", ref: `${API}/tasks/${TASK_3}/comments` },
    { kind: "url", ref: `${API}/other/${TASK_3}` },
    { kind: "url", ref: `${API}\\tasks\\${TASK_3}` },
    { kind: "url", ref: `${API}/tasks/not-a-uuid` },
    { kind: "pr", ref: `${API}/tasks/${TASK_3}` },
    { kind: "dispatch", ref: "ctx_1" },
  ];
  assert.deepEqual(extractMupotTaskUrls(links, API), [TASK_1, TASK_2]);
  assert.deepEqual(extractMupotTaskUrls(links, "not-a-url"), []);
});

test("isChildDispatch: preserves top-level depth===1 workers and skips depth>1 or creatorDispatchId!=null", () => {
  assert.equal(isChildDispatch({ dispatch: { depth: 0, creatorDispatchId: null } }), false);
  assert.equal(isChildDispatch({ dispatch: { depth: 1, creatorDispatchId: null } }), false);
  assert.equal(isChildDispatch({ dispatch: { depth: 1, creatorDispatchId: "ctx_parent" } }), true);
  assert.equal(isChildDispatch({ dispatch: { depth: 2, creatorDispatchId: "ctx_parent" } }), true);
  assert.equal(isChildDispatch({ dispatch: { depth: 2, creatorDispatchId: null } }), true);
  assert.equal(isChildDispatch(null), false);
});

// ── 3. Multi-bot routing, wake-only grant_reload safety, revocation & duplicate_bot_mapping ─────

test("service.mjs multi-bot routing: two flight_reporting:true bots fly under own agent_id; non-opted-in seat excluded", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-svc-"));
  try {
  const keyFile = path.join(dir, "host.jwk");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  const mupot = makeFakeMupot();
  let mem = {};
  const mails = [];
  const alerts = [];
  const alerter = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} };
  const orca = {
    async listWorkers() {
      return {
        workers: [
          { dispatchId: "ctx_alpha", taskId: "t_a", state: "ready", outcome: "in_progress", host: "local", agent: "claude/claude-opus-5-5" },
          { dispatchId: "ctx_beta", taskId: "t_b", state: "ready", outcome: "in_progress", host: "local", agent: "codex/gpt-5" },
          { dispatchId: "ctx_obs", taskId: "t_o", state: "ready", outcome: "in_progress", host: "local", agent: "claude/claude-opus-5-5", workspace: "wt-obs" },
        ],
        complete: true,
      };
    },
    async listBotWork(botId) {
      if (botId === BOT_ALPHA) return { items: [{ dispatchId: "ctx_alpha" }] };
      if (botId === BOT_BETA) return { items: [{ dispatchId: "ctx_beta" }] };
      throw new Error(`unexpected listBotWork for non-flight bot ${botId}`);
    },
    async workerShow(dispatchId, opts) {
      assert.equal(opts?.full, true);
      return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: { startOptions: { repo: "example-org/example-repo" } } };
    },
    async showWorktree(selector) {
      if (selector === "wt-obs") {
        return { botOwned: true, worktree: { botOwner: { botId: BOT_OBSERVER, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_obs" } } };
      }
      const err = new Error("not found");
      err.code = "not_found";
      throw err;
    },
    async listBotItems(botId, { link }) {
      if (botId === BOT_ALPHA && link === "dispatch:ctx_alpha") {
        return { items: [{ number: 101, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_alpha" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] };
      }
      if (botId === BOT_BETA && link === "dispatch:ctx_beta") {
        return { items: [{ number: 102, owner: { botId: BOT_BETA }, links: [{ kind: "dispatch", ref: "ctx_beta" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] }] };
      }
      return { items: [] };
    },
    async sendBotMail(m) { mails.push(m); return { accepted: true, messageId: "m1" }; },
  };
  const svc = createSeatlink({
    config: {
      mupot_api_url: API,
      mupot_tenant: TENANT,
      flight_source: "orca",
      stream_watch_ms: 0,
      fleets: [{
        name: "main-fleet",
        host: "host-a",
        mode: "observe",
        flight_reporting: true,
        host_agent_id: HOST_ID,
        host_key_file: keyFile,
        seats: [
          { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
          { seat: "beta", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true },
          { seat: "observer", delivery_kind: "bot", bot_id: BOT_OBSERVER, mupot_agent_id: AGENT_OBSERVER, enabled: true },
        ],
      }],
    },
    orca,
    alerter,
    registry: { lookup: () => null },
    state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
    host: "host-a",
    log: () => {},
    herdrRunning: () => false,
    fetchImpl: mupot.fetchImpl,
  });
  await svc.tickFlights();
  await svc.stop();

  assert.equal(mupot.calls.length, 2);
  const byAgent = new Map(mupot.calls.map((c) => [c.p.agent_id, c.p]));
  assert.deepEqual(byAgent.get(AGENT_ALPHA).task_ids, [TASK_1]);
  assert.equal(byAgent.get(AGENT_ALPHA).harness, "claude");
  assert.equal(byAgent.get(AGENT_ALPHA).model, "claude-opus-5-5");
  assert.deepEqual(byAgent.get(AGENT_BETA).task_ids, [TASK_2]);
  assert.equal(byAgent.get(AGENT_BETA).harness, "codex");
  assert.equal(mem.ctx_obs.skipped, "unmanaged_bot");
  assert.deepEqual(mails, []);
  assert.deepEqual(alerts, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("service.mjs grant_reload: dynamic wake-only seat is NOT auto-enrolled; revoked seat is dropped immediately", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-reload-"));
  try {
  const keyFile = path.join(dir, "host.jwk");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  const mupot = makeFakeMupot();
  let mem = {};
  const mails = [];
  const alerts = [];
  const alerter = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} };
  const activeWorkers = [
    { dispatchId: "ctx_dyn", taskId: "t_d", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-dyn" },
  ];
  const orca = {
    async listWorkers() { return { workers: activeWorkers, complete: true }; },
    async listBotWork(botId) {
      if (botId === BOT_ALPHA) return { items: activeWorkers.filter((w) => w.dispatchId === "ctx_after_revoke").map((w) => ({ dispatchId: w.dispatchId })) };
      throw new Error(`dynamic wake-only bot ${botId} must not be queried for flight reporting`);
    },
    async workerShow(dispatchId, opts) {
      assert.equal(opts?.full, true);
      return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
    },
    async showWorktree(selector) {
      if (selector === "wt-dyn") {
        return { botOwned: true, worktree: { botOwner: { botId: BOT_DYNAMIC, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_dyn" } } };
      }
      if (selector === "wt-revoked") {
        return { botOwned: true, worktree: { botOwner: { botId: BOT_ALPHA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_after_revoke" } } };
      }
      const err = new Error("not found");
      err.code = "not_found";
      throw err;
    },
    async listBotItems() { return { items: [] }; },
    async sendBotMail(m) { mails.push(m); return { accepted: true, messageId: "m1" }; },
  };
  const fleet = {
    name: "init-fleet",
    host: "host-a",
    mode: "observe",
    transport: "channel",
    auth_mode: "oauth-harness",
    flight_reporting: true,
    host_agent_id: HOST_ID,
    host_key_file: keyFile,
    seats: [
      { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
    ],
  };
  const svc = createSeatlink({
    config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, fleets: [fleet] },
    orca,
    alerter,
    registry: { lookup: () => null },
    state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
    host: "host-a",
    log: () => {},
    herdrRunning: () => false,
    fetchImpl: mupot.fetchImpl,
    openChannel: () => Promise.resolve(),
  });

  // Add a dynamic wake-only seat via grant_reload: must NOT enter botToFlightAgent.
  const added = await svc.reloadSeats({
    fleet,
    hostAgentId: HOST_ID,
    add: [{ seat: "dyn-bot", delivery_kind: "bot", bot_id: BOT_DYNAMIC, mupot_agent_id: AGENT_DYNAMIC, enabled: true }],
  });
  assert.deepEqual(added.added, ["dyn-bot"]);
  await svc.tickFlights();
  assert.equal(mupot.calls.length, 0);
  assert.equal(mem.ctx_dyn.skipped, "unmanaged_bot");
  assert.deepEqual(mails, []);
  assert.deepEqual(alerts, []);

  // Revoke alpha via grant_reload: must drop from botToFlightAgent immediately.
  const removed = await svc.reloadSeats({ fleet, hostAgentId: HOST_ID, remove: [AGENT_ALPHA] });
  assert.deepEqual(removed.removed, ["alpha"]);
  activeWorkers.push({ dispatchId: "ctx_after_revoke", taskId: "t_r", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-revoked" });
  await svc.tickFlights();
  assert.equal(mupot.calls.length, 0);
  assert.deepEqual(mails, []);
  assert.deepEqual(alerts, []);
  await svc.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("service.mjs duplicate_bot_mapping: fails closed for duplicate bot_id with immediate operator ALERT", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-dup-"));
  try {
  const keyFile = path.join(dir, "host.jwk");
  fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
  const mupot = makeFakeMupot();
  let mem = {};
  const alerts = [];
  const alerter = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} };
  const orca = {
    async listWorkers() {
      return {
        workers: [
          { dispatchId: "ctx_dup", taskId: "t_1", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-dup" },
          { dispatchId: "ctx_ok", taskId: "t_2", state: "ready", outcome: "in_progress", host: "local" },
        ],
        complete: true,
      };
    },
    async listBotWork(botId) {
      assert.equal(botId, BOT_BETA, "duplicate BOT_ALPHA must have been dropped from targets");
      return { items: [{ dispatchId: "ctx_ok" }] };
    },
    async workerShow(dispatchId) {
      return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
    },
    async showWorktree(selector) {
      if (selector === "wt-dup") {
        return { botOwned: true, worktree: { botOwner: { botId: BOT_ALPHA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_dup" } } };
      }
      const e = new Error("not found");
      e.code = "not_found";
      throw e;
    },
    async listBotItems(botId) {
      if (botId === BOT_BETA) return { items: [{ number: 5, owner: { botId: BOT_BETA }, links: [{ kind: "dispatch", ref: "ctx_ok" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] }] };
      return { items: [] };
    },
    async sendBotMail() { return { accepted: true, messageId: "m1" }; },
  };
  const svc = createSeatlink({
    config: {
      mupot_api_url: API,
      mupot_tenant: TENANT,
      flight_source: "orca",
      stream_watch_ms: 0,
      fleets: [
        {
          name: "f1",
          host: "host-a",
          mode: "observe",
          flight_reporting: true,
          host_agent_id: HOST_ID,
          host_key_file: keyFile,
          seats: [
            { seat: "alpha-1", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
            { seat: "beta", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true },
          ],
        },
        {
          name: "f2",
          host: "host-a",
          mode: "observe",
          flight_reporting: true,
          host_agent_id: HOST_ID,
          host_key_file: keyFile,
          seats: [
            { seat: "alpha-2", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_OBSERVER, flight_reporting: true, enabled: true },
          ],
        },
      ],
    },
    orca,
    alerter,
    registry: { lookup: () => null },
    state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
    host: "host-a",
    log: () => {},
    herdrRunning: () => false,
    fetchImpl: mupot.fetchImpl,
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].k, `flights:dup-bot:${BOT_ALPHA}`);
  assert.match(alerts[0].t, /duplicate_bot_mapping/);

  await svc.tickFlights();
  await svc.stop();
  assert.equal(mupot.calls.length, 1);
  assert.equal(mupot.calls[0].p.agent_id, AGENT_BETA);
  assert.equal(mem.ctx_dup.skipped, "unmanaged_bot");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. Anti-impersonation & brief isolation ──────────────────────────────────────────────────────

test("anti-impersonation & brief isolation: default allowLegacyTaskMarkers=false ignores brief markers completely", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_brief", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_brief" }] },
    botItems: { [BOT_ALPHA]: [] },
    taskText: {
      ctx_brief: `Do work\nmupot-agent:${AGENT_BETA}\nmupot-task:${TASK_1}\n`,
    },
  });
  await h.tick();
  await h.tick(60_000);
  assert.equal(h.mupot.calls.length, 0, "brief mupot-task must NOT start a flight when allowLegacyTaskMarkers defaults false");
  assert.equal(h.workerTaskTextCalls(), 0, "workerTaskText must never even be read when allowLegacyTaskMarkers is false");
  assert.equal(h.mails.length, 1, "missing_item_link alert sent instead");
  assert.match(h.mails[0].subject, /missing_item_link/);
});

test("anti-impersonation with allowLegacyTaskMarkers=true: ignores spoofed mupot-agent, uses Orca owner, logs deprecation", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_leg", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_leg" }] },
    botItems: { [BOT_ALPHA]: [] },
    taskText: {
      ctx_leg: `Do work\nmupot-agent:${AGENT_BETA}\nmupot-task:${TASK_1}\n`,
    },
    reporterOpts: { allowLegacyTaskMarkers: true },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].p.agent_id, AGENT_ALPHA, "must fly as Orca owning bot's agent, never spoofed mupot-agent");
  assert.deepEqual(h.mupot.calls[0].p.task_ids, [TASK_1]);
  assert.ok(h.logs.some((l) => l.includes("ignoring mismatched mupot-agent marker")));
  assert.ok(h.logs.some((l) => l.includes("started using legacy mupot-task marker")));
});

// ── 5. Ownership fail-closed cases ───────────────────────────────────────────────────────────────

test("ownership: human/unowned and unmanaged bot workers produce zero flights and zero alerts", async () => {
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_human", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-human" },
      { dispatchId: "ctx_unman", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-unman" },
    ],
    botWork: { [BOT_ALPHA]: [] },
    worktrees: {
      "wt-human": { botOwned: false, worktree: { botOwner: null } },
      "wt-unman": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_UNMANAGED, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_unman" } },
      },
    },
  });
  await h.tick();
  await h.tick(600_000);
  assert.equal(h.mupot.calls.length, 0);
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
  assert.equal(h.mem().ctx_human.skipped, "unowned_by_bot");
  assert.equal(h.mem().ctx_unman.skipped, "unmanaged_bot");
});

test("ownership: borrowed --worktree current is rejected as secondary fallback; run-created worktree via workerShow(--full) succeeds", async () => {
  const h = makeTestHarness({
    workers: [
      // Concise worker-list omits runId!
      { dispatchId: "ctx_borrowed", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-borrowed" },
      { dispatchId: "ctx_fallback", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-fallback" },
    ],
    botWork: { [BOT_ALPHA]: [] }, // absent from bot work list
    workerDetails: {
      ctx_borrowed: { dispatchId: "ctx_borrowed", dispatch: { id: "ctx_borrowed", runId: "run_new", creatorDispatchId: null, depth: 1 }, worker: { worktreeId: "wt-borrowed" } },
      ctx_fallback: { dispatchId: "ctx_fallback", dispatch: { id: "ctx_fallback", runId: "run_match", creatorDispatchId: null, depth: 1 }, worker: { worktreeId: "wt-fallback" } },
    },
    worktrees: {
      "id:wt-borrowed": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_ALPHA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_older_different" } },
      },
      "id:wt-fallback": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_ALPHA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_match" } },
      },
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 77, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_fallback" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
  });
  await h.tick();
  assert.equal(h.mem().ctx_borrowed.skipped, "unowned_by_bot");
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_fallback");
  assert.equal(h.mupot.calls[0].p.agent_id, AGENT_ALPHA);
  assert.deepEqual(h.mupot.calls[0].p.task_ids, [TASK_1]);
});

test("ownership: bot work list vs run-created worktree mismatch fails closed (ownership_conflict) and alerts immediately", async () => {
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [{ dispatchId: "ctx_conf", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-conf" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_conf" }], [BOT_BETA]: [] },
    workerDetails: {
      ctx_conf: { dispatchId: "ctx_conf", dispatch: { id: "ctx_conf", runId: "run_conf", creatorDispatchId: null, depth: 1 }, worker: { worktreeId: "wt-conf" } },
    },
    worktrees: {
      "id:wt-conf": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_BETA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_conf" } },
      },
    },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 0);
  assert.equal(h.mem().ctx_conf.skipped, "ownership_conflict");
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:ownership_conflict:ctx_conf");
  assert.ok(h.mails.length >= 1);
  assert.match(h.mails[0].subject, /ownership_conflict/);
});

test("ownership: two managed bots listing same dispatch in bot work list fails closed (ownership_conflict)", async () => {
  const owner = await resolveDispatchOwner({
    dispatchId: "ctx_both",
    worker: { dispatchId: "ctx_both" },
    botWorkByBot: new Map([
      [BOT_ALPHA, { items: [{ dispatchId: "ctx_both" }] }],
      [BOT_BETA, { items: [{ dispatchId: "ctx_both" }] }],
    ]),
  });
  assert.equal(owner.status, "conflict");
  assert.equal(owner.reason, "multiple_bot_work_owners");
  assert.deepEqual(owner.botIds, [BOT_ALPHA, BOT_BETA]);
});

// ── 6. Task resolution & depth semantics ─────────────────────────────────────────────────────────

test("task resolution: cross-origin task URL and cross-bot item links are rejected; >50 task links fail closed", async () => {
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_xorigin", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_xbot", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_many", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_xorigin" }, { dispatchId: "ctx_xbot" }, { dispatchId: "ctx_many" }] },
    botItems: {
      [BOT_ALPHA]: [
        {
          number: 11,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_xorigin" },
            { kind: "url", ref: `https://other.example.com/tasks/${TASK_1}` },
          ],
        },
        {
          number: 12,
          owner: { botId: BOT_BETA }, // owned by ANOTHER bot -> must be ignored!
          links: [
            { kind: "dispatch", ref: "ctx_xbot" },
            { kind: "url", ref: `${API}/tasks/${TASK_2}` },
          ],
        },
        {
          number: 13,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_many" },
            ...Array.from({ length: 51 }, (_, i) => ({
              kind: "url",
              ref: `${API}/tasks/00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
            })),
          ],
        },
      ],
    },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 0);
  assert.equal(h.mem().ctx_many.skipped, "too_many_task_links");
  assert.equal(h.alerts.filter((a) => a.key === "flights:too_many_task_links:ctx_many").length, 1);

  await h.tick(60_000);
  assert.equal(h.mupot.calls.length, 0);
  const subjects = h.mails.map((m) => m.subject);
  assert.ok(subjects.some((s) => s.includes("ctx_xorigin") && s.includes("missing_mupot_task")));
  assert.ok(subjects.some((s) => s.includes("ctx_xbot") && s.includes("missing_item_link")));
});

test("depth semantics: top-level depth===1 bot worker IS tracked; nested sub-worker is skipped without alert", async () => {
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_top", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_sub1", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_sub2", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_top" }, { dispatchId: "ctx_sub1" }, { dispatchId: "ctx_sub2" }] },
    workerDetails: {
      ctx_top: { dispatchId: "ctx_top", dispatch: { id: "ctx_top", runId: "r1", creatorDispatchId: null, depth: 1 }, worker: {} },
      ctx_sub1: { dispatchId: "ctx_sub1", dispatch: { id: "ctx_sub1", runId: "r1", creatorDispatchId: "ctx_top", depth: 2 }, worker: {} },
      ctx_sub2: { dispatchId: "ctx_sub2", dispatch: { id: "ctx_sub2", runId: "r1", creatorDispatchId: null, depth: 2 }, worker: {} },
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 20, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_top" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_top");
  assert.equal(h.mem().ctx_sub1.skipped, "sub_worker");
  assert.equal(h.mem().ctx_sub2.skipped, "sub_worker");
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
});

// ── 7. Alert contract: grace, escalation, self-heal, settled, held, refused, restart dedupe ──────

test("alert contract: grace window prevents false alarm when item+task link arrives within 60s", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_grace", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_grace" }] },
    botItems: { [BOT_ALPHA]: [] },
  });
  await h.tick(); // t=0, tick 1
  await h.tick(30_000); // t=30s, tick 2 (< 60s grace)
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);

  // Bot links item + task at t=45s (before grace expires)
  h.state.botItems[BOT_ALPHA] = [
    { number: 31, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_grace" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
  ];
  await h.tick(15_000);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
});

test("alert contract: missing link past grace sends bot mail once, escalates after escalation window, self-heals & clears", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_miss", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_miss" }] },
    botItems: {
      [BOT_ALPHA]: [{ number: 44, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_miss" }] }],
    },
    taskText: { ctx_miss: "SECRET_PROMPT_TEXT_MUST_NEVER_LEAK" },
  });
  await h.tick(); // t=0 (tick 1)
  assert.equal(h.mails.length, 0);
  await h.tick(60_000); // t=60s (tick 2, grace elapsed) -> Layer 1 bot mail only
  assert.equal(h.mails.length, 1);
  assert.equal(h.mails[0].botId, BOT_ALPHA);
  assert.equal(h.mails[0].type, "handoff");
  assert.match(h.mails[0].body, /missing_mupot_task/);
  assert.match(h.mails[0].body, /#44/);
  assert.ok(h.mails[0].body.length <= 1500);
  assert.ok(!h.mails[0].body.includes("SECRET_PROMPT_TEXT_MUST_NEVER_LEAK"));
  assert.equal(h.alerts.length, 0, "Layer 2 must wait for escalation window");

  await h.tick(300_000); // t=360s -> still within 600s escalation window; bot mail NOT resent
  assert.equal(h.mails.length, 1);
  assert.equal(h.alerts.length, 0);

  await h.tick(300_000); // t=660s (600s after botSentAt) -> Layer 2 operator alert fires once
  assert.equal(h.mails.length, 1);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:missing_mupot_task:ctx_miss");
  assert.equal(h.alerter.isOpen("flights:missing_mupot_task:ctx_miss"), true);

  // Restart with fresh reporter + fresh alerter using persisted flights.json -> zero re-spam!
  const freshAlerter = makeAlerter({ log: () => {} });
  const freshMails = [];
  const restarted = makeFlightReporter({
    orca: { ...h.orca, sendBotMail: async (m) => { freshMails.push(m); return { accepted: true, messageId: "m_dup" }; } },
    api: API,
    tenant: TENANT,
    flightSource: "orca",
    targetsForBot: () => new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]),
    alerter: freshAlerter,
    store: h.store,
    fetchImpl: h.mupot.fetchImpl,
    minGapMs: 0,
    now: () => h.now() + 60_000,
  });
  await restarted.tick();
  assert.equal(freshMails.length, 0, "restart must not re-send bot mail");
  assert.equal(freshAlerter.isOpen("flights:missing_mupot_task:ctx_miss"), false, "restart must not re-fire operator alert");

  // Self-heal: bot links the mupot task URL on item #44 -> flight starts and clears alert!
  h.state.botItems[BOT_ALPHA] = [
    {
      number: 44,
      owner: { botId: BOT_ALPHA },
      links: [{ kind: "dispatch", ref: "ctx_miss" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }],
    },
  ];
  await h.tick(10_000);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mem().ctx_miss.flight_id, "flt-1");
  assert.equal(h.alerter.isOpen("flights:missing_mupot_task:ctx_miss"), false, "alert cleared on self-heal");
});

test("alert contract: flight_alert_escalate_ms=0 escalates immediately alongside bot mail", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_imm", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_imm" }] },
    botItems: { [BOT_ALPHA]: [] },
    reporterOpts: { alertEscalateMs: 0 },
  });
  await h.tick();
  await h.tick(60_000);
  assert.equal(h.mails.length, 1);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:missing_item_link:ctx_imm");
});

test("alert contract: fast worker settling without flight alerts immediately (settled_without_flight)", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_fast", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_fast" }] },
    botItems: { [BOT_ALPHA]: [] },
  });
  await h.tick(); // seen in_progress within grace
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);

  // Worker settles 10s later (inside 60s grace window) without ever getting a flight
  h.state.workers = [{ dispatchId: "ctx_fast", state: "succeeded", host: "local" }];
  await h.tick(10_000);
  assert.equal(h.mem().ctx_fast.skipped, "settled_without_flight");
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /settled_without_flight/);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:settled_without_flight:ctx_fast");
});

test("alert contract: held flight, start refusal, retry exhaustion, and land refusal alert immediately", async () => {
  // 1. Held flight (live: false)
  const hHeld = makeTestHarness({
    workers: [{ dispatchId: "ctx_held", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_held" }] },
    botItems: { [BOT_ALPHA]: [{ number: 1, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_held" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] },
    mupotOpts: { startReply: () => [201, { ok: true, flight: { id: "flt-held", status: "held", live: false } }] },
  });
  await hHeld.tick();
  assert.equal(hHeld.mem().ctx_held.skipped, "held");
  assert.equal(hHeld.mails.length, 1);
  assert.equal(hHeld.alerts.length, 1);
  assert.equal(hHeld.alerts[0].key, "flights:flight_held:ctx_held");

  // 2. Permanent start refusal
  const hRefused = makeTestHarness({
    workers: [{ dispatchId: "ctx_ref", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_ref" }] },
    botItems: { [BOT_ALPHA]: [{ number: 2, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_ref" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] },
    mupotOpts: { startReply: () => [403, { error: "not_granted" }] },
  });
  await hRefused.tick();
  assert.equal(hRefused.mem().ctx_ref.skipped, "refused:not_granted");
  assert.equal(hRefused.mails.length, 1);
  assert.equal(hRefused.alerts.length, 1);
  assert.equal(hRefused.alerts[0].key, "flights:flight_start_refused:ctx_ref");

  // 3. Transient start retry exhaustion + self-heal
  let failStart = true;
  const hRetry = makeTestHarness({
    workers: [{ dispatchId: "ctx_ret", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_ret" }] },
    botItems: { [BOT_ALPHA]: [{ number: 3, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_ret" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] },
    mupotOpts: { startReply: () => (failStart ? [503, { error: "grant_check_unavailable" }] : null) },
    reporterOpts: { retryAlertMs: 120_000 },
  });
  await hRetry.tick(); // t=0, first failure
  assert.equal(hRetry.alerts.length, 0);
  await hRetry.tick(60_000); // t=60s, still < 120s
  assert.equal(hRetry.alerts.length, 0);
  await hRetry.tick(70_000); // t=130s >= 120s -> retry exhausted alert!
  assert.equal(hRetry.alerts.length, 1);
  assert.equal(hRetry.alerts[0].key, "flights:flight_start_retry_exhausted:ctx_ret");
  assert.equal(hRetry.mails.length, 1);
  failStart = false;
  await hRetry.tick(600_000); // later retry succeeds -> self-heals & clears alert
  assert.equal(hRetry.mem().ctx_ret.flight_id, "flt-1");
  assert.equal(hRetry.alerter.isOpen("flights:flight_start_retry_exhausted:ctx_ret"), false);

  // 4. Permanent land refusal
  const hLandRef = makeTestHarness({
    workers: [{ dispatchId: "ctx_lref", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_lref" }] },
    botItems: { [BOT_ALPHA]: [{ number: 4, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_lref" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] },
    mupotOpts: { landReply: () => [403, { error: "not_granted" }] },
  });
  await hLandRef.tick();
  hLandRef.state.workers = [{ dispatchId: "ctx_lref", state: "succeeded", host: "local" }];
  await hLandRef.tick();
  assert.equal(hLandRef.mem().ctx_lref.landed, "refused");
  assert.equal(hLandRef.mails.length, 1);
  assert.equal(hLandRef.alerts.length, 1);
  assert.equal(hLandRef.alerts[0].key, "flights:flight_land_refused:ctx_lref");
});

test("alert contract: sendBotMail failure does NOT record botSentAt, escalates immediately, and retries on backoff", async () => {
  let mailOk = false;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_mailfail", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_mailfail" }] },
    botItems: { [BOT_ALPHA]: [] },
    sendBotMailImpl: async () => (mailOk ? { accepted: true, messageId: "msg_ok" } : { accepted: false }),
  });
  await h.tick(); // t=0
  await h.tick(60_000); // t=60s -> sendBotMail fails -> immediate Layer 2 escalation, botSentAt stays null
  assert.equal(h.mails.length, 1);
  assert.equal(h.mem().ctx_mailfail.alerts.missing_item_link.botSentAt, null);
  assert.equal(h.alerts.length, 1, "must escalate immediately when sendBotMail fails");

  await h.tick(10_000); // t=70s -> inside 30s backoff; no retry yet
  assert.equal(h.mails.length, 1);

  mailOk = true;
  await h.tick(25_000); // t=95s -> backoff elapsed -> sendBotMail retried and succeeds
  assert.equal(h.mails.length, 2);
  assert.equal(h.mem().ctx_mailfail.alerts.missing_item_link.botMessageId, "msg_ok");
  assert.ok(typeof h.mem().ctx_mailfail.alerts.missing_item_link.botSentAt === "number");
  assert.equal(h.alerts.length, 1, "Layer 2 not re-fired");
});

test("alert contract: consecutive orca read failures never treat dispatches as unowned, raise orca_records_unreadable, and clear on recovery", async () => {
  let failListWork = true;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_unr", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: (botId) => {
      if (failListWork) throw new Error("orca socket unavailable");
      return { items: [{ dispatchId: "ctx_unr" }] };
    },
    botItems: {
      [BOT_ALPHA]: [{ number: 55, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_unr" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
    },
    reporterOpts: { orcaReadAlertMs: 120_000 },
  });
  await h.tick(); // t=0, first read failure
  assert.equal(h.mem().ctx_unr, undefined, "failed bot work read must never mark dispatch unowned");
  assert.equal(h.alerts.length, 0);

  await h.tick(60_000); // t=60s < 120s
  assert.equal(h.alerts.length, 0);

  await h.tick(65_000); // t=125s >= 120s -> raises orca_records_unreadable
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:orca-unreadable");
  assert.equal(h.alerter.isOpen("flights:orca-unreadable"), true);

  // Recovery: clean tick clears alert and starts the flight
  failListWork = false;
  await h.tick(10_000);
  assert.equal(h.alerter.isOpen("flights:orca-unreadable"), false);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mem().ctx_unr.flight_id, "flt-1");
});

// ── 8. Serve-lock fence & preserved landing guarantees in orca mode ──────────────────────────────

test("fence: lost serve-lock blocks alert mail, operator alert, mupot call, and flights.json writes", async () => {
  let fencedOk = true;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_f", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_f" }] },
    botItems: { [BOT_ALPHA]: [] },
    reporterOpts: { fence: () => fencedOk, alertEscalateMs: 0 },
  });
  await h.tick(); // t=0, fencedOk=true
  fencedOk = false;
  const out = await h.tick(60_000); // t=60s -> would alert, but fenced!
  assert.equal(out.errors, 1);
  assert.equal(h.mails.length, 0, "fenced tick must not send bot mail");
  assert.equal(h.alerts.length, 0, "fenced tick must not raise operator alert");
  assert.equal(h.mem().ctx_f.alerts, undefined, "fenced tick must not persist alerts");
});

test("preserved landing guarantees in orca mode: FAILED_GRACE_MS + task-status + 409 flight_tasks_complete + runtime 400 retry", async () => {
  let rejectRuntimeOnce = true;
  let forceFailedComplete409 = true;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_land", state: "ready", outcome: "in_progress", host: "local", agent: "claude/claude-opus-5-5" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_land" }] },
    botItems: { [BOT_ALPHA]: [{ number: 90, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_land" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] },
    mupotOpts: {
      startReply: (p) => {
        if (rejectRuntimeOnce && p.harness) {
          rejectRuntimeOnce = false;
          return [400, { error: "bad_request", detail: "unknown payload field: harness" }];
        }
        return null;
      },
      taskStatusReply: () => [500, { error: "status_unavailable" }], // forces fail-closed failed land
      landReply: (p) => {
        if (forceFailedComplete409 && p.outcome === "failed") {
          forceFailedComplete409 = false;
          return [409, { error: "flight_tasks_complete", flight_id: p.flight_id }];
        }
        return null;
      },
    },
  });
  await h.tick(); // starts after 400 runtime retry
  assert.equal(h.mupot.calls.filter((c) => c.op === "start").length, 2);
  assert.equal(h.mem().ctx_land.flight_id, "flt-1");

  // Bare failed holds for FAILED_GRACE_MS before landing
  h.state.workers = [{ dispatchId: "ctx_land", state: "failed", host: "local" }];
  await h.tick();
  assert.equal(h.mupot.calls.filter((c) => c.op === "land").length, 0);
  await h.tick(FAILED_GRACE_MS - 1_000);
  assert.equal(h.mupot.calls.filter((c) => c.op === "land").length, 0);

  // Past grace -> task-status fails -> attempts failed land -> 409 flight_tasks_complete -> lands succeeded!
  await h.tick(1_000);
  const lands = h.mupot.calls.filter((c) => c.op === "land").map((c) => c.p.outcome);
  assert.deepEqual(lands, ["failed", "succeeded"]);
  assert.equal(h.mem().ctx_land.landed, true);
});

test("ownership: selector_not_found from showWorktree is treated as cleaned-up worktree, not an Orca read error", async () => {
  const errNotFound = () => {
    const e = new Error("worktree selector not found");
    e.code = "selector_not_found";
    return e;
  };
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_primary_gone", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-gone-1" },
      { dispatchId: "ctx_fallback_gone", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-gone-2" },
    ],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_primary_gone" }] },
    worktrees: () => { throw errNotFound(); },
    botItems: {
      [BOT_ALPHA]: [
        { number: 60, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_primary_gone" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
  });
  const out = await h.tick();
  assert.equal(out.errors, 0, "selector_not_found must not count as an Orca read error");
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_primary_gone");
  assert.equal(h.mem().ctx_fallback_gone.skipped, "unowned_by_bot");
});

test("alert contract: continuous listBotItems failures across backoff ticks still raise orca_records_unreadable and clear on recovery", async () => {
  let failItems = true;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_item_fail", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_item_fail" }] },
    botItems: () => {
      if (failItems) throw new Error("bot item store unavailable");
      return {
        items: [{ number: 61, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_item_fail" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
      };
    },
    reporterOpts: { orcaReadAlertMs: 120_000 },
  });
  await h.tick(); // t=0 -> listBotItems fails, backoff 30s
  await h.tick(15_000); // t=15s -> inside backoff! Must NOT reset orcaReadFailSince
  await h.tick(20_000); // t=35s -> listBotItems fails again, backoff 60s
  await h.tick(30_000); // t=65s -> inside backoff!
  await h.tick(60_000); // t=125s >= 120s -> must raise orca_records_unreadable
  assert.equal(h.alerts.filter((a) => a.key === "flights:orca-unreadable").length, 1);
  assert.equal(h.alerter.isOpen("flights:orca-unreadable"), true);

  // Recover and advance past backoff -> starts flight and clears alert
  failItems = false;
  await h.tick(120_000);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mem().ctx_item_fail.flight_id, "flt-1");
  assert.equal(h.alerter.isOpen("flights:orca-unreadable"), false);
});

test("alert contract: unresolved managed worker vanishing from complete worker-list alerts settled_without_flight", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_vanish", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_vanish" }] },
    botItems: { [BOT_ALPHA]: [] },
  });
  await h.tick(); // seen in_progress within grace
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);

  // Worker disappears from complete worker-list before getting a flight
  h.state.workers = [];
  await h.tick(10_000);
  assert.equal(h.mem().ctx_vanish.skipped, "settled_without_flight");
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /settled_without_flight/);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:settled_without_flight:ctx_vanish");
});

test("service.mjs duplicate_bot_mapping: detects duplicate bot_id case-insensitively", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-dupcase-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const alerts = [];
    const alerter = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} };
    const svc = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        flight_source: "orca",
        stream_watch_ms: 0,
        fleets: [{
          name: "f1",
          host: "host-a",
          mode: "observe",
          flight_reporting: true,
          host_agent_id: HOST_ID,
          host_key_file: keyFile,
          seats: [
            { seat: "a1", delivery_kind: "bot", bot_id: BOT_DYNAMIC.toLowerCase(), mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
            { seat: "a2", delivery_kind: "bot", bot_id: BOT_DYNAMIC.toUpperCase(), mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true },
          ],
        }],
      },
      orca: { async listWorkers() { return { workers: [], complete: true }; } },
      alerter,
      registry: { lookup: () => null },
      state: { flightStore: { load: () => ({}), save() {} }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
    });
    await svc.stop();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].k, `flights:dup-bot:${BOT_DYNAMIC.toLowerCase()}`);
    assert.match(alerts[0].t, /duplicate_bot_mapping/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 9. P1-1: Historical settled-worker guard & per-bot activation watermark ─────────────────────

test("P1-1(a): initial seed tick suppresses alerts and skips workerShow/showWorktree for historical settled rows", async () => {
  let workerShowCalls = 0;
  let showWorktreeCalls = 0;
  const botSettled = Array.from({ length: 20 }, (_, i) => ({
    dispatchId: `ctx_hist_bot_${i}`,
    state: "succeeded",
    host: "local",
    workspace: `wt_hist_bot_${i}`,
  }));
  const unownedSettled = Array.from({ length: 50 }, (_, i) => ({
    dispatchId: `ctx_hist_unowned_${i}`,
    state: i % 2 === 0 ? "succeeded" : "failed",
    host: "local",
    workspace: `wt_hist_unowned_${i}`,
  }));
  const h = makeTestHarness({
    workers: [...botSettled, ...unownedSettled],
    botWork: {
      [BOT_ALPHA]: botSettled.map((w, i) => ({ dispatchId: w.dispatchId, startedAt: 500_000 + i * 1000 })),
    },
    workerDetails: () => {
      workerShowCalls++;
      return { dispatch: { runId: "r", creatorDispatchId: null, depth: 1 }, worker: {} };
    },
    worktrees: () => {
      showWorktreeCalls++;
      return { botOwned: false };
    },
  });

  await h.tick();
  assert.equal(workerShowCalls, 0, "must not call workerShow for historical settled rows on seed tick");
  assert.equal(showWorktreeCalls, 0, "must not call showWorktree for historical settled rows on seed tick");
  assert.equal(h.mails.length, 0, "must not send bot alert mail for historical settled rows");
  assert.equal(h.alerts.length, 0, "must not send operator alerts for historical settled rows");
  assert.equal(h.mem().__meta.botEnabledAt[BOT_ALPHA], 1_000_000);
  for (const w of botSettled) {
    assert.equal(h.mem()[w.dispatchId].skipped, "preexisting_settled");
    assert.equal(h.mem()[w.dispatchId].bot_id, BOT_ALPHA);
  }
  assert.equal(h.mem().ctx_hist_unowned_0, undefined, "absent historical settled rows are skipped without bloating flights.json");

  // Second tick remains quiet with zero CLI probes for the same historical rows
  await h.tick(20_000);
  assert.equal(workerShowCalls, 0);
  assert.equal(showWorktreeCalls, 0);
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
});

test("P1-1(b): newly-enabled second bot and late-appearing pre-watermark rows skip silently without alerting", async () => {
  let workerShowCalls = 0;
  let showWorktreeCalls = 0;
  const targets = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const h = makeTestHarness({
    targets: () => targets,
    workers: [{ dispatchId: "ctx_a_old", state: "succeeded", host: "local" }],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_a_old", startedAt: 900_000 }],
      [BOT_BETA]: Array.from({ length: 10 }, (_, i) => ({ dispatchId: `ctx_b_old_${i}`, startedAt: 950_000 + i })),
    },
    workerDetails: (id) => {
      workerShowCalls++;
      if (id === "ctx_a_late_nostart") {
        return { dispatchId: id, dispatch: { id, runId: "r_late", creatorDispatchId: null, depth: 1, dispatchedAt: 999_000 }, worker: {} };
      }
      return { dispatchId: id, dispatch: { id, runId: `r_${id}`, creatorDispatchId: null, depth: 1 }, worker: {} };
    },
    worktrees: () => {
      showWorktreeCalls++;
      const e = new Error("not found");
      e.code = "selector_not_found";
      throw e;
    },
  });

  await h.tick(); // t=1_000_000: seeds BOT_ALPHA
  assert.equal(h.mem().__meta.botEnabledAt[BOT_ALPHA], 1_000_000);
  assert.equal(h.mem().__meta.botEnabledAt[BOT_BETA], undefined);
  assert.equal(workerShowCalls, 0);

  // Add BOT_BETA later at t=1_060_000, plus a late-appearing historical row for BOT_ALPHA (predating 1_000_000)
  targets.set(BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA));
  const betaOldWorkers = Array.from({ length: 10 }, (_, i) => ({ dispatchId: `ctx_b_old_${i}`, state: "succeeded", host: "local" }));
  h.state.workers = [
    ...betaOldWorkers,
    { dispatchId: "ctx_a_late_with_ts", state: "failed", host: "local" },
    { dispatchId: "ctx_a_late_nostart", state: "succeeded", host: "local" },
  ];
  h.state.botWork[BOT_ALPHA] = [
    { dispatchId: "ctx_a_old", startedAt: 900_000 },
    { dispatchId: "ctx_a_late_with_ts", startedAt: 999_500 },
    { dispatchId: "ctx_a_late_nostart" }, // no workItem.startedAt; dispatchedAt < botEnabledAt via workerShow
  ];

  await h.tick(60_000);
  assert.equal(h.mem().__meta.botEnabledAt[BOT_BETA], 1_060_000);
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
  assert.equal(h.mem().ctx_b_old_0.skipped, "preexisting_settled");
  assert.equal(h.mem().ctx_b_old_9.skipped, "preexisting_settled");
  assert.equal(h.mem().ctx_a_late_with_ts.skipped, "preexisting_settled");
  assert.equal(h.mem().ctx_a_late_nostart.skipped, "preexisting_settled");
  assert.equal(workerShowCalls, 1, "only ctx_a_late_nostart (missing workItem.startedAt on post-seed tick) needed workerShow");
  assert.equal(showWorktreeCalls, 0);
});

test("P1-1(c): post-watermark settled worker still fires settled_without_flight; post-watermark settled sub-worker stays skipped", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_seed_old", state: "succeeded", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_seed_old", startedAt: 900_000 }] },
    workerDetails: {
      ctx_fast_post: { dispatchId: "ctx_fast_post", dispatch: { id: "ctx_fast_post", runId: "r_fp", creatorDispatchId: null, depth: 1, dispatchedAt: 1_005_000 }, worker: {} },
      ctx_sub_post: { dispatchId: "ctx_sub_post", dispatch: { id: "ctx_sub_post", runId: "r_sp", creatorDispatchId: "ctx_parent", depth: 2, dispatchedAt: 1_006_000 }, worker: {} },
    },
  });

  await h.tick(); // t=1_000_000: seed tick
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);

  // Between ticks, a new top-level worker and a new sub-worker both start after botEnabledAt and settle without a flight
  h.state.workers = [
    { dispatchId: "ctx_seed_old", state: "succeeded", host: "local" },
    { dispatchId: "ctx_fast_post", state: "succeeded", host: "local" },
    { dispatchId: "ctx_sub_post", state: "succeeded", host: "local" },
  ];
  h.state.botWork[BOT_ALPHA] = [
    { dispatchId: "ctx_seed_old", startedAt: 900_000 },
    { dispatchId: "ctx_fast_post", startedAt: 1_005_000 },
    { dispatchId: "ctx_sub_post", startedAt: 1_006_000 },
  ];

  await h.tick(20_000);
  assert.equal(h.mem().ctx_fast_post.skipped, "settled_without_flight");
  assert.equal(h.mem().ctx_sub_post.skipped, "sub_worker");
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /ctx_fast_post.*settled_without_flight/);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "flights:settled_without_flight:ctx_fast_post");
});

// ── 10. P1-2: Legacy flights settling / pending across legacy_markers -> orca cutover ───────────

test("P1-2(a)&(b): legacy flights without bot_id/host_agent_id land and retry pending cleanly after cutover to orca mode (single host)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-cutover-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot({
      landReply: (p) => [200, { ok: true, flight_id: p.flight_id, outcome: p.outcome, status: "landed" }],
    });
    // Pre-cutover flights.json from legacy_markers: NO bot_id, NO host_agent_id
    let mem = {
      ctx_legacy_live: { flight_id: "flt-legacy-1", landed: false, task_ids: [TASK_1] },
      ctx_legacy_pending: { flight_id: "flt-legacy-2", landed: "pending", outcome: "succeeded", task_ids: [TASK_2], nextAt: 0 },
    };
    const orca = {
      async listWorkers() {
        return {
          workers: [{ dispatchId: "ctx_legacy_live", state: "succeeded", host: "local" }],
          complete: true,
        };
      },
      async listBotWork() { return { items: [] }; },
      async listBotItems() { return { items: [] }; },
      async sendBotMail() { return { accepted: true, messageId: "m1" }; },
    };
    const svc = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        flight_source: "orca",
        stream_watch_ms: 0,
        fleets: [{
          name: "main-fleet",
          host: "host-a",
          mode: "observe",
          flight_reporting: true,
          host_agent_id: HOST_ID,
          host_key_file: keyFile,
          seats: [
            { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
          ],
        }],
      },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
    });

    await svc.tickFlights();
    await svc.stop();

    const landedIds = mupot.calls.filter((c) => c.op === "land").map((c) => c.p.flight_id).sort();
    assert.deepEqual(landedIds, ["flt-legacy-1", "flt-legacy-2"]);
    assert.equal(mem.ctx_legacy_live.landed, true);
    assert.equal(mem.ctx_legacy_pending.landed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-2(c): multi-host ambiguity refuses legacy entry lacking host_agent_id cleanly while landing legacy entry with host_agent_id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-multihost-"));
  try {
    const HOST_ID_2 = "00000000-0000-4000-8000-000000000011";
    const keyFile1 = path.join(dir, "host1.jwk");
    const keyFile2 = path.join(dir, "host2.jwk");
    const kp2 = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(keyFile1, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    fs.writeFileSync(keyFile2, JSON.stringify(kp2.privateKey.export({ format: "jwk" })), { mode: 0o600 });

    const landedByHost = [];
    const fetchImpl = async (url, init) => {
      const req = JSON.parse(init.body);
      const p = JSON.parse(req.payload);
      const pub = req.host_agent_id === HOST_ID_2 ? kp2.publicKey : publicKey;
      const msg = canonicalFlightMessage({
        tenant: TENANT,
        host_agent_id: req.host_agent_id,
        op: url.split("/").pop(),
        client_request_id: req.client_request_id,
        ts: req.ts,
        nonce: req.nonce,
        payload: req.payload,
      });
      assert.ok(crypto.verify(null, msg, pub, Buffer.from(req.sig, "base64url")));
      landedByHost.push({ hostAgentId: req.host_agent_id, flightId: p.flight_id });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, flight_id: p.flight_id, status: "landed" }) };
    };

    let mem = {
      ctx_ambig: { flight_id: "flt-no-hid", landed: false, task_ids: [TASK_1] },
      ctx_with_hid: { flight_id: "flt-has-hid", host_agent_id: HOST_ID_2, landed: false, task_ids: [TASK_2] },
    };
    const logs = [];
    const orca = {
      async listWorkers() {
        return {
          workers: [
            { dispatchId: "ctx_ambig", state: "succeeded", host: "local" },
            { dispatchId: "ctx_with_hid", state: "succeeded", host: "local" },
          ],
          complete: true,
        };
      },
      async listBotWork() { return { items: [] }; },
      async listBotItems() { return { items: [] }; },
      async sendBotMail() { return { accepted: true, messageId: "m1" }; },
    };
    const svc = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        flight_source: "orca",
        stream_watch_ms: 0,
        fleets: [
          {
            name: "fleet-1",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            host_agent_id: HOST_ID,
            host_key_file: keyFile1,
            seats: [{ seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true }],
          },
          {
            name: "fleet-2",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            host_agent_id: HOST_ID_2,
            host_key_file: keyFile2,
            seats: [{ seat: "beta", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true }],
          },
        ],
      },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: (m) => logs.push(m),
      herdrRunning: () => false,
      fetchImpl,
    });

    await svc.tickFlights();
    await svc.stop();

    assert.deepEqual(landedByHost, [{ hostAgentId: HOST_ID_2, flightId: "flt-has-hid" }]);
    assert.equal(mem.ctx_with_hid.landed, true);
    assert.equal(mem.ctx_ambig.landed, false, "must refuse cleanly rather than guessing host credentials");
    assert.ok(logs.some((l) => l.includes("flt-no-hid") && l.includes("no host credentials available")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 11. Slice 1b: Carried P2 fixes & polish ──────────────────────────────────────────────────────

test("Slice 1b #1: enrollment watermark resets when a bot leaves targets and re-enters against same flights.json", async () => {
  const targets = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const h = makeTestHarness({
    targets: () => targets,
    workers: [],
    botWork: { [BOT_ALPHA]: [] },
    workerDetails: {
      ctx_disabled_nostart: {
        dispatchId: "ctx_disabled_nostart",
        dispatch: { id: "ctx_disabled_nostart", runId: "r_dn", creatorDispatchId: null, depth: 1, dispatchedAt: 1_055_000 },
        worker: {},
      },
      ctx_post_reenable: {
        dispatchId: "ctx_post_reenable",
        dispatch: { id: "ctx_post_reenable", runId: "r_pr", creatorDispatchId: null, depth: 1, dispatchedAt: 1_120_000 },
        worker: {},
      },
    },
  });

  // t=1_000_000: initial seed for BOT_ALPHA
  await h.tick();
  assert.equal(h.mem().__meta.botEnabledAt[BOT_ALPHA], 1_000_000);

  // t=1_020_000: BOT_ALPHA is removed from targets (targets becomes empty!) -> watermark cleared
  targets.delete(BOT_ALPHA);
  await h.tick(20_000);
  assert.equal(h.mem().__meta.botEnabledAt[BOT_ALPHA], undefined, "watermark must clear even when targets becomes empty");

  // During disabled interval (t=1_050_000), two workers run and settle without flights.
  // At t=1_100_000, BOT_ALPHA re-enters targets against the SAME persisted flights.json.
  targets.set(BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA));
  h.state.workers = [
    { dispatchId: "ctx_disabled_ts", state: "succeeded", host: "local" },
  ];
  h.state.botWork[BOT_ALPHA] = [
    { dispatchId: "ctx_disabled_ts", startedAt: 1_050_000 },
  ];
  await h.tick(80_000); // t=1_100_000
  assert.equal(h.mem().__meta.botEnabledAt[BOT_ALPHA], 1_100_000, "re-enabled bot gets fresh watermark epoch");
  assert.equal(h.mem().ctx_disabled_ts.skipped, "preexisting_settled");
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);

  // Late-appearing disabled-interval work (dispatchedAt=1_055_000 < 1_100_000) still skips silently,
  // while genuinely new post-re-enable work (startedAt=1_120_000 >= 1_100_000) still alerts.
  h.state.workers.push(
    { dispatchId: "ctx_disabled_nostart", state: "succeeded", host: "local" },
    { dispatchId: "ctx_post_reenable", state: "succeeded", host: "local" },
  );
  h.state.botWork[BOT_ALPHA].push(
    { dispatchId: "ctx_disabled_nostart" },
    { dispatchId: "ctx_post_reenable", startedAt: 1_120_000 },
  );
  await h.tick(30_000); // t=1_130_000
  assert.equal(h.mem().ctx_disabled_nostart.skipped, "preexisting_settled");
  assert.equal(h.mem().ctx_post_reenable.skipped, "settled_without_flight");
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /ctx_post_reenable.*settled_without_flight/);
  assert.equal(h.alerts.length, 1);
});

test("Slice 1b #2: grant_reload remove+add resubscription restores configured flight_reporting:true target without enrolling dynamic seats", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-resub-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot();
    let mem = {};
    let failOpen = false;
    const activeWorkers = [];
    const orca = {
      async listWorkers() { return { workers: activeWorkers, complete: true }; },
      async listBotWork(botId) {
        if (botId === BOT_ALPHA) return { items: activeWorkers.filter((w) => w.dispatchId === "ctx_resub").map((w) => ({ dispatchId: w.dispatchId })) };
        throw new Error(`unexpected listBotWork for non-configured bot ${botId}`);
      },
      async workerShow(dispatchId, opts) {
        assert.equal(opts?.full, true);
        return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree() {
        const err = new Error("not found");
        err.code = "not_found";
        throw err;
      },
      async listBotItems(botId, { link }) {
        if (botId === BOT_ALPHA && link === "dispatch:ctx_resub") {
          return { items: [{ number: 12, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_resub" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] };
        }
        return { items: [] };
      },
      async sendBotMail() { return { accepted: true, messageId: "m1" }; },
    };
    const alphaSpec = { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true };
    const fleet = {
      name: "init-fleet",
      host: "host-a",
      mode: "observe",
      transport: "channel",
      auth_mode: "oauth-harness",
      flight_reporting: true,
      host_agent_id: HOST_ID,
      host_key_file: keyFile,
      seats: [alphaSpec],
    };
    const svc = createSeatlink({
      config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, fleets: [fleet] },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
      openChannel: () => {
        if (failOpen) throw new Error("channel_open_failed");
        return Promise.resolve();
      },
    });

    // Simulate planReload remove+add resubscription (e.g. refused:paused recovery)
    // alongside a dynamic wake-only seat (even if flight_reporting:true were passed on it).
    const res = await svc.reloadSeats({
      fleet,
      hostAgentId: HOST_ID,
      remove: [AGENT_ALPHA],
      add: [
        alphaSpec,
        { seat: "dyn-bot", delivery_kind: "bot", bot_id: BOT_DYNAMIC, mupot_agent_id: AGENT_DYNAMIC, flight_reporting: true, enabled: true },
      ],
    });
    assert.deepEqual(res.removed, ["alpha"]);
    assert.deepEqual(res.added, ["alpha", "dyn-bot"]);

    // Alpha's flight target must be restored; dynamic seat must NOT be queried or enrolled.
    activeWorkers.push({ dispatchId: "ctx_resub", taskId: "t1", state: "ready", outcome: "in_progress", host: "local" });
    await svc.tickFlights();
    assert.equal(mupot.calls.length, 1);
    assert.equal(mupot.calls[0].p.agent_id, AGENT_ALPHA);
    assert.deepEqual(mupot.calls[0].p.task_ids, [TASK_1]);

    // Rollback check: if openChannel throws on re-addition, target must NOT be restored.
    failOpen = true;
    await assert.rejects(
      () => svc.reloadSeats({ fleet, hostAgentId: HOST_ID, remove: [AGENT_ALPHA], add: [alphaSpec] }),
      /channel_open_failed/,
    );
    activeWorkers.push({ dispatchId: "ctx_after_fail", taskId: "t2", state: "ready", outcome: "in_progress", host: "local" });
    await svc.tickFlights();
    assert.equal(mupot.calls.length, 1, "rolled-back seat must stay removed from flight targets");

    await svc.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1b #3(a): mixed-mode host keeps legacy_markers fleet active even when an orca fleet has invalid credentials", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-mixed-bad-orca-"));
  try {
    const keyFile = path.join(dir, "legacy-host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot();
    let mem = {};
    const workers = [{ dispatchId: "ctx_leg_only", taskId: "t_leg", state: "ready", outcome: "in_progress", host: "local" }];
    const orca = {
      async listWorkers() { return { workers, complete: true }; },
      async workerTaskText(id) {
        assert.equal(id, "ctx_leg_only");
        return `mupot-agent:${AGENT_BETA}\nmupot-task:${TASK_2}\n`;
      },
    };
    const makeSvc = () => createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        stream_watch_ms: 0,
        fleets: [
          {
            name: "broken-orca-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "orca",
            host_agent_id: HOST_ID,
            host_key_file: path.join(dir, "missing.jwk"), // invalid/missing key
            seats: [{ seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true }],
          },
          {
            name: "legacy-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "legacy_markers",
            flight_agent_id: AGENT_BETA,
            host_agent_id: HOST_ID,
            host_key_file: keyFile,
            seats: [],
          },
        ],
      },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
    });

    const svc = makeSvc();
    assert.equal(svc.flightsEnabled, true);
    await svc.tickFlights();
    await svc.stop();
    assert.equal(mupot.calls.length, 1);
    assert.equal(mupot.calls[0].op, "start");
    assert.equal(mupot.calls[0].p.agent_id, AGENT_BETA);
    assert.deepEqual(mupot.calls[0].p.task_ids, [TASK_2]);

    workers[0] = { dispatchId: "ctx_leg_only", taskId: "t_leg", state: "succeeded", host: "local" };
    const svc2 = makeSvc();
    await svc2.tickFlights();
    await svc2.stop();
    assert.equal(mupot.calls.filter((c) => c.op === "land").length, 1);
    assert.equal(mem.ctx_leg_only.landed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1b #3(b): mixed-mode host reports flights for both an orca fleet and a legacy_markers fleet without colliding", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-mixed-both-"));
  try {
    const HOST_LEGACY = "00000000-0000-4000-8000-000000000012";
    const kpLegacy = crypto.generateKeyPairSync("ed25519");
    const keyOrca = path.join(dir, "orca-host.jwk");
    const keyLegacy = path.join(dir, "legacy-host.jwk");
    fs.writeFileSync(keyOrca, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    fs.writeFileSync(keyLegacy, JSON.stringify(kpLegacy.privateKey.export({ format: "jwk" })), { mode: 0o600 });

    const calls = [];
    let seq = 0;
    const fetchImpl = async (url, init) => {
      const op = url.split("/").pop();
      const req = JSON.parse(init.body);
      const pub = req.host_agent_id === HOST_LEGACY ? kpLegacy.publicKey : publicKey;
      const msg = canonicalFlightMessage({
        tenant: TENANT,
        host_agent_id: req.host_agent_id,
        op,
        client_request_id: req.client_request_id,
        ts: req.ts,
        nonce: req.nonce,
        payload: req.payload,
      });
      assert.ok(crypto.verify(null, msg, pub, Buffer.from(req.sig, "base64url")), `bad sig for ${op}`);
      const p = JSON.parse(req.payload);
      calls.push({ op, hostAgentId: req.host_agent_id, crid: req.client_request_id, p });
      if (op === "start") {
        return { ok: true, status: 201, text: async () => JSON.stringify({ ok: true, flight: { id: `flt-${++seq}`, live: true, status: "running" } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, flight_id: p.flight_id, status: "landed" }) };
    };

    let mem = {};
    let taskTextReads = 0;
    const workers = [
      { dispatchId: "ctx_orca_w", taskId: "t_o", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_legacy_w", taskId: "t_l", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_plain_human", taskId: "t_h", state: "ready", outcome: "in_progress", host: "local" },
    ];
    const orca = {
      async listWorkers() { return { workers, complete: true }; },
      async listBotWork(botId) {
        if (botId === BOT_ALPHA) return { items: [{ dispatchId: "ctx_orca_w" }] };
        return { items: [] };
      },
      async workerShow(dispatchId) {
        return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree() {
        const e = new Error("not found");
        e.code = "not_found";
        throw e;
      },
      async listBotItems(botId, { link }) {
        if (botId === BOT_ALPHA && link === "dispatch:ctx_orca_w") {
          return { items: [{ number: 1, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_orca_w" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }] };
        }
        return { items: [] };
      },
      async workerTaskText(id) {
        taskTextReads++;
        if (id === "ctx_legacy_w") return `mupot-agent:${AGENT_BETA}\nmupot-task:${TASK_2}\n`;
        return "human task without markers";
      },
      async sendBotMail() { return { accepted: true, messageId: "m1" }; },
    };

    const svc = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        stream_watch_ms: 0,
        fleets: [
          {
            name: "orca-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "orca",
            host_agent_id: HOST_ID,
            host_key_file: keyOrca,
            seats: [{ seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true }],
          },
          {
            name: "legacy-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "legacy_markers",
            flight_agent_id: AGENT_BETA,
            host_agent_id: HOST_LEGACY,
            host_key_file: keyLegacy,
            seats: [],
          },
        ],
      },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl,
    });

    await svc.tickFlights();
    const starts = calls.filter((c) => c.op === "start");
    assert.equal(starts.length, 2);
    const byCrid = new Map(starts.map((c) => [c.crid, c]));
    assert.equal(byCrid.get("ctx_orca_w").hostAgentId, HOST_ID);
    assert.equal(byCrid.get("ctx_orca_w").p.agent_id, AGENT_ALPHA);
    assert.deepEqual(byCrid.get("ctx_orca_w").p.task_ids, [TASK_1]);
    assert.equal(byCrid.get("ctx_legacy_w").hostAgentId, HOST_LEGACY);
    assert.equal(byCrid.get("ctx_legacy_w").p.agent_id, AGENT_BETA);
    assert.deepEqual(byCrid.get("ctx_legacy_w").p.task_ids, [TASK_2]);
    assert.equal(mem.ctx_plain_human.orca_checked, true);

    // Second tick must NOT re-scan ctx_plain_human even with Finding 7 active
    const readsAfterTick1 = taskTextReads;
    workers[0] = { dispatchId: "ctx_orca_w", taskId: "t_o", state: "succeeded", host: "local" };
    workers[1] = { dispatchId: "ctx_legacy_w", taskId: "t_l", state: "succeeded", host: "local" };
    // Force tick by bypassing minGapMs isn't needed on svc.tickFlights() if we wait? Wait: svc uses default minGapMs=5000!
    // Use start() or test landing via fresh reporter with same store, or verify tickFlights after settling.
    await svc.stop();

    // Verify landing on a fresh service instance with the persisted mixed-mode flights.json
    const svc2 = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        stream_watch_ms: 0,
        fleets: [
          {
            name: "orca-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "orca",
            host_agent_id: HOST_ID,
            host_key_file: keyOrca,
            seats: [{ seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true }],
          },
          {
            name: "legacy-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            flight_source: "legacy_markers",
            flight_agent_id: AGENT_BETA,
            host_agent_id: HOST_LEGACY,
            host_key_file: keyLegacy,
            seats: [],
          },
        ],
      },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl,
    });
    await svc2.tickFlights();
    await svc2.stop();

    assert.equal(taskTextReads, readsAfterTick1, "orca_checked legacy skip must not loop on later ticks");
    const lands = calls.filter((c) => c.op === "land");
    assert.equal(lands.length, 2);
    const landByCrid = new Map(lands.map((c) => [c.crid, c]));
    assert.equal(landByCrid.get("ctx_orca_w:land").hostAgentId, HOST_ID);
    assert.equal(landByCrid.get("ctx_legacy_w:land").hostAgentId, HOST_LEGACY);
    assert.equal(mem.ctx_orca_w.landed, true);
    assert.equal(mem.ctx_legacy_w.landed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1b #4: incomplete managed-bot work reads defer new dispatch ownership so ownership_conflict is not missed", async () => {
  let failBeta = true;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_conf_defer", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_term_defer", state: "succeeded", host: "local" },
    ],
    botWork: (botId) => {
      if (botId === BOT_ALPHA) return { items: [{ dispatchId: "ctx_conf_defer" }, { dispatchId: "ctx_term_defer", startedAt: 1_000_500 }] };
      if (botId === BOT_BETA) {
        if (failBeta) throw new Error("beta bot work read failed");
        return { items: [{ dispatchId: "ctx_conf_defer" }] };
      }
      return { items: [] };
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 50, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_conf_defer" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
  });

  // Tick 1: BOT_ALPHA succeeds, BOT_BETA fails -> botWorkComplete is false -> must defer ownership!
  const out1 = await h.tick();
  assert.ok(out1.errors >= 1);
  assert.equal(h.mupot.calls.length, 0, "must NOT accept BOT_ALPHA while BOT_BETA read failed");
  assert.equal(h.mem().ctx_conf_defer, undefined);
  assert.equal(h.mem().ctx_term_defer, undefined);
  assert.equal(h.alerts.length, 0);

  // Tick 2: BOT_BETA recovers and ALSO lists ctx_conf_defer -> ownership_conflict is caught!
  failBeta = false;
  await h.tick(10_000);
  assert.equal(h.mupot.calls.length, 0, "conflicting dispatch must not start a flight");
  assert.equal(h.mem().ctx_conf_defer.skipped, "ownership_conflict");
  assert.equal(h.mem().ctx_term_defer.skipped, "preexisting_settled", "initial seed tick runs cleanly once all bots are readable");
  assert.equal(h.alerts.filter((a) => a.key === "flights:ownership_conflict:ctx_conf_defer").length, 1);
});

test("Slice 1b #5(a): revoking a seat stops queued single-bot alert mail retries", async () => {
  const targets = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  let mailOk = false;
  const h = makeTestHarness({
    targets: () => targets,
    workers: [{ dispatchId: "ctx_rev_retry", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_rev_retry" }] },
    botItems: { [BOT_ALPHA]: [] },
    sendBotMailImpl: async () => (mailOk ? { accepted: true, messageId: "msg_late" } : { accepted: false }),
  });

  await h.tick(); // t=0
  h.state.workers = [{ dispatchId: "ctx_rev_retry", state: "succeeded", host: "local" }];
  await h.tick(5_000); // settles without flight -> mail fails, schedules botNextAt (+30s)
  assert.equal(h.mails.length, 1);
  assert.equal(h.mem().ctx_rev_retry.alerts.settled_without_flight.botSentAt, null);
  assert.ok(h.mem().ctx_rev_retry.alerts.settled_without_flight.botNextAt != null);

  // Revoke BOT_ALPHA before retry backoff elapses
  targets.delete(BOT_ALPHA);
  mailOk = true;
  await h.tick(35_000);
  assert.equal(h.mails.length, 1, "revoked bot must NOT receive queued retry handoff mail");
  assert.equal(h.mem().ctx_rev_retry.alerts.settled_without_flight.botNextAt, undefined);
});

test("Slice 1b #5(b): revalidates live enrollment right before Mupot start and missing-link alert effects", async () => {
  // Case (i): seat revoked mid-tick during listBotItems before Mupot start
  const targets1 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const h1 = makeTestHarness({
    targets: () => targets1,
    workers: [{ dispatchId: "ctx_mid_start", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_mid_start" }] },
    botItems: async (botId) => {
      // Simulate grant_reload revoking BOT_ALPHA while listBotItems is in flight
      targets1.delete(botId);
      return {
        items: [{ number: 7, owner: { botId }, links: [{ kind: "dispatch", ref: "ctx_mid_start" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
      };
    },
  });
  await h1.tick();
  assert.equal(h1.mupot.calls.length, 0, "must NOT start flight after mid-tick revocation");
  assert.equal(h1.mem().ctx_mid_start.skipped, "unmanaged_bot");
  assert.equal(h1.mails.length, 0);
  assert.equal(h1.alerts.length, 0);

  // Case (ii): seat revoked mid-tick during listBotItems right before missing_item_link alert would fire
  const targets2 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  let revokeOnItems = false;
  const h2 = makeTestHarness({
    targets: () => targets2,
    workers: [{ dispatchId: "ctx_mid_alert", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_mid_alert" }] },
    botItems: async (botId) => {
      if (revokeOnItems) targets2.delete(botId);
      return { items: [] };
    },
    reporterOpts: { alertEscalateMs: 0 },
  });
  await h2.tick(); // tick 1 inside grace
  revokeOnItems = true;
  await h2.tick(65_000); // tick 2 past grace, revoked during listBotItems
  assert.equal(h2.mails.length, 0, "must NOT send handoff mail after mid-tick revocation");
  assert.equal(h2.alerts.length, 0, "must NOT raise operator alert after mid-tick revocation");
  assert.equal(h2.mem().ctx_mid_alert.skipped, "unmanaged_bot");
});

test("Slice 1b #6: multi-bot ownership_conflict tracks per-recipient delivery and retries only failed recipients", async () => {
  let betaOk = false;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [{ dispatchId: "ctx_part_conf", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_part_conf" }],
      [BOT_BETA]: [{ dispatchId: "ctx_part_conf" }],
    },
    sendBotMailImpl: async ({ botId }) => {
      if (botId === BOT_ALPHA) return { accepted: true, messageId: "msg_alpha" };
      if (botId === BOT_BETA) return betaOk ? { accepted: true, messageId: "msg_beta" } : { accepted: false };
      return { accepted: false };
    },
  });

  await h.tick(); // t=0: BOT_ALPHA accepts, BOT_BETA fails -> escalate immediately, keep botSentAt null
  assert.equal(h.mails.length, 2);
  const rec1 = h.mem().ctx_part_conf.alerts.ownership_conflict;
  assert.equal(rec1.botSentAt, null, "botSentAt must remain null while BOT_BETA failed");
  assert.equal(rec1.botSentByBot[BOT_ALPHA].messageId, "msg_alpha");
  assert.equal(rec1.botSentByBot[BOT_BETA], undefined);
  assert.ok(rec1.botNextAt != null);
  assert.equal(h.alerts.length, 1);

  // Within backoff: no retry
  await h.tick(10_000);
  assert.equal(h.mails.length, 2);

  // Past backoff with BOT_BETA healthy: ONLY BOT_BETA is retried (BOT_ALPHA NOT re-mailed)
  betaOk = true;
  await h.tick(25_000);
  assert.equal(h.mails.length, 3);
  assert.equal(h.mails[2].botId, BOT_BETA);
  const rec2 = h.mem().ctx_part_conf.alerts.ownership_conflict;
  assert.ok(typeof rec2.botSentAt === "number");
  assert.equal(rec2.botSentByBot[BOT_BETA].messageId, "msg_beta");
  assert.equal(rec2.botNextAt, undefined);
  assert.equal(h.alerts.length, 1, "operator alert must not re-fire");

  // Subsequent ticks send zero further mails
  await h.tick(60_000);
  assert.equal(h.mails.length, 3);
});

test("Slice 1b #7: orca mode reconsiders prior legacy marker skips on cutover while keeping genuinely final records final", async () => {
  const h = makeTestHarness({
    initialMem: {
      ctx_no_marker: { skipped: "no_task_marker", at: 900_000 },
      ctx_other_seat: { skipped: "not_this_seat", at: 900_000 },
      ctx_ambig_agent: { skipped: "ambiguous_agent", at: 900_000 },
      ctx_held_final: { flight_id: "flt-held", skipped: "held", at: 900_000 },
      ctx_refused_final: { skipped: "refused:not_granted", at: 900_000 },
      ctx_pre_final: { skipped: "preexisting_settled", bot_id: BOT_ALPHA, at: 900_000 },
    },
    workers: [
      { dispatchId: "ctx_no_marker", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_other_seat", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_ambig_agent", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_held_final", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_refused_final", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_pre_final", state: "succeeded", host: "local" },
    ],
    botWork: {
      [BOT_ALPHA]: [
        { dispatchId: "ctx_no_marker" },
        { dispatchId: "ctx_other_seat" },
        { dispatchId: "ctx_ambig_agent" },
        { dispatchId: "ctx_held_final" },
        { dispatchId: "ctx_refused_final" },
        { dispatchId: "ctx_pre_final" },
      ],
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 1, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_no_marker" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
        { number: 2, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_other_seat" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
        { number: 3, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_ambig_agent" }, { kind: "url", ref: `${API}/tasks/${TASK_3}` }] },
        { number: 4, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_held_final" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
        { number: 5, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_refused_final" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
  });

  await h.tick();
  const startedCrids = h.mupot.calls.filter((c) => c.op === "start").map((c) => c.crid).sort();
  assert.deepEqual(startedCrids, ["ctx_ambig_agent", "ctx_no_marker", "ctx_other_seat"]);
  assert.equal(h.mem().ctx_held_final.skipped, "held");
  assert.equal(h.mem().ctx_refused_final.skipped, "refused:not_granted");
  assert.equal(h.mem().ctx_pre_final.skipped, "preexisting_settled");
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
});

test("Slice 1b #8: incomplete listBotItems pagination defers flight start and missing-link alerts instead of treating partial pages as complete", async () => {
  let truncate = true;
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_pg_with_link", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_pg_empty", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_pg_with_link" }, { dispatchId: "ctx_pg_empty" }],
    },
    botItems: (botId, opts) => {
      const dispatchId = opts?.link?.slice("dispatch:".length);
      const pageNum = opts?.cursor ? Number(opts.cursor.slice(1)) : 1;
      if (truncate) {
        const items = dispatchId === "ctx_pg_with_link" && pageNum === 1
          ? [{ number: 80, owner: { botId }, links: [{ kind: "dispatch", ref: dispatchId }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }]
          : [];
        // Always return another nextCursor so maxPages=5 exhausts with remaining pages
        return { botId, items, nextCursor: `p${pageNum + 1}` };
      }
      if (dispatchId === "ctx_pg_with_link") {
        return {
          botId,
          items: [
            { number: 80, owner: { botId }, links: [{ kind: "dispatch", ref: dispatchId }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
            { number: 81, owner: { botId }, links: [{ kind: "dispatch", ref: dispatchId }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
          ],
        };
      }
      return { botId, items: [] };
    },
  });

  // Tick 1 and Tick 2 past grace while pagination is truncated:
  // neither flight starts with partial items nor missing_item_link alerts fire.
  await h.tick();
  await h.tick(65_000);
  assert.equal(h.mupot.calls.length, 0, "must defer starting flight on incomplete pagination");
  assert.equal(h.mails.length, 0, "must defer missing-link alerts on incomplete pagination");
  assert.equal(h.mem().ctx_pg_with_link.orcaReadBlocked, true);
  assert.equal(h.mem().ctx_pg_empty.orcaReadBlocked, true);
  assert.equal(h.mem().ctx_pg_empty.missingSeenTicks, undefined);

  // Pagination completes cleanly: ctx_pg_with_link starts with BOTH tasks, ctx_pg_empty enters missing tracking
  truncate = false;
  await h.tick(65_000);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_pg_with_link");
  assert.deepEqual(h.mupot.calls[0].p.task_ids.sort(), [TASK_1, TASK_2].sort());
  assert.equal(h.mem().ctx_pg_empty.missingSeenTicks, 1);
});

test("Slice 1b #9a: child dispatch classification runs before ownership_conflict alerts", async () => {
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_sub_both", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_sub_wt_mismatch", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-sub" },
    ],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_sub_both" }, { dispatchId: "ctx_sub_wt_mismatch" }],
      [BOT_BETA]: [{ dispatchId: "ctx_sub_both" }],
    },
    workerDetails: {
      ctx_sub_both: { dispatchId: "ctx_sub_both", dispatch: { id: "ctx_sub_both", runId: "r_sb", creatorDispatchId: "ctx_parent", depth: 2 }, worker: {} },
      ctx_sub_wt_mismatch: { dispatchId: "ctx_sub_wt_mismatch", dispatch: { id: "ctx_sub_wt_mismatch", runId: "r_sw", creatorDispatchId: "ctx_parent", depth: 2 }, worker: { worktreeId: "wt-sub" } },
    },
    worktrees: {
      "id:wt-sub": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_BETA, how: "created" }, workspaceLineage: { orchestrationRunId: "r_sw" } },
      },
    },
  });

  const out = await h.tick();
  assert.equal(out.errors, 0);
  assert.equal(h.mem().ctx_sub_both.skipped, "sub_worker");
  assert.equal(h.mem().ctx_sub_wt_mismatch.skipped, "sub_worker");
  assert.equal(h.mails.length, 0);
  assert.equal(h.alerts.length, 0);
});

test("Slice 1b #9b: Orca-returned uppercase botId is defensively lowercased for target lookup and cross-checks", async () => {
  const h = makeTestHarness({
    workers: [
      { dispatchId: "ctx_upper_wt", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-upper-1" },
      { dispatchId: "ctx_upper_both", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-upper-2" },
    ],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_upper_both" }] },
    workerDetails: {
      ctx_upper_wt: { dispatchId: "ctx_upper_wt", dispatch: { id: "ctx_upper_wt", runId: "r_u1", creatorDispatchId: null, depth: 1 }, worker: { worktreeId: "wt-upper-1" } },
      ctx_upper_both: { dispatchId: "ctx_upper_both", dispatch: { id: "ctx_upper_both", runId: "r_u2", creatorDispatchId: null, depth: 1 }, worker: { worktreeId: "wt-upper-2" } },
    },
    worktrees: {
      "id:wt-upper-1": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_ALPHA.toUpperCase(), how: "created" }, workspaceLineage: { orchestrationRunId: "r_u1" } },
      },
      "id:wt-upper-2": {
        botOwned: true,
        worktree: { botOwner: { botId: BOT_ALPHA.toUpperCase(), how: "created" }, workspaceLineage: { orchestrationRunId: "r_u2" } },
      },
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 91, owner: { botId: BOT_ALPHA.toUpperCase() }, links: [{ kind: "dispatch", ref: "ctx_upper_wt" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
        { number: 92, owner: { botId: BOT_ALPHA.toUpperCase() }, links: [{ kind: "dispatch", ref: "ctx_upper_both" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
      ],
    },
  });

  await h.tick();
  assert.equal(h.mupot.calls.length, 2);
  assert.equal(h.mem().ctx_upper_wt.bot_id, BOT_ALPHA);
  assert.equal(h.mem().ctx_upper_both.bot_id, BOT_ALPHA);
  assert.equal(h.alerts.length, 0);
});

test("Slice 1b #9c: revoking a seat clears open self-healing operator alerts when dispatch transitions to unmanaged_bot", async () => {
  const targets = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const h = makeTestHarness({
    targets: () => targets,
    workers: [{ dispatchId: "ctx_clear_on_revoke", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_clear_on_revoke" }] },
    botItems: { [BOT_ALPHA]: [] },
    reporterOpts: { alertEscalateMs: 0 },
  });

  await h.tick(); // tick 1
  await h.tick(65_000); // tick 2 past grace -> raises operator alert
  assert.equal(h.alerter.isOpen("flights:missing_item_link:ctx_clear_on_revoke"), true);

  // Revoke seat while dispatch is still listed in worker-list
  targets.delete(BOT_ALPHA);
  await h.tick(10_000);
  assert.equal(h.mem().ctx_clear_on_revoke.skipped, "unmanaged_bot");
  assert.equal(h.alerter.isOpen("flights:missing_item_link:ctx_clear_on_revoke"), false, "open operator alert must clear on unmanaged_bot transition");
});

test("Slice 1b #9d: duplicate_bot_mapping flags flight seat sharing bot_id with a non-flight seat of a different agent ID", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-dup-nonflight-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const alerts = [];
    const alerter = { alert: (k, t) => { alerts.push({ k, t }); return true; }, clear() {} };
    const mupot = makeFakeMupot();
    let mem = {};
    const orca = {
      async listWorkers() {
        return { workers: [{ dispatchId: "ctx_dup_nf", state: "ready", outcome: "in_progress", host: "local", workspace: "wt-dup-nf" }], complete: true };
      },
      async listBotWork(botId) {
        assert.equal(botId, BOT_BETA, "BOT_ALPHA must be excluded due to non-flight duplicate mapping");
        return { items: [] };
      },
      async workerShow(dispatchId) {
        return { dispatchId, dispatch: { id: dispatchId, runId: `run_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree(selector) {
        if (selector === "wt-dup-nf") {
          return { botOwned: true, worktree: { botOwner: { botId: BOT_ALPHA, how: "created" }, workspaceLineage: { orchestrationRunId: "run_ctx_dup_nf" } } };
        }
        const e = new Error("not found");
        e.code = "not_found";
        throw e;
      },
      async listBotItems() { return { items: [] }; },
    };
    const svc = createSeatlink({
      config: {
        mupot_api_url: API,
        mupot_tenant: TENANT,
        flight_source: "orca",
        stream_watch_ms: 0,
        fleets: [
          {
            name: "orca-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: true,
            host_agent_id: HOST_ID,
            host_key_file: keyFile,
            seats: [
              { seat: "alpha-flight", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true },
              { seat: "beta-flight", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true },
            ],
          },
          {
            name: "wake-only-fleet",
            host: "host-a",
            mode: "observe",
            flight_reporting: false,
            seats: [
              // Shares BOT_ALPHA with a DIFFERENT mupot_agent_id -> must trigger duplicate_bot_mapping!
              { seat: "alpha-wake", delivery_kind: "bot", bot_id: BOT_ALPHA.toUpperCase(), mupot_agent_id: AGENT_OBSERVER, enabled: true },
              // Shares BOT_BETA with the SAME mupot_agent_id -> must NOT trigger duplicate_bot_mapping!
              { seat: "beta-wake", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, enabled: true },
            ],
          },
        ],
      },
      orca,
      alerter,
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
    });

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].k, `flights:dup-bot:${BOT_ALPHA}`);
    assert.match(alerts[0].t, /duplicate_bot_mapping/);

    await svc.tickFlights();
    await svc.stop();
    assert.equal(mupot.calls.length, 0);
    assert.equal(mem.ctx_dup_nf.skipped, "unmanaged_bot");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1b #9f: retry backoff applies when resolveDispatchOwner throws on a terminal dispatch", async () => {
  let failShow = true;
  let showCalls = 0;
  const h = makeTestHarness({
    workers: [],
    botWork: { [BOT_ALPHA]: [] },
    workerDetails: (id) => {
      showCalls++;
      if (failShow) throw new Error("worker-show unavailable");
      return {
        dispatchId: id,
        dispatch: { id, runId: `r_${id}`, creatorDispatchId: null, depth: 1, dispatchedAt: 1_005_000 },
        worker: {},
      };
    },
  });

  // Tick 1: seed BOT_ALPHA at t=1_000_000
  await h.tick();
  assert.equal(showCalls, 0);

  // Post-watermark terminal dispatch arrives; workerShow throws -> must schedule backoff!
  h.state.workers = [{ dispatchId: "ctx_term_err", state: "succeeded", host: "local" }];
  h.state.botWork[BOT_ALPHA] = [{ dispatchId: "ctx_term_err", startedAt: 1_005_000 }];
  await h.tick(10_000); // t=1_010_000
  assert.equal(showCalls, 1);
  assert.equal(h.mem().ctx_term_err.tries, 1);
  assert.equal(h.mem().ctx_term_err.orcaReadBlocked, true);

  // Ticks inside 30s backoff must NOT call workerShow again
  await h.tick(10_000); // t=1_020_000
  await h.tick(10_000); // t=1_030_000
  assert.equal(showCalls, 1, "terminal dispatch owner read error must respect backoff");

  // Past 30s backoff with workerShow healthy -> resolves and alerts settled_without_flight
  failShow = false;
  await h.tick(15_000); // t=1_045_000
  assert.equal(showCalls, 2);
  assert.equal(h.mem().ctx_term_err.skipped, "settled_without_flight");
  assert.equal(h.mails.length, 1);
  assert.equal(h.alerts.length, 1);
});

// ── 12. Slice 1c: Carried P2 fixes ───────────────────────────────────────────────────────────────

test("Slice 1c #1: main-loop deliverAlert caps bot mail retries at MAX_BOT_MAIL_RETRIES", async () => {
  // Case (a): missing_item_link repeatedly calls deliverAlert in the main loop
  const h1 = makeTestHarness({
    workers: [{ dispatchId: "ctx_cap_missing", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_cap_missing" }] },
    botItems: { [BOT_ALPHA]: [] },
    sendBotMailImpl: async () => ({ accepted: false }),
  });

  await h1.tick(); // tick 1 inside grace
  await h1.tick(65_000); // tick 2 past grace -> attempt 1
  assert.equal(h1.mails.length, 1);
  assert.equal(h1.alerts.length, 1);
  assert.equal(h1.mem().ctx_cap_missing.alerts.missing_item_link.botTries, 1);

  // Advance well past every backoff window across many ticks
  for (let i = 0; i < 10; i++) {
    await h1.tick(700_000);
  }
  assert.equal(h1.mails.length, MAX_BOT_MAIL_RETRIES, "main-loop missing_item_link retries must stop at MAX_BOT_MAIL_RETRIES");
  assert.equal(h1.mem().ctx_cap_missing.alerts.missing_item_link.botTries, MAX_BOT_MAIL_RETRIES);
  assert.equal(h1.mem().ctx_cap_missing.alerts.missing_item_link.botNextAt, undefined, "botNextAt cleared once retries are exhausted");
  assert.equal(h1.alerts.length, 1, "operator alert must remain deduplicated");

  // Case (b): flight_start_retry_exhausted repeatedly calls deliverAlert in main-loop backoff & retry paths
  const h2 = makeTestHarness({
    workers: [{ dispatchId: "ctx_cap_retry", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_cap_retry" }] },
    botItems: {
      [BOT_ALPHA]: [
        { number: 60, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_cap_retry" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    mupotOpts: { startReply: () => [503, { error: "unavailable" }] },
    sendBotMailImpl: async () => ({ accepted: false }),
    reporterOpts: { retryAlertMs: 60_000 },
  });

  await h2.tick(); // start fail #1 -> startFailSince set
  await h2.tick(65_000); // past retryAlertMs -> alert mail attempt 1
  assert.equal(h2.mails.length, 1);
  for (let i = 0; i < 10; i++) {
    await h2.tick(700_000);
  }
  assert.equal(h2.mails.length, MAX_BOT_MAIL_RETRIES, "main-loop flight_start_retry_exhausted retries must stop at MAX_BOT_MAIL_RETRIES");
  assert.equal(h2.mem().ctx_cap_retry.alerts.flight_start_retry_exhausted.botTries, MAX_BOT_MAIL_RETRIES);
  assert.equal(h2.mem().ctx_cap_retry.alerts.flight_start_retry_exhausted.botNextAt, undefined);
});

test("Slice 1c #2(a): post-loop alert mail retry skips orcaReadBlocked entries", async () => {
  let failItems = false;
  let itemLinked = false;
  let mailOk = false;
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_rb_postloop", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_rb_postloop" }] },
    botItems: (botId) => {
      if (failItems) throw new Error("orca item read outage");
      if (itemLinked) {
        return {
          botId,
          items: [{ number: 70, owner: { botId }, links: [{ kind: "dispatch", ref: "ctx_rb_postloop" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
        };
      }
      return { botId, items: [] };
    },
    sendBotMailImpl: async () => (mailOk ? { accepted: true, messageId: "msg_late_rb" } : { accepted: false }),
  });

  await h.tick(); // t=1_000_000: inside grace
  await h.tick(65_000); // t=1_065_000: past grace -> missing_item_link mail fails, botNextAt=+30s (1_095_000)
  assert.equal(h.mails.length, 1);
  assert.ok(h.mem().ctx_rb_postloop.alerts.missing_item_link.botNextAt != null);

  // Now Orca item reads fail while mail would succeed and botNextAt is due:
  // post-loop MUST skip orcaReadBlocked entries instead of sending a stale missing_item_link retry.
  failItems = true;
  mailOk = true;
  await h.tick(35_000); // t=1_100_000 (> botNextAt)
  assert.equal(h.mem().ctx_rb_postloop.orcaReadBlocked, true);
  assert.equal(h.mails.length, 1, "post-loop retry must skip orcaReadBlocked entry on failure tick");

  // Still in entry.nextAt backoff with orcaReadBlocked true -> still skipped by post-loop
  await h.tick(10_000); // t=1_110_000
  assert.equal(h.mails.length, 1, "post-loop retry must keep skipping orcaReadBlocked entry during backoff");

  // Orca item reads recover and the task was linked in the meantime -> flight starts, zero stale retry mail
  failItems = false;
  itemLinked = true;
  await h.tick(30_000); // t=1_140_000 (past entry.nextAt)
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_rb_postloop");
  assert.equal(h.mails.length, 1, "no stale missing_item_link mail after recovery");
});

test("Slice 1c #2(b): post-loop alert mail retry preserves and carries the alert code", async () => {
  let mailOk = false;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_code_conf", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_code_refused", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_code_conf" }, { dispatchId: "ctx_code_refused" }],
      [BOT_BETA]: [{ dispatchId: "ctx_code_conf" }],
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 71, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_code_refused" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    mupotOpts: {
      startReply: () => [403, { error: "not_granted" }],
    },
    sendBotMailImpl: async () => (mailOk ? { accepted: true, messageId: "msg_ok" } : { accepted: false }),
  });

  await h.tick(); // t=1_000_000: both alerts fire, mail fails, codes persisted in flights.json
  assert.equal(h.mem().ctx_code_conf.alerts.ownership_conflict.code, "multiple_bot_work_owners");
  assert.equal(h.mem().ctx_code_refused.alerts.flight_start_refused.code, "not_granted");

  // Retry after backoff: retried bot handoff mail must carry the original alert codes
  mailOk = true;
  const before = h.mails.length;
  await h.tick(35_000); // t=1_035_000
  const retried = h.mails.slice(before);
  const confMail = retried.find((m) => m.subject.includes("ctx_code_conf"));
  const refusedMail = retried.find((m) => m.subject.includes("ctx_code_refused"));
  assert.ok(confMail, "ownership_conflict mail must be retried");
  assert.match(confMail.body, /Code: multiple_bot_work_owners/);
  assert.match(confMail.body, /\(multiple_bot_work_owners\)/);
  assert.ok(refusedMail, "flight_start_refused mail must be retried");
  assert.match(refusedMail.body, /Code: not_granted/);
  assert.match(refusedMail.body, /\(not_granted\)/);
});

test("Slice 1c #3(a): persisted enrollment generations survive restart between remove and re-add", async () => {
  let clock = 1_000_000;
  let mem = {};
  const sharedStore = {
    load: () => structuredClone(mem),
    save: (v) => { mem = structuredClone(v); },
  };
  let mailOk = false;
  let listComplete = true;
  let workers = [
    { dispatchId: "ctx_gen1_stale", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_gen1_retry", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_gen1_live", state: "ready", outcome: "in_progress", host: "local" },
  ];
  const botWork = {
    [BOT_ALPHA]: [
      { dispatchId: "ctx_gen1_stale" },
      { dispatchId: "ctx_gen1_retry" },
      { dispatchId: "ctx_gen1_live" },
    ],
  };
  const botItems = {
    [BOT_ALPHA]: [
      { number: 80, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_gen1_live" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
    ],
  };
  const mails = [];
  const alerts = [];
  const alerter = {
    open: new Map(),
    alert(key, text) { this.open.set(key, text); alerts.push({ key, text, at: clock }); return true; },
    clear(key) { this.open.delete(key); },
    isOpen(key) { return this.open.has(key); },
  };
  const mupot = makeFakeMupot();
  const makeOrcaStub = () => ({
    async listWorkers() { return { workers, complete: listComplete }; },
    async listBotWork(botId) { return { botName: "bot", items: botWork[botId] ?? [], workspaces: [] }; },
    async listBotItems(botId, opts) {
      const dispatchId = opts?.link?.slice("dispatch:".length);
      return {
        botId,
        items: (botItems[botId] ?? []).filter((it) => (it.links ?? []).some((l) => l.kind === "dispatch" && l.ref === dispatchId)),
      };
    },
    async workerShow(dispatchId) {
      return { dispatchId, runId: `r_${dispatchId}`, dispatch: { id: dispatchId, runId: `r_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
    },
    async showWorktree() {
      const e = new Error("not found");
      e.code = "not_found";
      throw e;
    },
    async sendBotMail(args) {
      mails.push({ ...args, at: clock });
      return mailOk ? { accepted: true, messageId: "msg_after_restart" } : { accepted: false };
    },
  });

  // Process 1: BOT_ALPHA enrolled (generation 1)
  const targets1 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const reporter1 = makeFlightReporter({
    orca: makeOrcaStub(),
    api: API,
    tenant: TENANT,
    flightSource: "orca",
    targetsForBot: () => targets1,
    alerter,
    store: sharedStore,
    fetchImpl: mupot.fetchImpl,
    minGapMs: 0,
    alertEscalateMs: 0,
    now: () => clock,
  });

  await reporter1.tick(); // t=1_000_000: seed gen 1; ctx_gen1_live starts flight; ctx_gen1_stale/retry tracked
  assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], 1_000_000);
  assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 1);
  assert.equal(mem.ctx_gen1_stale.enrollment_gen, 1);
  assert.ok(mem.ctx_gen1_live.flight_id);

  // Tick 2 past missing grace: ctx_gen1_stale raises open operator alert; ctx_gen1_retry settles without flight (mail fails -> botNextAt=+30s)
  clock += 65_000; // t=1_065_000
  workers[1] = { dispatchId: "ctx_gen1_retry", state: "succeeded", host: "local" };
  await reporter1.tick();
  assert.equal(alerter.isOpen("flights:missing_item_link:ctx_gen1_stale"), true);
  assert.equal(mem.ctx_gen1_retry.alerts.settled_without_flight.botSentAt, null);
  assert.equal(mem.ctx_gen1_retry.alerts.settled_without_flight.botNextAt, 1_095_000);
  const mailsAfterGen1 = mails.length;

  // Remove BOT_ALPHA in Process 1 while worker-list is partial (complete: false) and ctx_gen1_stale is absent,
  // and before ctx_gen1_retry's botNextAt (1_095_000) elapses!
  targets1.delete(BOT_ALPHA);
  listComplete = false;
  workers = [{ dispatchId: "ctx_gen1_live", state: "ready", outcome: "in_progress", host: "local" }];
  clock += 10_000; // t=1_075_000 (< 1_095_000)
  await reporter1.tick();
  assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], undefined);
  assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "removal must bump and persist botEnrollmentGen in flights.json");
  assert.equal(mem.ctx_gen1_stale.skipped, undefined, "partial listing left ctx_gen1_stale unresolved during remove tick");
  assert.equal(mem.ctx_gen1_retry.alerts.settled_without_flight.botNextAt, 1_095_000);

  // RESTART: Process 2 starts against the SAME persisted flights.json with BOT_ALPHA re-added!
  // Meanwhile, a worker settled during the disabled interval, ctx_gen1_stale reappears, ctx_gen1_live settles,
  // and a brand-new Gen-2 worker starts with a valid task link.
  mailOk = true;
  listComplete = true;
  const targets2 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)]]);
  const reporter2 = makeFlightReporter({
    orca: makeOrcaStub(),
    api: API,
    tenant: TENANT,
    flightSource: "orca",
    targetsForBot: () => targets2,
    alerter,
    store: sharedStore,
    fetchImpl: mupot.fetchImpl,
    minGapMs: 0,
    alertEscalateMs: 0,
    now: () => clock,
  });

  workers = [
    { dispatchId: "ctx_gen1_stale", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_gen1_live", state: "succeeded", host: "local" },
    { dispatchId: "ctx_disabled_settled", state: "succeeded", host: "local" },
    { dispatchId: "ctx_gen2_fresh", state: "ready", outcome: "in_progress", host: "local" },
  ];
  botWork[BOT_ALPHA].push(
    { dispatchId: "ctx_disabled_settled", startedAt: 1_085_000 },
    { dispatchId: "ctx_gen2_fresh", startedAt: 1_105_000 },
  );
  botItems[BOT_ALPHA].push(
    { number: 81, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_gen2_fresh" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
  );
  clock = 1_110_000; // past ctx_gen1_retry.botNextAt (1_095_000)
  await reporter2.tick();

  assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], 1_110_000, "Process 2 must seed fresh watermark on re-enrollment");
  assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "Process 2 must retain persisted generation 2");
  assert.equal(mem.ctx_gen1_stale.skipped, "unmanaged_bot", "Gen-1 unresolved dispatch must be dropped after restart + re-add");
  assert.equal(alerter.isOpen("flights:missing_item_link:ctx_gen1_stale"), false, "stale Gen-1 operator alert must be cleared");
  assert.equal(mails.length, mailsAfterGen1, "Gen-1 queued retry mail must NOT be sent to Gen-2 after restart + re-add");
  assert.equal(mem.ctx_gen1_retry.alerts.settled_without_flight.botNextAt, undefined, "stale Gen-1 botNextAt must be cleared");
  assert.equal(mem.ctx_disabled_settled.skipped, "preexisting_settled", "disabled-interval settled work must not alert");
  assert.equal(mem.ctx_gen1_live.landed, true, "live flight from Gen-1 must still land cleanly");
  assert.ok(mem.ctx_gen2_fresh.flight_id, "new Gen-2 worker must start its flight cleanly");
});

test("Slice 1c #3(b): service.mjs reloadSeats remove+re-add between ticks bumps enrollmentGen and resets watermark without losing it on normal restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-gen-reload-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot();
    let mem = {};
    const workers = [{ dispatchId: "ctx_before_reload", state: "ready", outcome: "in_progress", host: "local" }];
    const botWorkItems = [{ dispatchId: "ctx_before_reload" }];
    const mails = [];
    const orca = {
      async listWorkers() { return { workers, complete: true }; },
      async listBotWork(botId) {
        assert.equal(botId, BOT_ALPHA);
        return { items: botWorkItems };
      },
      async workerShow(dispatchId) {
        return { dispatchId, dispatch: { id: dispatchId, runId: `r_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree() {
        const e = new Error("not found");
        e.code = "not_found";
        throw e;
      },
      async listBotItems() { return { items: [] }; },
      async sendBotMail(args) { mails.push(args); return { accepted: true, messageId: "m1" }; },
    };
    const alphaSpec = { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true };
    const fleet = {
      name: "reload-fleet",
      host: "host-a",
      mode: "observe",
      transport: "channel",
      auth_mode: "oauth-harness",
      flight_reporting: true,
      host_agent_id: HOST_ID,
      host_key_file: keyFile,
      seats: [alphaSpec],
    };
    const svc = createSeatlink({
      config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, fleets: [fleet] },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
      openChannel: () => Promise.resolve(),
    });

    await svc.tickFlights({ force: true });
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 1);
    assert.equal(mem.ctx_before_reload.enrollment_gen, 1);

    // Same-process remove+add in reloadSeats WITHOUT an intervening flight tick!
    await svc.reloadSeats({ fleet, hostAgentId: HOST_ID, remove: [AGENT_ALPHA], add: [alphaSpec] });
    workers.push({ dispatchId: "ctx_during_reload", state: "succeeded", host: "local" });
    botWorkItems.push({ dispatchId: "ctx_during_reload", startedAt: Date.now() - 1000 });

    await svc.tickFlights({ force: true });
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "same-process remove+re-add must bump persisted generation");
    assert.equal(mem.ctx_before_reload.skipped, "unmanaged_bot", "pre-reload unresolved dispatch must be dropped");
    assert.equal(mem.ctx_during_reload.skipped, "preexisting_settled", "work settled during reload must not alert");
    assert.equal(mails.length, 0);
    await svc.stop();

    // Normal restart (NO removal): generation 2 and watermark must be preserved
    const savedEnabledAt = mem.__meta.botEnabledAt[BOT_ALPHA];
    const svc2 = createSeatlink({
      config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, fleets: [fleet] },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: { load: () => structuredClone(mem), save: (v) => { mem = structuredClone(v); } }, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
      openChannel: () => Promise.resolve(),
    });
    await svc2.tickFlights({ force: true });
    await svc2.stop();
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "normal restart must NOT bump generation");
    assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], savedEnabledAt, "normal restart must preserve watermark");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1c #4: revalidates enrollment before compatibility start retry on runtime refusal", async () => {
  // Case (a): seat revoked while first start (with harness/model) is in flight
  const targets1 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA, { enrollmentGen: 1 })]]);
  const h1 = makeTestHarness({
    targets: () => targets1,
    workers: [{ dispatchId: "ctx_compat_revoke", state: "ready", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_compat_revoke" }] },
    botItems: {
      [BOT_ALPHA]: [
        { number: 90, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_compat_revoke" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    mupotOpts: {
      startReply: (p) => {
        if (p.harness || p.model) {
          // Simulate seat revocation while the first start request is in flight
          targets1.delete(BOT_ALPHA);
          return [400, { error: "bad_request", detail: "unknown payload field: harness" }];
        }
        return null;
      },
    },
  });

  await h1.tick();
  assert.equal(h1.mupot.calls.length, 1, "must NOT send compatibility retry start after seat revocation");
  assert.equal(h1.mem().ctx_compat_revoke.skipped, "unmanaged_bot");
  assert.equal(h1.mails.length, 0);
  assert.equal(h1.alerts.length, 0);

  // Case (b): seat removed and re-added (enrollmentGen bumped) while first start is in flight
  const targets2 = new Map([[BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA, { enrollmentGen: 1 })]]);
  const h2 = makeTestHarness({
    targets: () => targets2,
    workers: [{ dispatchId: "ctx_compat_reenroll", state: "ready", outcome: "in_progress", agent: "claude/claude-opus-5-5", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_compat_reenroll" }] },
    botItems: {
      [BOT_ALPHA]: [
        { number: 91, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_compat_reenroll" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    mupotOpts: {
      startReply: (p) => {
        if (p.harness || p.model) {
          targets2.set(BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA, { enrollmentGen: 2 }));
          return [400, { error: "bad_request", detail: "unknown payload field: harness" }];
        }
        return null;
      },
    },
  });

  await h2.tick();
  assert.equal(h2.mupot.calls.length, 1, "must NOT send compatibility retry start after mid-tick remove+re-add");
  assert.equal(h2.mem().ctx_compat_reenroll.skipped, "unmanaged_bot");
});

test("Slice 1c #5: mixed-mode host preserves active legacy flights and defers unverified dispatches during an Orca bot-work read outage", async () => {
  let failBetaWork = false;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_leg_outage", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: (botId) => {
      if (botId === BOT_ALPHA) return { items: [{ dispatchId: "ctx_alpha_spoof" }] };
      if (botId === BOT_BETA) {
        if (failBetaWork) throw new Error("orca bot work read outage");
        return { items: [{ dispatchId: "ctx_alpha_spoof" }, { dispatchId: "ctx_beta_unmarked" }] };
      }
      return { items: [] };
    },
    botItems: {
      [BOT_BETA]: [
        { number: 95, owner: { botId: BOT_BETA }, links: [{ kind: "dispatch", ref: "ctx_beta_unmarked" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    taskText: {
      ctx_leg_outage: `mupot-agent:${AGENT_OBSERVER}\nmupot-task:${TASK_2}\n`,
      // Spoofed legacy markers on a worker already listed in BOT_ALPHA's readable botWork
      ctx_alpha_spoof: `mupot-agent:${AGENT_OBSERVER}\nmupot-task:${TASK_3}\n`,
      ctx_beta_unmarked: "plain prompt without legacy markers",
    },
    reporterOpts: {
      legacyTargets: [{ agentId: AGENT_OBSERVER, hostAgentId: HOST_ID, key: privateKey, tenant: TENANT, api: API }],
    },
  });

  // Tick 0 (healthy): legacy worker is verified unowned and starts its legacy flight.
  await h.tick();
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_leg_outage");
  assert.equal(h.mupot.calls[0].p.agent_id, AGENT_OBSERVER);
  assert.deepEqual(h.mupot.calls[0].p.task_ids, [TASK_2]);
  assert.equal(h.mem().ctx_leg_outage.source, "legacy_markers");

  // Tick 1: BOT_BETA listBotWork throws (botWorkComplete === false)
  // - active legacy flight ctx_leg_outage settles -> MUST land cleanly during outage
  // - ctx_alpha_spoof (in readable BOT_ALPHA botWork) MUST defer so ownership_conflict is not missed
  // - ctx_beta_unmarked (no markers) MUST NOT be permanently skipped while botWorkComplete is false
  failBetaWork = true;
  h.state.workers = [
    { dispatchId: "ctx_leg_outage", state: "succeeded", host: "local" },
    { dispatchId: "ctx_alpha_spoof", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_beta_unmarked", state: "ready", outcome: "in_progress", host: "local" },
  ];
  const out1 = await h.tick(10_000);
  assert.ok(out1.errors >= 1);
  assert.equal(h.mem().ctx_leg_outage.landed, true, "legacy flight must land during Orca bot-work read outage");
  assert.equal(h.mem().ctx_alpha_spoof, undefined, "worker in readable botWork must stay deferred");
  assert.equal(h.mem().ctx_beta_unmarked, undefined, "unmarked worker must NOT be skipped during bot-work outage");

  // Tick 2: BOT_BETA recovers -> ctx_beta_unmarked starts its Orca flight and ctx_alpha_spoof catches ownership_conflict!
  failBetaWork = false;
  await h.tick(10_000);
  const orcaStarts = h.mupot.calls.filter((c) => c.op === "start" && c.crid === "ctx_beta_unmarked");
  assert.equal(orcaStarts.length, 1, "Orca worker must start once bot-work read recovers");
  assert.equal(orcaStarts[0].p.agent_id, AGENT_BETA);
  assert.deepEqual(orcaStarts[0].p.task_ids, [TASK_1]);
  assert.equal(h.mem().ctx_alpha_spoof.skipped, "ownership_conflict", "deferred conflict must be caught on recovery");
});

// ── Slice 1d: remaining carried P2 fixes ─────────────────────────────────────────────────────────

test("Slice 1d #1: mixed-mode !botWorkComplete defers unverified workers (including failed-bot spoofed markers) and allows only verified legacy retries", async () => {
  let failBetaWork = false;
  let failLegacyStartOnce = true;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_leg_verified_retry", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: (botId) => {
      if (botId === BOT_ALPHA) return { items: [] };
      if (botId === BOT_BETA) {
        if (failBetaWork) throw new Error("orca bot work read outage");
        return { items: [{ dispatchId: "ctx_beta_spoof" }] };
      }
      return { items: [] };
    },
    botItems: {
      [BOT_BETA]: [
        { number: 96, owner: { botId: BOT_BETA }, links: [{ kind: "dispatch", ref: "ctx_beta_spoof" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
      ],
    },
    taskText: {
      ctx_leg_verified_retry: `mupot-agent:${AGENT_OBSERVER}\nmupot-task:${TASK_2}\n`,
      // Spoofed legacy markers on an Orca-managed worker owned by BOT_BETA (whose listBotWork will fail)
      ctx_beta_spoof: `mupot-agent:${AGENT_OBSERVER}\nmupot-task:${TASK_3}\n`,
      ctx_leg_unverified: `mupot-agent:${AGENT_OBSERVER}\nmupot-task:${TASK_2}\n`,
    },
    mupotOpts: {
      startReply: (_p, req) => {
        if (req.client_request_id === "ctx_leg_verified_retry" && failLegacyStartOnce) {
          failLegacyStartOnce = false;
          return [503, { error: "temporarily_unavailable" }];
        }
        return null;
      },
    },
    reporterOpts: {
      legacyTargets: [{ agentId: AGENT_OBSERVER, hostAgentId: HOST_ID, key: privateKey, tenant: TENANT, api: API }],
    },
  });

  // Tick 0 (healthy): ctx_leg_verified_retry is verified non-Orca against BOT_ALPHA & BOT_BETA,
  // then hits a transient 503 retryable start error (persisting legacyVerifiedBots).
  await h.tick();
  assert.equal(h.mem().ctx_leg_verified_retry.flight_id, undefined);
  assert.deepEqual(h.mem().ctx_leg_verified_retry.legacyVerifiedBots.sort(), [BOT_ALPHA, BOT_BETA].sort());

  // Tick 1 (BOT_BETA listBotWork fails -> !botWorkComplete):
  // - ctx_beta_spoof (owned by unreadable BOT_BETA, carrying spoofed legacy markers) MUST defer (NO legacy flight!)
  // - ctx_leg_unverified (brand-new unverified worker during outage) MUST defer (NO legacy flight, NO skip!)
  // - ctx_leg_verified_retry (already proven non-Orca against BOT_BETA on Tick 0, past 30s backoff) MAY retry and start!
  failBetaWork = true;
  h.state.workers = [
    { dispatchId: "ctx_leg_verified_retry", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_beta_spoof", state: "ready", outcome: "in_progress", host: "local" },
    { dispatchId: "ctx_leg_unverified", state: "ready", outcome: "in_progress", host: "local" },
  ];
  const out1 = await h.tick(35_000);
  assert.ok(out1.errors >= 1);
  assert.ok(h.mem().ctx_leg_verified_retry.flight_id, "previously verified legacy dispatch should retry and start during outage");
  assert.equal(h.mem().ctx_leg_verified_retry.source, "legacy_markers");
  assert.equal(h.mem().ctx_beta_spoof, undefined, "Orca worker owned by failed listBotWork bot MUST defer, never start from spoofed markers");
  assert.equal(h.mem().ctx_leg_unverified, undefined, "unverified worker during !botWorkComplete MUST defer without skipping");
  assert.equal(h.mupot.calls.filter((c) => c.crid === "ctx_beta_spoof").length, 0);
  assert.equal(h.mupot.calls.filter((c) => c.crid === "ctx_leg_unverified").length, 0);

  // Tick 2: BOT_BETA recovers -> ctx_beta_spoof flies as AGENT_BETA with Orca item TASK_1 (ignoring spoofed markers),
  // and ctx_leg_unverified resolves unowned and starts its legacy flight as AGENT_OBSERVER!
  failBetaWork = false;
  await h.tick(10_000);
  const betaStart = h.mupot.calls.find((c) => c.op === "start" && c.crid === "ctx_beta_spoof");
  assert.ok(betaStart, "ctx_beta_spoof must start under BOT_BETA once listBotWork recovers");
  assert.equal(betaStart.p.agent_id, AGENT_BETA);
  assert.deepEqual(betaStart.p.task_ids, [TASK_1]);
  assert.equal(h.mem().ctx_beta_spoof.bot_id, BOT_BETA);

  const legStart = h.mupot.calls.find((c) => c.op === "start" && c.crid === "ctx_leg_unverified");
  assert.ok(legStart, "deferred legacy worker must start once botWorkComplete recovers");
  assert.equal(legStart.p.agent_id, AGENT_OBSERVER);
  assert.deepEqual(legStart.p.task_ids, [TASK_2]);
});

test("Slice 1d #2: resolving ownership_conflict clears stale orcaReadBlocked so failed conflict handoff mail retries fire", async () => {
  let failOwnerRead = true;
  let mailOk = false;
  const h = makeTestHarness({
    targets: new Map([
      [BOT_ALPHA, makeTarget(BOT_ALPHA, AGENT_ALPHA)],
      [BOT_BETA, makeTarget(BOT_BETA, AGENT_BETA)],
    ]),
    workers: [
      { dispatchId: "ctx_conf_after_err", state: "ready", outcome: "in_progress", host: "local", workspace: "id:wt_conflict" },
    ],
    botWork: {
      [BOT_ALPHA]: [{ dispatchId: "ctx_conf_after_err" }],
      [BOT_BETA]: [],
    },
    workerDetails: (id) => {
      if (failOwnerRead) throw new Error("transient worker-show failure");
      return {
        dispatchId: id,
        runId: `run_${id}`,
        dispatch: { id, runId: `run_${id}`, creatorDispatchId: null, depth: 1 },
        worker: { worktreeId: "wt_conflict", startOptions: { repo: "example-org/example-repo" } },
      };
    },
    worktrees: {
      "id:wt_conflict": {
        botOwned: true,
        worktree: {
          botOwner: { botId: BOT_BETA, how: "created" },
          workspaceLineage: { orchestrationRunId: "run_ctx_conf_after_err" },
        },
      },
    },
    sendBotMailImpl: async () => (mailOk ? { accepted: true, messageId: "msg_conf_retry" } : { accepted: false }),
  });

  // Tick 1: owner read throws -> entry persists orcaReadBlocked: true + backoff
  await h.tick();
  assert.equal(h.mem().ctx_conf_after_err.orcaReadBlocked, true);
  assert.ok(h.mem().ctx_conf_after_err.orcaReadError);
  assert.equal(h.mem().ctx_conf_after_err.tries, 1);

  // Tick 2 (past 30s backoff): owner read recovers -> detects ownership_conflict, mail fails -> schedules botNextAt.
  // Stale orcaReadBlocked and read-failure fields MUST be cleared on conflictEntry!
  failOwnerRead = false;
  await h.tick(35_000);
  const conf = h.mem().ctx_conf_after_err;
  assert.equal(conf.skipped, "ownership_conflict");
  assert.equal(conf.orcaReadBlocked, undefined, "ownership_conflict must clear stale orcaReadBlocked");
  assert.equal(conf.orcaReadError, undefined, "ownership_conflict must clear stale orcaReadError");
  assert.equal(conf.firstSeenTerminal, undefined);
  assert.equal(conf.tries, undefined);
  assert.equal(conf.nextAt, undefined);
  assert.equal(conf.alerts.ownership_conflict.botSentAt, null);
  assert.ok(conf.alerts.ownership_conflict.botNextAt != null);
  const mailsAfterConflict = h.mails.length;

  // Tick 3 (past 30s mail retry backoff): mail recovers -> post-loop MUST retry and deliver conflict handoff mail!
  mailOk = true;
  await h.tick(35_000);
  const retried = h.mails.slice(mailsAfterConflict);
  assert.equal(retried.length, 2, "both conflicting managed bots must receive retried handoff mail");
  assert.ok(retried.every((m) => /bot_work_worktree_mismatch/.test(m.body)));
  assert.ok(h.mem().ctx_conf_after_err.alerts.ownership_conflict.botSentAt != null);
  assert.equal(h.mem().ctx_conf_after_err.alerts.ownership_conflict.botNextAt, undefined);
});

test("Slice 1d #3(a): grant_reload remove+re-add durably persists enrollment transition before an immediate restart with zero intervening ticks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-durable-reload-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot();
    let mem = {};
    const sharedStore = {
      load: () => structuredClone(mem),
      save: (v) => { mem = structuredClone(v); },
    };
    let mailOk = false;
    let workers = [
      { dispatchId: "ctx_r_gen1_stale", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_r_gen1_retry", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_r_gen1_live", state: "ready", outcome: "in_progress", host: "local" },
    ];
    const botWorkItems = [
      { dispatchId: "ctx_r_gen1_stale" },
      { dispatchId: "ctx_r_gen1_retry" },
      { dispatchId: "ctx_r_gen1_live" },
    ];
    const botItems = [
      { number: 98, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_r_gen1_live" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
    ];
    const mails = [];
    const openAlerts = new Map();
    const alerter = {
      alert(k, t) { openAlerts.set(k, t); return true; },
      clear(k) { openAlerts.delete(k); },
    };
    const makeOrcaStub = () => ({
      async listWorkers() { return { workers, complete: true }; },
      async listBotWork(botId) {
        assert.equal(botId, BOT_ALPHA);
        return { items: botWorkItems };
      },
      async workerShow(dispatchId) {
        return { dispatchId, dispatch: { id: dispatchId, runId: `r_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree() {
        const e = new Error("not found");
        e.code = "not_found";
        throw e;
      },
      async listBotItems(botId, opts) {
        const dispatchId = opts?.link?.slice("dispatch:".length);
        return {
          botId,
          items: botItems.filter((it) => (it.links ?? []).some((l) => l.kind === "dispatch" && l.ref === dispatchId)),
        };
      },
      async sendBotMail(args) {
        mails.push(args);
        return mailOk ? { accepted: true, messageId: "msg_post_restart" } : { accepted: false };
      },
    });
    const alphaSpec = { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true };
    const fleet = {
      name: "reload-fleet",
      host: "host-a",
      mode: "observe",
      transport: "channel",
      auth_mode: "oauth-harness",
      flight_reporting: true,
      host_agent_id: HOST_ID,
      host_key_file: keyFile,
      seats: [alphaSpec],
    };
    const makeSvc = () => createSeatlink({
      config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, flight_alert_escalate_ms: 0, fleets: [fleet] },
      orca: makeOrcaStub(),
      alerter,
      registry: { lookup: () => null },
      state: { flightStore: sharedStore, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
      openChannel: () => Promise.resolve(),
    });

    // Process 1: seed Gen 1, start live flight, settle ctx_r_gen1_retry with failed mail
    const svc1 = makeSvc();
    await svc1.tickFlights({ force: true });
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 1);
    assert.equal(typeof mem.__meta.botEnabledAt[BOT_ALPHA], "number");
    assert.equal(mem.ctx_r_gen1_stale.enrollment_gen, 1);
    assert.ok(mem.ctx_r_gen1_live.flight_id);

    workers[1] = { dispatchId: "ctx_r_gen1_retry", state: "succeeded", host: "local" };
    await svc1.tickFlights({ force: true });
    assert.equal(mem.ctx_r_gen1_retry.skipped, "settled_without_flight");
    assert.equal(mem.ctx_r_gen1_retry.alerts.settled_without_flight.botSentAt, null);
    // Force botNextAt due right now so Process 2 would send it if Gen 1 were not invalidated
    mem.ctx_r_gen1_retry.alerts.settled_without_flight.botNextAt = Date.now() - 1000;
    const mailsAfterGen1 = mails.length;

    // grant_reload removes and re-adds BOT_ALPHA, then Process 1 restarts IMMEDIATELY with ZERO flight ticks!
    await svc1.reloadSeats({ fleet, hostAgentId: HOST_ID, remove: [AGENT_ALPHA], add: [alphaSpec] });
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "reloadSeats must durably bump botEnrollmentGen immediately");
    assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], undefined, "reloadSeats must durably clear botEnabledAt immediately");
    assert.equal(mem.__meta.botEnrollmentAgent[BOT_ALPHA], undefined, "reloadSeats must durably clear botEnrollmentAgent immediately");
    await svc1.stop();

    // Process 2 starts against the persisted flights.json right after the reload!
    mailOk = true;
    workers = [
      { dispatchId: "ctx_r_gen1_stale", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_r_gen1_live", state: "succeeded", host: "local" },
      { dispatchId: "ctx_r_during_reload", state: "succeeded", host: "local" },
      { dispatchId: "ctx_r_gen2_new", state: "ready", outcome: "in_progress", host: "local" },
    ];
    botWorkItems.push(
      { dispatchId: "ctx_r_during_reload", startedAt: Date.now() - 1000 },
      { dispatchId: "ctx_r_gen2_new", startedAt: Date.now() },
    );
    botItems.push(
      { number: 99, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_r_gen2_new" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
    );

    const svc2 = makeSvc();
    await svc2.tickFlights({ force: true });
    await svc2.stop();

    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "Process 2 must preserve persisted Gen 2 without resetting or double-bumping");
    assert.equal(typeof mem.__meta.botEnabledAt[BOT_ALPHA], "number", "Process 2 must seed fresh watermark on first tick");
    assert.equal(mem.ctx_r_gen1_stale.skipped, "unmanaged_bot", "Gen-1 unresolved dispatch must be dropped after reload+restart");
    assert.equal(mails.length, mailsAfterGen1, "Gen-1 queued retry mail must NOT fire into Gen 2 after reload+restart");
    assert.equal(mem.ctx_r_gen1_retry.alerts.settled_without_flight.botNextAt, undefined);
    assert.equal(mem.ctx_r_during_reload.skipped, "preexisting_settled", "work settled during reload/restart interval must not alert");
    assert.equal(mem.ctx_r_gen1_live.landed, true, "Gen-1 live flight must still land cleanly");
    assert.ok(mem.ctx_r_gen2_new.flight_id, "new Gen-2 worker must start its flight cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slice 1d #3(b): mid-tick grant_reload enrollment transition survives in-flight tick completion without clobbering or re-seeding", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlink-orca-midtick-reload-"));
  try {
    const keyFile = path.join(dir, "host.jwk");
    fs.writeFileSync(keyFile, JSON.stringify(privateKey.export({ format: "jwk" })), { mode: 0o600 });
    const mupot = makeFakeMupot();
    let mem = {};
    const sharedStore = {
      load: () => structuredClone(mem),
      save: (v) => { mem = structuredClone(v); },
    };
    let releaseBotWork = null;
    let blockAlphaWork = false;
    const workers = [
      { dispatchId: "ctx_mid_beta", state: "ready", outcome: "in_progress", host: "local" },
    ];
    const orca = {
      async listWorkers() { return { workers, complete: true }; },
      async listBotWork(botId) {
        if (botId === BOT_ALPHA && blockAlphaWork) {
          await new Promise((r) => { releaseBotWork = r; });
        }
        return { items: botId === BOT_BETA ? [{ dispatchId: "ctx_mid_beta" }] : [] };
      },
      async workerShow(dispatchId) {
        return { dispatchId, dispatch: { id: dispatchId, runId: `r_${dispatchId}`, creatorDispatchId: null, depth: 1 }, worker: {} };
      },
      async showWorktree() {
        const e = new Error("not found");
        e.code = "not_found";
        throw e;
      },
      async listBotItems(botId, opts) {
        if (botId === BOT_BETA && opts?.link === "dispatch:ctx_mid_beta") {
          return {
            botId,
            items: [{ number: 100, owner: { botId: BOT_BETA }, links: [{ kind: "dispatch", ref: "ctx_mid_beta" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
          };
        }
        return { botId, items: [] };
      },
      async sendBotMail() { return { accepted: true, messageId: "m_mid" }; },
    };
    const alphaSpec = { seat: "alpha", delivery_kind: "bot", bot_id: BOT_ALPHA, mupot_agent_id: AGENT_ALPHA, flight_reporting: true, enabled: true };
    const betaSpec = { seat: "beta", delivery_kind: "bot", bot_id: BOT_BETA, mupot_agent_id: AGENT_BETA, flight_reporting: true, enabled: true };
    const dynamicWakeOnlySpec = { seat: "dyn-wake", delivery_kind: "bot", bot_id: BOT_DYNAMIC, mupot_agent_id: AGENT_DYNAMIC, enabled: true };
    const fleet = {
      name: "reload-fleet",
      host: "host-a",
      mode: "observe",
      transport: "channel",
      auth_mode: "oauth-harness",
      flight_reporting: true,
      host_agent_id: HOST_ID,
      host_key_file: keyFile,
      seats: [alphaSpec, betaSpec],
    };
    const svc = createSeatlink({
      config: { mupot_api_url: API, mupot_tenant: TENANT, flight_source: "orca", stream_watch_ms: 0, fleets: [fleet] },
      orca,
      alerter: { alert: () => true, clear() {} },
      registry: { lookup: () => null },
      state: { flightStore: sharedStore, getCursor: () => 0, setCursor() {}, receipt() {} },
      host: "host-a",
      log: () => {},
      herdrRunning: () => false,
      fetchImpl: mupot.fetchImpl,
      openChannel: () => Promise.resolve(),
    });

    // Tick 1: seed Gen 1 for BOT_ALPHA and BOT_BETA
    await svc.tickFlights({ force: true });
    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 1);
    assert.equal(mem.__meta.botEnrollmentGen[BOT_BETA], 1);

    // Tick 2: suspend mid-tick inside listBotWork(BOT_ALPHA), run reloadSeats remove+re-add for BOT_ALPHA
    // plus dynamic wake-only seat addition, then let the in-flight tick finish (which also saves flights.json for BOT_BETA).
    blockAlphaWork = true;
    const tickPromise = svc.tickFlights({ force: true });
    while (!releaseBotWork) await new Promise((r) => setTimeout(r, 5));

    await svc.reloadSeats({ fleet, hostAgentId: HOST_ID, remove: [AGENT_ALPHA], add: [alphaSpec, dynamicWakeOnlySpec] });
    releaseBotWork();
    await tickPromise;
    await svc.stop();

    assert.equal(mem.__meta.botEnrollmentGen[BOT_ALPHA], 2, "in-flight tick must NOT clobber bumped Gen 2");
    assert.equal(mem.__meta.botEnabledAt[BOT_ALPHA], undefined, "stale in-flight tick must NOT re-seed BOT_ALPHA watermark");
    assert.equal(mem.__meta.botEnrollmentGen[BOT_DYNAMIC], undefined, "dynamic wake-only seat must NEVER be enrolled in flight reporting");
    assert.ok(mem.ctx_mid_beta.flight_id, "other bot's flight still started cleanly during concurrent reload");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 10. Reopened / follow-up lineage, multi-task-URL fallback & already-landed reconciliation ─────

test("resolveDispatchLineage: walks followUpOf/retryOfDispatchId chains, stops on cycle/not_found, rethrows transient errors", async () => {
  const details = {
    ctx_3: { dispatch: { id: "ctx_3", followUpOf: "ctx_2", depth: 1, creatorDispatchId: null } },
    ctx_2: { dispatch: { id: "ctx_2", retryOfDispatchId: "ctx_1", depth: 1, creatorDispatchId: null } },
    ctx_1: { dispatch: { id: "ctx_1", followUpOf: null, depth: 1, creatorDispatchId: null } },
    ctx_cyc_a: { dispatch: { id: "ctx_cyc_a", followUpOf: "ctx_cyc_b" } },
    ctx_cyc_b: { dispatch: { id: "ctx_cyc_b", followUpOf: "ctx_cyc_a" } },
    ctx_pruned_child: { dispatch: { id: "ctx_pruned_child", followUpOf: "ctx_pruned_root" } },
  };
  const workerShow = async (id) => {
    if (id === "ctx_pruned_root") {
      const e = new Error("not found");
      e.code = "not_found";
      throw e;
    }
    if (id === "ctx_boom_root") throw new Error("runtime_unavailable");
    return details[id] ?? { dispatch: { id } };
  };
  assert.deepEqual(await resolveDispatchLineage({ dispatchId: "ctx_3", workerShow }), ["ctx_3", "ctx_2", "ctx_1"]);
  assert.deepEqual(await resolveDispatchLineage({ dispatchId: "ctx_cyc_a", workerShow }), ["ctx_cyc_a", "ctx_cyc_b"]);
  assert.deepEqual(
    await resolveDispatchLineage({ dispatchId: "ctx_pruned_child", workerShow }),
    ["ctx_pruned_child", "ctx_pruned_root"],
    "not_found ancestor stays in lineage for item lookup",
  );
  await assert.rejects(
    () => resolveDispatchLineage({ dispatchId: "ctx_boom", workerDetail: { dispatch: { id: "ctx_boom", followUpOf: "ctx_boom_root" } }, workerShow }),
    /runtime_unavailable/,
  );
});

test("reopened followUpOf dispatch inherits root-linked Orca item and starts flight without missing_item_link alert", async () => {
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_followup", state: "ready", outcome: "in_progress", host: "local", agent: "claude/claude-opus-5-5" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_followup" }] },
    workerDetails: {
      ctx_followup: { dispatchId: "ctx_followup", dispatch: { id: "ctx_followup", runId: "run_1", followUpOf: "ctx_root", creatorDispatchId: null, depth: 1 }, worker: { startOptions: { repo: "example-org/example-repo" } } },
      ctx_root: { dispatchId: "ctx_root", dispatch: { id: "ctx_root", runId: "run_1", followUpOf: null, creatorDispatchId: null, depth: 1 }, worker: { startOptions: { repo: "example-org/example-repo" } } },
    },
    botItems: {
      // Orca keeps link.ref === "ctx_root" and sets latest === "ctx_followup" ("dispatch:ctx_root (now ctx_followup)"),
      // so `--link dispatch:ctx_followup` returns 0 items while `--link dispatch:ctx_root` returns the item.
      [BOT_ALPHA]: [
        {
          number: 201,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_root", latest: "ctx_followup" },
            { kind: "url", ref: `${API}/tasks/${TASK_1}` },
          ],
        },
      ],
    },
  });
  await h.tick();
  await h.tick(65_000);
  assert.equal(h.mupot.calls.length, 1);
  assert.equal(h.mupot.calls[0].crid, "ctx_followup");
  assert.deepEqual(h.mupot.calls[0].p.task_ids, [TASK_1]);
  assert.equal(h.mem().ctx_followup.flight_id, "flt-1");
  assert.deepEqual(h.mails, []);
  assert.deepEqual(h.alerts, []);
});

test("reopened followUpOf dispatch covered by parent live or landed flight avoids duplicate start and settled_without_flight alerts", async () => {
  const baseDetails = {
    ctx_live_child: { dispatchId: "ctx_live_child", dispatch: { id: "ctx_live_child", runId: "run_a", followUpOf: "ctx_live_root", creatorDispatchId: null, depth: 1 }, worker: {} },
    ctx_live_root: { dispatchId: "ctx_live_root", dispatch: { id: "ctx_live_root", runId: "run_a", followUpOf: null, creatorDispatchId: null, depth: 1 }, worker: {} },
    ctx_landed_child: { dispatchId: "ctx_landed_child", dispatch: { id: "ctx_landed_child", runId: "run_b", followUpOf: "ctx_landed_root", creatorDispatchId: null, depth: 1 }, worker: {} },
    ctx_landed_root: { dispatchId: "ctx_landed_root", dispatch: { id: "ctx_landed_root", runId: "run_b", followUpOf: null, creatorDispatchId: null, depth: 1 }, worker: {} },
    ctx_fast_term: { dispatchId: "ctx_fast_term", dispatch: { id: "ctx_fast_term", runId: "run_b", followUpOf: "ctx_landed_root", creatorDispatchId: null, depth: 1, dispatchedAt: 2_000_000 }, worker: {} },
  };
  const h = makeTestHarness({
    initialMem: {
      __meta: { botEnabledAt: { [BOT_ALPHA]: 500_000 }, botEnrollmentGen: { [BOT_ALPHA]: 1 }, botEnrollmentAgent: { [BOT_ALPHA]: AGENT_ALPHA } },
      ctx_live_root: { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, flight_id: "flt-live", landed: false, task_ids: [TASK_1] },
      ctx_landed_root: { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, flight_id: "flt-landed", landed: true, outcome: "succeeded", task_ids: [TASK_2], at: 900_000 },
    },
    workers: [
      { dispatchId: "ctx_live_child", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_landed_child", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_fast_term", state: "succeeded", host: "local", startedAt: 1_000_000 },
    ],
    botWork: {
      [BOT_ALPHA]: [
        { dispatchId: "ctx_live_child", startedAt: 1_000_000 },
        { dispatchId: "ctx_landed_child", startedAt: 1_000_000 },
        { dispatchId: "ctx_fast_term", startedAt: 1_000_000 },
      ],
    },
    workerDetails: baseDetails,
    botItems: {
      [BOT_ALPHA]: [
        { number: 210, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_live_root", latest: "ctx_live_child" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] },
        { number: 211, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_landed_root", latest: "ctx_fast_term" }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
      ],
    },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 0, "must not send duplicate flights/start for tasks already covered in lineage");
  assert.equal(h.mem().ctx_live_child.skipped, "lineage_flight_live");
  assert.equal(h.mem().ctx_live_child.parent_flight_id, "flt-live");
  assert.equal(h.mem().ctx_landed_child.skipped, "lineage_flight_landed");
  assert.equal(h.mem().ctx_landed_child.parent_flight_id, "flt-landed");
  assert.equal(h.mem().ctx_fast_term.skipped, "lineage_flight_landed");
  assert.deepEqual(h.mails, []);
  assert.deepEqual(h.alerts, []);
});

test("reopened followUpOf dispatch flies uncovered new task when parent landed older task, and retries after parent failed land", async () => {
  const h = makeTestHarness({
    initialMem: {
      __meta: { botEnabledAt: { [BOT_ALPHA]: 500_000 }, botEnrollmentGen: { [BOT_ALPHA]: 1 }, botEnrollmentAgent: { [BOT_ALPHA]: AGENT_ALPHA } },
      ctx_parent_ok: { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, flight_id: "flt-ok", landed: true, outcome: "succeeded", task_ids: [TASK_1], at: 900_000 },
      ctx_parent_fail: { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, flight_id: "flt-fail", landed: true, outcome: "failed", task_ids: [TASK_3], at: 900_000 },
    },
    workers: [
      { dispatchId: "ctx_child_new_task", state: "ready", outcome: "in_progress", host: "local" },
      { dispatchId: "ctx_child_retry_fail", state: "ready", outcome: "in_progress", host: "local" },
    ],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_child_new_task" }, { dispatchId: "ctx_child_retry_fail" }] },
    workerDetails: {
      ctx_child_new_task: { dispatchId: "ctx_child_new_task", dispatch: { id: "ctx_child_new_task", runId: "run_1", followUpOf: "ctx_parent_ok", creatorDispatchId: null, depth: 1 }, worker: {} },
      ctx_parent_ok: { dispatchId: "ctx_parent_ok", dispatch: { id: "ctx_parent_ok", runId: "run_1", followUpOf: null, creatorDispatchId: null, depth: 1 }, worker: {} },
      ctx_child_retry_fail: { dispatchId: "ctx_child_retry_fail", dispatch: { id: "ctx_child_retry_fail", runId: "run_2", followUpOf: "ctx_parent_fail", creatorDispatchId: null, depth: 1 }, worker: {} },
      ctx_parent_fail: { dispatchId: "ctx_parent_fail", dispatch: { id: "ctx_parent_fail", runId: "run_2", followUpOf: null, creatorDispatchId: null, depth: 1 }, worker: {} },
    },
    botItems: {
      [BOT_ALPHA]: [
        { number: 220, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_parent_ok" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }, { kind: "url", ref: `${API}/tasks/${TASK_2}` }] },
        { number: 221, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_parent_fail" }, { kind: "url", ref: `${API}/tasks/${TASK_3}` }] },
      ],
    },
  });
  await h.tick();
  const byCrid = new Map(h.mupot.calls.map((c) => [c.crid, c.p.task_ids]));
  assert.deepEqual(byCrid.get("ctx_child_new_task"), [TASK_2], "filters out parent-landed TASK_1 and flies new TASK_2");
  assert.deepEqual(byCrid.get("ctx_child_retry_fail"), [TASK_3], "failed parent flight does not block retry for TASK_3");
  assert.equal(lineageFlightCoverage(h.mem(), ["ctx_child_retry_fail", "ctx_parent_fail"]).ancestors.length, 0);
  assert.deepEqual(h.alerts, []);
});

test("multi-task-URL Orca item: falls through newest/last-linked task URL when older task returns 409 flight_task_already_landed", async () => {
  const landedTasks = new Set([TASK_1]);
  const h = makeTestHarness({
    workers: [{ dispatchId: "ctx_multi_ok", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_multi_ok" }] },
    botItems: {
      [BOT_ALPHA]: [
        {
          number: 230,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_multi_ok" },
            { kind: "url", ref: `${API}/tasks/${TASK_1}` },
            { kind: "url", ref: `${API}/tasks/${TASK_2}` },
          ],
        },
      ],
    },
    mupotOpts: {
      startReply: (p) => (p.task_ids.some((t) => landedTasks.has(t)) ? [409, { error: "flight_task_already_landed" }] : null),
    },
  });
  await h.tick();
  assert.equal(h.mupot.calls.length, 2, "tries combined [TASK_1, TASK_2], then falls back to newest [TASK_2]");
  assert.deepEqual(h.mupot.calls[0].p.task_ids, [TASK_1, TASK_2]);
  assert.deepEqual(h.mupot.calls[1].p.task_ids, [TASK_2]);
  assert.equal(h.mem().ctx_multi_ok.flight_id, "flt-1");
  assert.deepEqual(h.mem().ctx_multi_ok.task_ids, [TASK_2]);
  assert.deepEqual(h.mails, []);
  assert.deepEqual(h.alerts, []);
});

test("multi-task-URL Orca item: falls through reverse order across 3 links and fails cleanly only when all are already landed", async () => {
  // Case A: newest (TASK_3) and middle (TASK_2) are landed, oldest (TASK_1) is open -> succeeds on TASK_1.
  const landedA = new Set([TASK_2, TASK_3]);
  const hA = makeTestHarness({
    workers: [{ dispatchId: "ctx_multi_3", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_multi_3" }] },
    botItems: {
      [BOT_ALPHA]: [
        {
          number: 231,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_multi_3" },
            { kind: "url", ref: `${API}/tasks/${TASK_1}` },
            { kind: "url", ref: `${API}/tasks/${TASK_2}` },
            { kind: "url", ref: `${API}/tasks/${TASK_3}` },
          ],
        },
      ],
    },
    mupotOpts: {
      startReply: (p) => (p.task_ids.some((t) => landedA.has(t)) ? [409, { error: "flight_task_already_landed" }] : null),
    },
  });
  await hA.tick();
  assert.deepEqual(
    hA.mupot.calls.map((c) => c.p.task_ids),
    [[TASK_1, TASK_2, TASK_3], [TASK_3], [TASK_2], [TASK_1]],
    "tries newest-first in reverse link order until open task succeeds",
  );
  assert.equal(hA.mem().ctx_multi_3.flight_id, "flt-1");
  assert.deepEqual(hA.mem().ctx_multi_3.task_ids, [TASK_1]);
  assert.deepEqual(hA.alerts, []);

  // Case B: ALL linked task URLs are already landed -> fails cleanly with flight_start_refused once.
  const hAll = makeTestHarness({
    workers: [{ dispatchId: "ctx_multi_all_landed", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_multi_all_landed" }] },
    botItems: {
      [BOT_ALPHA]: [
        {
          number: 232,
          owner: { botId: BOT_ALPHA },
          links: [
            { kind: "dispatch", ref: "ctx_multi_all_landed" },
            { kind: "url", ref: `${API}/tasks/${TASK_1}` },
            { kind: "url", ref: `${API}/tasks/${TASK_2}` },
          ],
        },
      ],
    },
    mupotOpts: {
      startReply: () => [409, { error: "flight_task_already_landed" }],
    },
  });
  await hAll.tick();
  await hAll.tick(600_000);
  assert.deepEqual(
    hAll.mupot.calls.map((c) => c.p.task_ids),
    [[TASK_1, TASK_2], [TASK_2], [TASK_1]],
  );
  assert.equal(hAll.mem().ctx_multi_all_landed.skipped, "refused:flight_task_already_landed");
  assert.equal(hAll.alerts.length, 1);
  assert.equal(hAll.alerts[0].key, "flights:flight_start_refused:ctx_multi_all_landed");
});

test("already-landed reconciliation: 409 flight_not_live with flight_status=landed reconciles cleanly; failed/cancelled/unknown still alert", async () => {
  // 1. 409 flight_not_live + flight_status: "landed" -> reconciles cleanly, ZERO alert, ZERO error
  const hLanded = makeTestHarness({
    workers: [{ dispatchId: "ctx_already_landed", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_already_landed" }] },
    botItems: {
      [BOT_ALPHA]: [{ number: 240, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_already_landed" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
    },
    mupotOpts: {
      landReply: () => [409, { error: "flight_not_live", flight_status: "landed" }],
    },
  });
  await hLanded.tick();
  hLanded.state.workers = [{ dispatchId: "ctx_already_landed", state: "succeeded", host: "local" }];
  const resLanded = await hLanded.tick();
  assert.equal(resLanded.errors, 0);
  assert.equal(hLanded.mem().ctx_already_landed.landed, true);
  assert.equal(hLanded.mem().ctx_already_landed.settled, "landed");
  assert.deepEqual(hLanded.mails, []);
  assert.deepEqual(hLanded.alerts, []);
  await hLanded.tick(60_000);
  assert.equal(hLanded.mupot.calls.filter((c) => c.op === "land").length, 1, "already-landed flight is never retried");

  // 2. Pending land retry later receives 409 flight_not_live + flight_status: "landed" -> reconciles cleanly
  let pendingOnce = true;
  const hPending = makeTestHarness({
    workers: [{ dispatchId: "ctx_pend_landed", state: "ready", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_pend_landed" }] },
    botItems: {
      [BOT_ALPHA]: [{ number: 241, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: "ctx_pend_landed" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
    },
    mupotOpts: {
      landReply: () => (pendingOnce ? (pendingOnce = false, [409, { error: "flight_tasks_incomplete" }]) : [409, { error: "flight_not_live", flight_status: "landed" }]),
    },
  });
  await hPending.tick();
  hPending.state.workers = [{ dispatchId: "ctx_pend_landed", state: "succeeded", host: "local" }];
  await hPending.tick();
  assert.equal(hPending.mem().ctx_pend_landed.landed, "pending");
  const resRetry = await hPending.tick(35_000);
  assert.equal(resRetry.errors, 0);
  assert.equal(hPending.mem().ctx_pend_landed.landed, true);
  assert.equal(hPending.mem().ctx_pend_landed.settled, "landed");
  assert.equal(hPending.mem().ctx_pend_landed.nextAt, undefined);
  assert.deepEqual(hPending.alerts, []);

  // 3. 409 flight_not_live with flight_status: "failed", "cancelled", cancelled-landed, or missing -> MUST still alert flight_land_refused
  for (const [label, body] of [
    ["failed", { error: "flight_not_live", flight_status: "failed" }],
    ["cancelled", { error: "flight_not_live", flight_status: "cancelled" }],
    ["landed_cancelled", { error: "flight_not_live", flight_status: "landed", flight_cancelled: true }],
    ["missing_status", { error: "flight_not_live" }],
  ]) {
    const did = `ctx_notlive_${label}`;
    const hRef = makeTestHarness({
      workers: [{ dispatchId: did, state: "ready", outcome: "in_progress", host: "local" }],
      botWork: { [BOT_ALPHA]: [{ dispatchId: did }] },
      botItems: {
        [BOT_ALPHA]: [{ number: 242, owner: { botId: BOT_ALPHA }, links: [{ kind: "dispatch", ref: did }, { kind: "url", ref: `${API}/tasks/${TASK_1}` }] }],
      },
      mupotOpts: { landReply: () => [409, body] },
    });
    await hRef.tick();
    hRef.state.workers = [{ dispatchId: did, state: "succeeded", host: "local" }];
    const r = await hRef.tick();
    assert.equal(r.errors, 1, label);
    assert.equal(hRef.mem()[did].landed, "refused", label);
    assert.equal(hRef.alerts.length, 1, label);
    assert.equal(hRef.alerts[0].key, `flights:flight_land_refused:${did}`, label);
    assert.equal(hRef.mails.length, 1, label);
  }
});

// Follow-up regressions: the covered current task and an older finished link share one item.
function followupHarness({ parent = true, parentState = {}, extra = true, open = false, handback = true, initialMem = null, mail = null, fence = () => true } = {}) {
  return makeTestHarness({
    initialMem: initialMem ?? {
      __meta: { botEnabledAt: { [BOT_ALPHA]: 500_000 }, botEnrollmentGen: { [BOT_ALPHA]: 1 }, botEnrollmentAgent: { [BOT_ALPHA]: AGENT_ALPHA } },
      ...(parent ? { ctx_root: { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, flight_id: "flt-root", task_ids: [TASK_1], handback: { state: "done", tasks: { [TASK_1]: { state: "done", submission_id: "sub-old" } } }, ...parentState } } : {}),
    },
    reporterOpts: { handback, fence }, sendBotMailImpl: mail,
    workers: [{ dispatchId: "ctx_06afcf610f4b", outcome: "in_progress", host: "local" }],
    botWork: { [BOT_ALPHA]: [{ dispatchId: "ctx_06afcf610f4b", startedAt: 1_000_000 }] },
    workerDetails: {
      ctx_06afcf610f4b: { dispatch: { id: "ctx_06afcf610f4b", followUpOf: "ctx_middle", depth: 1 }, worker: {} },
      ctx_middle: { dispatch: { id: "ctx_middle", followUpOf: "ctx_root", depth: 1 }, worker: {} },
    },
    botItems: { [BOT_ALPHA]: [{ number: 300, owner: { botId: BOT_ALPHA }, links: [
      { kind: "dispatch", ref: "ctx_root" }, { kind: "url", ref: `${API}/tasks/${TASK_1}` },
      ...(extra ? [{ kind: "url", ref: `${API}/tasks/${TASK_2}` }] : []),
    ] }] },
    mupotOpts: { startReply: (p) => open && p.task_ids.includes(TASK_2) ? null : [409, { error: "flight_task_already_landed" }] },
  });
}

function historicalCorrections(count = 25) {
  const seed = followupHarness({ extra: false });
  const mem = seed.mem();
  const workers = [];
  for (let i = 0; i < count; i++) {
    const id = `ctx_old_${i}`;
    // Exact 01dd7e7 record shape: no covered_task_ids or observed outcome.
    mem[id] = { bot_id: BOT_ALPHA, agent_id: AGENT_ALPHA, host_agent_id: HOST_ID, skipped: "lineage_flight_live", parent_dispatch_id: "ctx_root", parent_flight_id: "flt-root", at: 999_000 };
    workers.push({ dispatchId: id, host: "local", outcome: "succeeded" });
  }
  return { mem, workers };
}
test("R1 old 01dd7e7 state with 25 corrections then restart then one new round sends one mail", async () => {
  const old = historicalCorrections();
  const h = followupHarness({ extra: false, initialMem: old.mem }); h.state.workers = old.workers;
  await h.tick(); assert.equal(h.mails.length, 0); assert.equal(h.alerts.length, 0);
  const restart = followupHarness({ extra: false, initialMem: h.mem() });
  const fresh = restart.state.workers[0]; restart.state.workers = [...old.workers, fresh];
  await restart.tick(); fresh.outcome = "succeeded"; await restart.tick();
  assert.equal(restart.mails.length, 1);
});
test("R1 first seen already successful is handled without a reminder", async () => {
  const h = followupHarness({ extra: false }); h.state.workers[0].outcome = "succeeded";
  await h.tick(); await h.tick(); assert.equal(h.mails.length, 0);
});
test("R1 existing covered task ids alone are not proof of observing a running round", async () => {
  const old = historicalCorrections();
  for (const r of Object.values(old.mem)) if (r.parent_dispatch_id) r.covered_task_ids = [TASK_1];
  const h = followupHarness({ initialMem: old.mem }); h.state.workers = old.workers;
  await h.tick(); assert.equal(h.mails.length, 0);
});
test("R1 successful observation waits durably for a pending parent receipt after worker disappears", async () => {
  const seed = followupHarness({ extra: false }); await seed.tick();
  const mem = seed.mem();
  mem.ctx_root.handback = { state: "pending", pr_url: "https://github.com/example/repo/pull/1", result: "fixture", tasks: { [TASK_1]: { state: "pending", nextAt: 1e12 } } };
  const h = followupHarness({ extra: false, initialMem: mem }); h.state.workers[0].outcome = "succeeded";
  await h.tick(); assert.equal(h.mails.length, 0);
  assert.ok(h.mem().ctx_06afcf610f4b.alerts.followup_handback_required);
  const saved = h.mem(); saved.ctx_root.handback.state = "done"; saved.ctx_root.handback.tasks[TASK_1].state = "done";
  const restart = followupHarness({ initialMem: saved }); restart.state.workers = [];
  await restart.tick(); assert.equal(restart.mails.length, 1);
});
test("R2 lock lost after mail 10 of 20 replays at most one mail", async () => {
  const old = historicalCorrections(20);
  for (const w of old.workers) old.mem[w.dispatchId].alerts = { followup_handback_required: { botSentAt: null, code: TASK_1 } };
  let live = true;
  const h = followupHarness({ initialMem: old.mem, fence: () => live, mail: async () => { if (h.mails.length === 10) live = false; return { accepted: true, messageId: `msg_${h.mails.length}` }; } });
  h.state.workers = [];
  await h.tick(); assert.equal(h.mails.length, 10);
  const restart = followupHarness({ initialMem: h.mem() }); restart.state.workers = [];
  await restart.tick(); await restart.tick();
  assert.equal(restart.mails.length, 11);
});
test("R3 extra-task flight preserves generation after reenrollment", async () => {
  const seed = followupHarness({ extra: false }); const mem = seed.mem();
  mem.__meta.botEnrollmentGen[BOT_ALPHA] = 2; mem.ctx_root.enrollment_gen = 2;
  const h = followupHarness({ open: true, initialMem: mem }); await h.tick();
  assert.equal(h.mem().ctx_06afcf610f4b.enrollment_gen, 2);
  h.state.workers[0].outcome = "succeeded"; await h.tick();
  assert.equal(h.mails.filter(m => m.body.includes("task_submit_result")).length, 1);
});
test("R4 idle pass over 300 finished follow-ups writes nothing", async () => {
  const old = historicalCorrections(300);
  for (const w of old.workers) { const r = old.mem[w.dispatchId]; r.outcome = "succeeded"; r.covered_task_ids = [TASK_1]; r.alerts = { followup_handback_required: { botSentAt: 999_000, code: TASK_1 } }; }
  const h = followupHarness({ initialMem: old.mem }); h.state.workers = old.workers;
  await h.tick(); let writes = 0; const save = h.store.save; h.store.save = v => { writes++; save(v); };
  await h.tick(); assert.equal(writes, 0);
});
test("R5 reminder mail retries never raise an operator alert", async () => {
  const h = followupHarness({ extra: false, mail: async () => ({ accepted: false }) });
  await h.tick(); h.state.workers[0].outcome = "succeeded";
  for (let i = 0; i < 6; i++) { h.advance(1_000_000); await h.tick(); }
  assert.equal(h.mails.length, MAX_BOT_MAIL_RETRIES); assert.equal(h.alerts.length, 0);
});
for (const when of ["creation", "send"]) test(`R6 landed parent suppresses reminder at ${when}`, async () => {
  const h = followupHarness({ extra: false }); await h.tick();
  const mem = h.mem(); mem.ctx_root.landed = true;
  if (when === "send") mem.ctx_06afcf610f4b.alerts = { followup_handback_required: { botSentAt: null, code: TASK_1 } };
  const restart = followupHarness({ initialMem: mem, extra: false }); restart.state.workers[0].outcome = "succeeded";
  await restart.tick(); assert.equal(restart.mails.length, 0); assert.equal(restart.alerts.length, 0);
});
for (const state of [{ bot_id: BOT_BETA }, { agent_id: AGENT_BETA }, { host_agent_id: "foreign-host" }, { enrollment_gen: 9 }, { outcome: "failed", landed: false }, { landed: "failed" }, { landed: "refused" }]) test(`R7 mixed coverage rejects foreign or stale ancestor ${JSON.stringify(state)}`, async () => {
  const h = followupHarness({ parentState: state }); const out = await h.tick();
  assert.match(h.mem().ctx_06afcf610f4b.skipped, /^refused:/); assert.equal(out.errors, 1); assert.equal(h.mails.length, 1);
});
test("R9 many covered tasks keep instruction first and at most five ids", async () => {
  const h = followupHarness({ extra: false }); await h.tick();
  const mem = h.mem(); const ids = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  mem.ctx_06afcf610f4b.covered_task_ids = ids;
  mem.ctx_root.handback.tasks = Object.fromEntries(ids.map(t => [t, { state: "done" }]));
  const restart = followupHarness({ initialMem: mem }); restart.state.workers[0].outcome = "succeeded";
  await restart.tick(); const body = restart.mails[0].body;
  assert.ok(body.startsWith("Action: Hand in this correction round with task_submit_result"));
  assert.match(body, /and 20 more/); assert.equal((body.match(/00000000-0000-4000-8000-/g) ?? []).length, 5);
  assert.ok(body.length <= 1500);
});
for (const handback of [true, false]) test(`03:26Z covered task plus finished old task is covered, handback=${handback}`, async () => {
  const h = followupHarness({ handback });
  const out = await h.tick();
  assert.equal(out.errors, 0);
  assert.equal(h.mem().ctx_06afcf610f4b.skipped, "lineage_flight_live");
  assert.equal(h.mails.length, 0);
  assert.equal(h.logs.filter(x => x.includes("already covered")).length, 1);
});
test("follow-up open extra task still obtains its own flight", async () => {
  const h = followupHarness({ open: true }); await h.tick();
  assert.deepEqual(h.mem().ctx_06afcf610f4b.task_ids, [TASK_2]);
  h.state.workers[0].outcome = "succeeded"; await h.tick();
  assert.equal(h.mails.filter(m => m.body.includes("task_submit_result")).length, 1);
});

test("handback off suppresses a previously queued correction reminder", async () => {
  const h = followupHarness({ extra: false }); await h.tick();
  const mem = h.mem();
  mem.ctx_06afcf610f4b.alerts = { followup_handback_required: { botSentAt: null, code: TASK_1 } };
  const restart = followupHarness({ extra: false, handback: false, initialMem: mem });
  restart.state.workers[0].outcome = "succeeded";
  await restart.tick(); assert.equal(restart.mails.length, 0);
});

for (const used of [true, false]) test(`correction reminder requires evidence of a used handback: ${used}`, async () => {
  const h = followupHarness({ extra: false, parentState: { handback: { state: "fallback", tasks: { [TASK_1]: { state: "fallback", reason: used ? "handback_already_used" : "no_pr_url" } } } } });
  await h.tick(); h.state.workers[0].outcome = "succeeded"; await h.tick();
  assert.equal(h.mails.length, used ? 1 : 0);
});
for (const opts of [{ parent: false }, { parentState: { skipped: "held" } }, { parentState: { landed: true, outcome: "succeeded" } }]) test(`finished links still refuse without live coverage ${JSON.stringify(opts)}`, async () => {
  const h = followupHarness(opts); await h.tick();
  assert.match(h.mem().ctx_06afcf610f4b.skipped, /^refused:/);
  assert.equal(h.mails.length, 1);
});
for (const handback of [true, false]) test(`covered successful correction reminder survives restart, handback=${handback}`, async () => {
  const h = followupHarness({ extra: false, handback }); await h.tick();
  const next = followupHarness({ extra: false, handback, initialMem: h.mem() });
  next.state.workers[0].outcome = "succeeded";
  await next.tick(); await next.tick();
  assert.equal(next.mails.length, handback ? 1 : 0);
  if (handback) {
    assert.match(next.mails[0].body, /ctx_06afcf610f4b/);
    assert.match(next.mails[0].body, new RegExp(TASK_1));
    assert.match(next.mails[0].body, /task_submit_result/);
  }
});

for (const boundary of ["before_send", "after_send"]) test(`correction reminder crash ${boundary} replays at least once then stops`, async () => {
  const h = followupHarness({ extra: false }); await h.tick();
  h.state.workers[0].outcome = "succeeded";
  const save = h.store.save;
  h.store.save = (v) => {
    const intent = v.ctx_06afcf610f4b?.alerts?.followup_handback_required;
    if (boundary === "before_send" && intent) { save(v); throw new Error("simulated crash before mail"); }
    if (boundary === "after_send" && h.mails.length) throw new Error("simulated crash after mail");
    save(v);
  };
  await h.tick();
  assert.equal(h.mails.length, boundary === "before_send" ? 0 : 1);
  const restart = followupHarness({ extra: false, initialMem: h.mem() });
  restart.state.workers = []; // the durable intent survives even when the worker is no longer listed
  await restart.tick(); await restart.tick();
  assert.equal(restart.mails.length, 1);
  if (boundary === "after_send") assert.equal(restart.mails[0].body, h.mails[0].body);
  const again = followupHarness({ extra: false, initialMem: restart.mem() });
  again.state.workers[0].outcome = "succeeded";
  await again.tick(); assert.equal(again.mails.length, 0);
});
