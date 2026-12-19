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
  normalizeFlightSource,
  clampMissingGrace,
  clampAlertEscalate,
  clampRetryAlert,
  clampOrcaReadAlert,
  FAILED_GRACE_MS,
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
    // Credentials, fragments, extra path segments, backslashes, non-url kinds — MUST be rejected
    { kind: "url", ref: `https://user:pass@mupot.example.com/tasks/${TASK_3}` },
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
