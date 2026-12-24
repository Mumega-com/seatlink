// Wake receipt, correction 2: who may start a test, the limit for the whole process, a fresh look for
// a terminal seat, the wiring through createSeatlink, the orca command lines, and the small timings.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Seat } from "../lib/seat.mjs";
import { BotSeat } from "../lib/bot-seat.mjs";
import { toHint } from "../lib/hints.mjs";
import { postWakeReceipt, makeWakeReceipter, makeReceiptBudget, REQUEST_MS, TOTAL_MS, CLAIMED_MAX, LIMIT_MAX, LIMIT_WINDOW_MS, STOP_WAIT_MS } from "../lib/wake-receipt.mjs";
import { createSeatlink } from "../lib/service.mjs";
import { makeOrca } from "../lib/orca.mjs";
import { userAgent } from "../lib/user-agent.mjs";

const KEY = crypto.generateKeyPairSync("ed25519").privateKey;
const HOST = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const AGENT2 = "33333333-3333-4333-8333-333333333333";
const AGENT3 = "44444444-4444-4444-8444-444444444444";
const BOT = "5eed0006-0000-4000-8000-000000000006";
const proofN = (n) => "wprf_" + n.toString(16).padStart(32, "0");
const ordinary = (seq, extra = {}) => toHint({ id: `msg-${seq}`, seq, from_agent: "alpha", kind: "message", request_id: `req-${seq}`, ...extra });
const testHint = (seq, n = seq) => ordinary(seq, { from_agent: "mupot-onboarding", request_id: `wake-proof:${proofN(n)}` });
const forged = (seq, n = seq) => ordinary(seq, { request_id: `wake-proof:${proofN(n)}` }); // a sender chose this request id
const json = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function recorder(answer = () => json(200)) {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return answer(calls.length); } };
}
const receipter = (f, extra = {}) => makeWakeReceipter({ api: "https://pot.example", tenant: "acme-pot", identity: () => ({ hostAgentId: HOST, key: KEY }), fetchImpl: f.fetchImpl, sleep: async () => {}, ...extra });
const post = (fetchImpl, extra = {}) => postWakeReceipt({ api: "https://pot.example", tenant: "acme-pot", hostAgentId: HOST, agentId: AGENT, key: KEY, proofId: proofN(1), messageId: "m1", seq: 1, fetchImpl, sleep: async () => {}, ...extra });

function terminal({ statuses = [true], receipterOpts = {}, answer } = {}) {
  const logs = [], calls = [], cursors = {};
  const f = recorder(answer);
  const orca = {
    async sendPrompt(h, text) { calls.push("send"); return { accepted: true }; },
    async isIdle() { calls.push("idle"); const v = statuses.length > 1 ? statuses.shift() : statuses[0]; if (v instanceof Error) throw v; return v; },
  };
  const wake = receipter(f, receipterOpts);
  const seat = new Seat({
    spec: { seat: "term-seat", mupot_agent_id: AGENT }, fleet: "f", live: true, orca,
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), rebind: async () => null },
    receipt: () => {}, setCursor: (a, s) => (cursors[a] = s), log: (l) => logs.push(l), wake,
  });
  return { seat, calls, logs, cursors, f, wake, go: async (status, ...h) => { seat.onStatus(status); seat.onHints(h); await seat.chain; await wake.drain(); } };
}

function bot({ chatsReply, receipterOpts = {} } = {}) {
  const logs = [], orcaCalls = [];
  const f = recorder();
  const orca = {
    async sendMail() { orcaCalls.push("sendMail"); return { accepted: true, verified: true, messageId: "msg_1", requestId: "r", runId: "run_1", toHandle: "run:run_1" }; },
    async botChats() { orcaCalls.push("botChats"); return [{ id: "chat-home", home: true, homeOf: "owner", closed: false }]; },
    async agentShow(id) { orcaCalls.push("agentShow"); return { orcaSessionId: id, kind: "chat", places: [{ orcaSessionId: id, kind: "chat", state: "done" }] }; },
    async inboxRows() { orcaCalls.push("inboxRows"); return { messages: [{ id: "msg_1", to: "run:run_1", handled: true }] }; },
    async runShow(id) { orcaCalls.push("runShow"); return { id, consumer_generation: 1, coordinator_handle: null, created_at: "2026-01-01T10:00:00Z", updated_at: "2026-01-01T10:00:00Z" }; },
  };
  const wake = receipter(f, receipterOpts);
  const seat = new BotSeat({
    spec: { seat: "helper", mupot_agent_id: AGENT, delivery_kind: "bot", bot_id: BOT, inbox_mode: "attached" },
    fleet: "f", live: true, orca, registry: { lookup: () => null },
    receipt: () => {}, setCursor: () => {}, log: (l) => logs.push(l), wake, wakeLookMs: 200,
  });
  return { seat, logs, orcaCalls, f, wake, go: async (...h) => { seat.onHints(h); await seat.chain; await wake.drain(); } };
}

// ---- 1a: only mupot's own sender starts a test ------------------------------------------------

test("a hint with the right request id from anyone else is ordinary mail: no look, no request, no log line (terminal and bot)", async () => {
  const t = terminal();
  await t.go("done", forged(1), ordinary(2));
  assert.equal(t.f.calls.length, 0);
  assert.deepEqual(t.calls, ["send"], "no extra probe either");
  assert.ok(!t.logs.some((l) => /wake test/.test(l)));
  const b = bot();
  await b.go(forged(1));
  assert.equal(b.f.calls.length, 0);
  assert.deepEqual(b.orcaCalls, ["sendMail"], "no look at the chat");
  assert.ok(!b.logs.some((l) => /wake test/.test(l)));
  const ok = bot();
  await ok.go(testHint(1));
  assert.equal(ok.f.calls.length, 1);
});

// ---- 1b: the limit ----------------------------------------------------------------------------

test("budget: 15 in 10 minutes, the window moves, one 'first' per run of refusals", () => {
  assert.equal(LIMIT_MAX, 15);
  assert.equal(LIMIT_WINDOW_MS, 600_000);
  let now = 0;
  const b = makeReceiptBudget({ now: () => now });
  for (let i = 0; i < 15; i++) assert.equal(b.take(), "ok");
  assert.deepEqual([b.take(), b.take(), b.take()], ["first", "over", "over"]);
  now = LIMIT_WINDOW_MS - 1;
  assert.equal(b.take(), "over");
  now = LIMIT_WINDOW_MS;
  assert.equal(b.take(), "ok");
});

test("the 16th test inside the window sends no request and gives one log line", async () => {
  const f = recorder();
  const logs = [];
  const r = receipter(f);
  const tests = Array.from({ length: 17 }, (_, n) => ({ proofId: proofN(n + 1), messageId: `m${n}`, seq: n + 1 }));
  await r.confirm({ seat: "s", agentId: AGENT, tests, idle: true, log: (l) => logs.push(l) });
  assert.equal(f.calls.length, 15);
  assert.equal(logs.filter((l) => /wake test confirmed/.test(l)).length, 15);
  assert.equal(logs.filter((l) => /not confirmed/.test(l)).length, 1, logs.join("\n"));
});

test("a repeat that reaches the limit counts, sends nothing and gives the limit line", async () => {
  const logs = [];
  const f = recorder(() => json(503));
  const r = receipter(f, { budget: makeReceiptBudget({ max: 1 }) });
  await r.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: proofN(1), messageId: "m", seq: 1 }], idle: true, log: (l) => logs.push(l) });
  assert.equal(f.calls.length, 1, "the repeat was cut by the limit");
  assert.deepEqual(logs, ["s: wake test not confirmed: too many confirmations from this computer just now"]);
  // and repeats take places: 503 then ok uses two
  const g = recorder((n) => (n % 2 ? json(503) : json(200)));
  const r2 = receipter(g, { budget: makeReceiptBudget({ max: 4 }) });
  await r2.confirm({ seat: "s", agentId: AGENT, tests: [1, 2, 3].map((n) => ({ proofId: proofN(n), messageId: "m", seq: n })), idle: true, log: () => {} });
  assert.equal(g.calls.length, 4);
});

test("without the new rule a limit-free receipter would send all: the limit is the budget object, shared when given", async () => {
  const budget = makeReceiptBudget({ max: 5 });
  const f = recorder();
  const a = receipter(f, { budget }), b = receipter(f, { budget });
  const mk = (from) => Array.from({ length: 3 }, (_, i) => ({ proofId: proofN(from + i), messageId: "m", seq: 1 }));
  await a.confirm({ seat: "a", agentId: AGENT, tests: mk(10), idle: true, log: () => {} });
  await b.confirm({ seat: "b", agentId: AGENT2, tests: mk(20), idle: true, log: () => {} });
  assert.equal(f.calls.length, 5);
});

// ---- 1c: the used ids are bounded -------------------------------------------------------------

test("the set of used proof ids keeps the newest 200", async () => {
  const f = recorder();
  const r = receipter(f, { budget: makeReceiptBudget({ max: 10_000 }) });
  for (let n = 1; n <= CLAIMED_MAX + 50; n++) await r.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: proofN(n), messageId: "m", seq: 1 }], idle: true, log: () => {} });
  assert.equal(r.claimed.size, CLAIMED_MAX);
  assert.ok(!r.claimed.has(proofN(1)) && r.claimed.has(proofN(CLAIMED_MAX + 50)));
});

// ---- 2: a terminal seat never confirms a wake test --------------------------------------------

test("terminal seat through createSeatlink: a test hint changes nothing about the notice, makes no probe more than the base, no request, and one log line", async () => {
  for (const [status, expected] of [["done", ["send"]], [null, ["idle", "send"]]]) {
    const w = wiring();
    const term = w.svc.seats.get("term");
    assert.ok(term instanceof Seat && !term.wake, "a terminal seat has no receipter");
    if (status) term.onStatus(status);
    term.onHints([ordinary(1), testHint(2)]);
    await w.drain();
    assert.deepEqual(w.sent.filter((x) => x !== "mail"), ["prompt"], "the notice goes out once");
    assert.deepEqual(w.probes, expected.filter((x) => x === "idle"), "exactly the probes the base makes");
    assert.equal(w.f.calls.length, 0, "no request");
    const lines = w.logs.filter((l) => /wake test/.test(l));
    assert.deepEqual(lines, ["term: wake test not confirmed: only Orca bots can be confirmed, this agent runs in a terminal"]);
    assert.ok(!w.logs.some((l) => l.includes(proofN(2)) || l.includes("wake-proof")));
  }
  // an ordinary batch, or a forged one, logs nothing
  const w = wiring();
  const term = w.svc.seats.get("term");
  term.onStatus("done");
  term.onHints([ordinary(1), forged(2)]);
  await w.drain();
  assert.equal(w.logs.filter((l) => /wake test/.test(l)).length, 0);
  // the hinted record never holds the id
  const recs = [];
  const w2 = wiring({ receipt: (k, x) => recs.push({ k, ...x }) });
  w2.svc.seats.get("term").onHints([testHint(3), forged(4)]);
  await w2.drain();
  assert.ok(!JSON.stringify(recs).includes(proofN(3)) && !JSON.stringify(recs).includes(proofN(4)));
  assert.deepEqual(recs.filter((r) => r.k === "hinted").map((r) => r.request_id), ["wake-proof", "wake-proof"]);
});

test("a log line that throws never disturbs the terminal notice", async () => {
  const w = wiring({ log: (l) => { if (/wake test/.test(l)) throw new Error("boom"); } });
  const term = w.svc.seats.get("term");
  term.onStatus("done");
  term.onHints([testHint(1)]);
  await w.drain();
  assert.deepEqual(w.sent, ["prompt"]);
});

// ---- 3: the wiring through createSeatlink -----------------------------------------------------

function wiring({ mode = "live", receipt = () => {}, log = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wake-wiring-"));
  const keyFile = path.join(dir, "host-key.jwk");
  fs.writeFileSync(keyFile, JSON.stringify(KEY.export({ format: "jwk" })), { mode: 0o600 });
  const f = recorder();
  const logs = [], sent = [], probes = [];
  const orca = {
    async sendPrompt() { sent.push("prompt"); return { accepted: true }; },
    async isIdle() { probes.push("idle"); return true; },
    async sendMail() { sent.push("mail"); return { accepted: true, verified: true, messageId: "msg_1", requestId: "r", runId: "run_1", toHandle: "run:run_1" }; },
    async botChats() { return [{ id: "chat-home", home: true, homeOf: "owner", closed: false }]; },
    async agentShow(id) { return { orcaSessionId: id, kind: "chat", places: [{ orcaSessionId: id, kind: "chat", state: "done" }] }; },
    async inboxRows() { return { messages: [{ id: "msg_1", to: "run:run_1", handled: true }] }; },
    async runShow(id) { return { id, consumer_generation: 1, coordinator_handle: null, created_at: "2026-01-01T10:00:00Z", updated_at: "2026-01-01T10:00:00Z" }; },
  };
  const config = {
    mupot_api_url: "https://pot.example", mupot_tenant: "acme-pot",
    fleets: [{ name: "f", host: "box", mode, transport: "channel", auth_mode: "oauth-harness", host_agent_id: HOST, host_key_file: keyFile,
      seats: [
        { seat: "term", harness: "claude", mupot_agent_id: AGENT },
        { seat: "helper", harness: "claude", mupot_agent_id: AGENT2, delivery_kind: "bot", bot_id: BOT, bot_name: "helper", inbox_mode: "attached" },
        { seat: "helper2", harness: "claude", mupot_agent_id: AGENT3, delivery_kind: "mail", mail_to: "orca_session_id:chat-two", inbox_mode: "attached" },
      ] }],
  };
  const svc = createSeatlink({
    config, orca, log: (l) => { logs.push(l); log(l); }, host: "box", fetchImpl: f.fetchImpl,
    state: { getCursor: () => 0, setCursor() {}, receipt },
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), rebind: async () => null, seatForPane: () => null },
    herdrRunning: () => false, alerter: { alert() {}, clear() {} },
  });
  const drain = async () => { for (const s of svc.seats.values()) { await s.chain; await s.wake?.drain(); } };
  return { svc, f, logs, sent, probes, drain, dir };
}

test("wiring: a bot seat and a mail seat send to the configured address with tenant, host id and User-Agent", async () => {
  const w = wiring();
  const mail = w.svc.seats.get("helper2"), helper = w.svc.seats.get("helper");
  assert.ok(mail instanceof BotSeat && helper instanceof BotSeat);
  mail.onHints([testHint(1)]);
  helper.onHints([testHint(2)]);
  await w.drain();
  assert.equal(w.f.calls.length, 2);
  for (const c of w.f.calls) {
    assert.equal(c.url, "https://pot.example/api/fleet/events/wake-receipt");
    assert.equal(c.init.headers["User-Agent"], userAgent());
    assert.equal(c.body.host_agent_id, HOST);
    assert.equal(c.body.idle, true);
    // the tenant is in the signed bytes: verify with the public key
    const bytes = Buffer.from(["seat-events-wake-receipt:v1", "acme-pot", HOST, c.body.agent_id, c.body.proof_id, c.body.message_id, String(c.body.seq), "idle", String(c.body.ts), c.body.nonce].join("\n"));
    assert.ok(crypto.verify(null, bytes, crypto.createPublicKey(KEY), Buffer.from(c.body.sig, "base64url")));
  }
  assert.deepEqual(w.f.calls.map((c) => c.body.agent_id).sort(), [AGENT3, AGENT2].sort());
});

test("wiring: one set of used ids and one limit for the whole process, not per seat", async () => {
  const w = wiring();
  const mail = w.svc.seats.get("helper2"), helper = w.svc.seats.get("helper");
  assert.equal(mail.wake.claimed, helper.wake.claimed);
  assert.equal(mail.wake.budget, helper.wake.budget);
  // the same test id on two seats: one request
  helper.onHints([testHint(1, 7)]);
  await w.drain();
  mail.onHints([testHint(2, 7)]);
  await w.drain();
  assert.equal(w.f.calls.length, 1);
  // fourteen different ones make fifteen; the sixteenth is not sent, and says so once
  for (let i = 0; i < 15; i++) {
    (i % 2 ? mail : helper).lastNoticeAt = null;
    (i % 2 ? mail : helper).onHints([testHint(10 + i, 100 + i)]);
    await w.drain();
  }
  assert.equal(w.f.calls.length, 15);
  assert.equal(w.logs.filter((l) => /too many confirmations/.test(l)).length, 1);
});

test("wiring: a seat in observe mode sends nothing", async () => {
  const w = wiring({ mode: "observe" });
  for (const s of w.svc.seats.values()) assert.ok(!s.wake, "no receipter at all");
  w.svc.seats.get("term").onStatus("done");
  w.svc.seats.get("term").onHints([testHint(1)]);
  w.svc.seats.get("helper").onHints([testHint(2)]);
  await w.drain();
  assert.equal(w.f.calls.length, 0);
  assert.deepEqual(w.sent, []);
});

test("wiring: stop() waits up to 2 seconds for a receipt on its way", async () => {
  assert.equal(STOP_WAIT_MS, 2000);
  const w = wiring();
  let release;
  const gate = new Promise((r) => (release = r));
  const calls = [];
  const term = w.svc.seats.get("helper");
  term.wake = receipter({ fetchImpl: async (u, i) => { calls.push(1); await gate; return json(200); } });
  term.onHints([testHint(1)]);
  await term.chain;
  await new Promise((r) => setImmediate(r));
  let stopped = false;
  const p = w.svc.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(stopped, false, "waits for the receipt");
  release();
  await p;
  assert.equal(calls.length, 1);
  assert.equal(stopped, true);
});

// ---- orca wrapper: command lines, environment, time limit -------------------------------------

test("orca: botChats and agentShow run the exact command lines, anonymous, with their time limit", async () => {
  const seen = [];
  const exec = (cli, args, opts, cb) => { seen.push({ cli, args, opts }); cb(null, JSON.stringify({ ok: true, result: args[0] === "agent" ? { orcaSessionId: "c1", places: [] } : { chats: [] } })); };
  const saved = { ...process.env };
  Object.assign(process.env, { ORCA_TERMINAL_HANDLE: "h", ORCA_AGENT_SESSION_ID: "s", ORCA_PANE_KEY: "p", CODEX_THREAD_ID: "t", ORCA_USER_DATA_PATH: "/keep" });
  try {
    const o = makeOrca({ cli: "orca", exec });
    await o.botChats("bot-1");
    await o.agentShow("chat-1");
    await o.botChats("bot-1", 1234);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.deepEqual(seen[0].args, ["bot", "chats", "--bot", "bot-1", "--json"]);
  assert.deepEqual(seen[1].args, ["agent", "show", "chat-1", "--json"]);
  assert.equal(seen[0].opts.timeout, 5000);
  assert.equal(seen[1].opts.timeout, 5000);
  assert.equal(seen[2].opts.timeout, 1234);
  for (const s of seen) {
    assert.equal(s.opts.cwd, "/");
    assert.equal(s.cli, "orca");
    for (const k of Object.keys(s.opts.env)) assert.ok(!/^ORCA_(TERMINAL_HANDLE|PANE_KEY|AGENT_SESSION_ID)$|^CODEX_THREAD_ID$/.test(k), k);
    assert.equal(s.opts.env.ORCA_USER_DATA_PATH, "/keep");
  }
});

// ---- small points: 409, request limit, time budget, host key, no waiting ----------------------

test("409 hint_not_delivered is tried once more after one second; another 409 detail is final", async () => {
  const sleeps = [];
  const f = recorder((n) => (n === 1 ? json(409, { detail: "hint_not_delivered" }) : json(200)));
  assert.deepEqual(await post(f.fetchImpl, { sleep: async (ms) => sleeps.push(ms) }), { ok: true });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(sleeps, [1000]);
  assert.notEqual(f.calls[0].body.nonce, f.calls[1].body.nonce);
  const g = recorder(() => json(409, { detail: "hint_not_delivered" }));
  assert.deepEqual(await post(g.fetchImpl), { ok: false, reason: "refused", status: 409 });
  assert.equal(g.calls.length, 2, "only once more");
  const h = recorder(() => json(409, { detail: "wrong_agent" }));
  await post(h.fetchImpl);
  assert.equal(h.calls.length, 1);
});

test("one request takes at most 8 seconds, and never more than what is left of the 20", async () => {
  assert.equal(REQUEST_MS, 8000);
  assert.equal(TOTAL_MS, 20000);
  const asked = [];
  let now = 0;
  const f = recorder(() => json(503));
  await post(f.fetchImpl, { signalFor: (ms) => (asked.push(ms), new AbortController().signal), nowMs: () => now, sleep: async () => { now += 1000; } });
  assert.deepEqual(asked, [8000, 8000]);
  // 15 seconds gone before the second try: only 5 are left for it
  asked.length = 0;
  now = 0;
  const g = recorder((n) => { now += n === 1 ? 14_500 : 0; return json(503); });
  await post(g.fetchImpl, { signalFor: (ms) => (asked.push(ms), new AbortController().signal), nowMs: () => now, sleep: async () => { now += 1000; } });
  assert.deepEqual(asked, [8000, 4500]);
});

test("a real hanging request is cut off at the limit and the second try follows", async () => {
  let n = 0;
  const fetchImpl = (u, init) => (++n === 1 ? new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) : Promise.resolve(json(200)));
  const keep = setInterval(() => {}, 1000); // AbortSignal.timeout does not keep the process alive
  try {
    assert.deepEqual(await post(fetchImpl, { requestMs: 30 }), { ok: true });
  } finally {
    clearInterval(keep);
  }
  assert.equal(n, 2);
});

test("no repeat when the time left after a failure is not more than the pause", async () => {
  let now = 0, slept = 0;
  const f = recorder(() => { now += 19_200; return json(503); });
  const out = await post(f.fetchImpl, { nowMs: () => now, sleep: async () => { slept++; } });
  assert.equal(f.calls.length, 1);
  assert.equal(slept, 0);
  assert.equal(out.ok, false);
});

test("no host key: no request, one line with the reason", async () => {
  for (const identity of [() => ({ hostAgentId: HOST, key: null }), () => null]) {
    const f = recorder();
    const logs = [];
    const r = receipter(f, { identity });
    await r.confirm({ seat: "s", agentId: AGENT, tests: [{ proofId: proofN(1), messageId: "m", seq: 1 }], idle: true, log: (l) => logs.push(l) });
    assert.equal(f.calls.length, 0);
    assert.deepEqual(logs, ["s: wake test not confirmed: the host key could not be read"]);
  }
});

test("the seat does not wait for the receipt: a request that never answers leaves the notice, the cursor and the chain done", async () => {
  const b = bot();
  const g = recorder(() => new Promise(() => {}));
  b.wake = b.seat.wake = receipter(g);
  b.seat.onHints([testHint(1)]);
  assert.equal(await Promise.race([b.seat.chain.then(() => "chain"), new Promise((r) => setTimeout(() => r("waited"), 500))]), "chain");
  for (let i = 0; i < 50 && !g.calls.length; i++) await new Promise((r) => setTimeout(r, 10)); // the proof that the same chat took the notice runs first, on its own
  assert.equal(g.calls.length, 1, "the request was started and is still out");
});
