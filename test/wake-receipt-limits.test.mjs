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
    async sendMail() { orcaCalls.push("sendMail"); return { accepted: true, verified: true, messageId: "m", requestId: "r" }; },
    async botChats() { orcaCalls.push("botChats"); return [{ id: "chat-home", home: true, homeOf: "owner" }]; },
    async agentShow(id) { orcaCalls.push("agentShow"); return { orcaSessionId: id, places: [{ orcaSessionId: id, state: "done" }] }; },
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

test("budget: 5 in 10 minutes, the window moves, one 'first' per run of refusals", () => {
  assert.equal(LIMIT_MAX, 5);
  assert.equal(LIMIT_WINDOW_MS, 600_000);
  let now = 0;
  const b = makeReceiptBudget({ now: () => now });
  for (let i = 0; i < 5; i++) assert.equal(b.take(), "ok");
  assert.deepEqual([b.take(), b.take(), b.take()], ["first", "over", "over"]);
  now = LIMIT_WINDOW_MS - 1;
  assert.equal(b.take(), "over");
  now = LIMIT_WINDOW_MS;
  assert.equal(b.take(), "ok");
});

test("the 6th test inside the window sends no request and gives one log line; the repeat of a failed request counts", async () => {
  const f = recorder();
  const logs = [];
  const r = receipter(f);
  const tests = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ proofId: proofN(n), messageId: `m${n}`, seq: n }));
  await r.confirm({ seat: "s", agentId: AGENT, tests, idle: true, log: (l) => logs.push(l) });
  assert.equal(f.calls.length, 5);
  assert.equal(logs.filter((l) => /wake test confirmed/.test(l)).length, 5);
  assert.equal(logs.filter((l) => /not confirmed/.test(l)).length, 1, logs.join("\n"));
  // repeats are included: 503 then ok uses two places
  const g = recorder((n) => (n % 2 ? json(503) : json(200)));
  const r2 = receipter(g);
  await r2.confirm({ seat: "s", agentId: AGENT, tests: tests.slice(0, 4), idle: true, log: () => {} });
  assert.equal(g.calls.length, 5, "2 + 2 requests, then the fifth is the first repeat of the third test; the rest is cut");
});

test("without the new rule a limit-free receipter would send all: the limit is the budget object, shared when given", async () => {
  const budget = makeReceiptBudget();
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

// ---- 2: a terminal seat needs a fresh look ----------------------------------------------------

test("terminal seat, status done, a batch with a test: one probe right before typing; its yes gives the receipt", async () => {
  const t = terminal({ statuses: [true] });
  await t.go("done", testHint(1));
  assert.deepEqual(t.calls, ["idle", "send"]);
  assert.equal(t.f.calls.length, 1);
});

test("terminal seat, status done, probe says no or fails: the notice goes out as before, no receipt", async () => {
  for (const v of [false, new Error("boom")]) {
    const t = terminal({ statuses: [v] });
    await t.go("done", testHint(1));
    assert.deepEqual(t.calls, ["idle", "send"], "same send as before this change");
    assert.equal(t.cursors[AGENT], 1);
    assert.equal(t.f.calls.length, 0);
    assert.ok(t.logs.some((l) => /wake test not confirmed/.test(l)));
  }
});

test("terminal seat, status done, a batch without a test: no probe at all", async () => {
  const t = terminal();
  await t.go("done", ordinary(1), forged(2));
  assert.deepEqual(t.calls, ["send"]);
});

// ---- 3: the wiring through createSeatlink -----------------------------------------------------

function wiring({ mode = "live", budget } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wake-wiring-"));
  const keyFile = path.join(dir, "host-key.jwk");
  fs.writeFileSync(keyFile, JSON.stringify(KEY.export({ format: "jwk" })), { mode: 0o600 });
  const f = recorder();
  const logs = [], sent = [];
  const orca = {
    async sendPrompt() { sent.push("prompt"); return { accepted: true }; },
    async isIdle() { return true; },
    async sendMail() { sent.push("mail"); return { accepted: true, verified: true, messageId: "m", requestId: "r" }; },
    async botChats() { return [{ id: "chat-home", home: true, homeOf: "owner" }]; },
    async agentShow(id) { return { orcaSessionId: id, places: [{ orcaSessionId: id, state: "done" }] }; },
  };
  const config = {
    mupot_api_url: "https://pot.example", mupot_tenant: "acme-pot",
    fleets: [{ name: "f", host: "box", mode, transport: "channel", auth_mode: "oauth-harness", host_agent_id: HOST, host_key_file: keyFile,
      seats: [
        { seat: "term", harness: "claude", mupot_agent_id: AGENT },
        { seat: "helper", harness: "claude", mupot_agent_id: AGENT2, delivery_kind: "bot", bot_id: BOT, bot_name: "helper", inbox_mode: "attached" },
      ] }],
  };
  const svc = createSeatlink({
    config, orca, log: (l) => logs.push(l), host: "box", fetchImpl: f.fetchImpl,
    state: { getCursor: () => 0, setCursor() {}, receipt() {} },
    registry: { lookup: () => ({ handle: "term_1", tabId: "t", leafId: "l" }), rebind: async () => null, seatForPane: () => null },
    herdrRunning: () => false, alerter: { alert() {}, clear() {} },
  });
  const drain = async () => { for (const s of svc.seats.values()) { await s.chain; await s.wake?.drain(); } };
  return { svc, f, logs, sent, drain, dir };
}

test("wiring: a bot seat and a terminal seat send to the configured address with tenant, host id and User-Agent", async () => {
  const w = wiring();
  const term = w.svc.seats.get("term"), helper = w.svc.seats.get("helper");
  assert.ok(term instanceof Seat && helper instanceof BotSeat);
  term.onStatus("done");
  term.onHints([testHint(1)]);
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
  assert.deepEqual(w.f.calls.map((c) => c.body.agent_id).sort(), [AGENT, AGENT2].sort());
});

test("wiring: one set of used ids and one limit for the whole process, not per seat", async () => {
  const w = wiring();
  const term = w.svc.seats.get("term"), helper = w.svc.seats.get("helper");
  assert.equal(term.wake.claimed, helper.wake.claimed);
  assert.equal(term.wake.budget, helper.wake.budget);
  // the same test id on two seats: one request
  helper.onHints([testHint(1, 7)]);
  await w.drain();
  term.onStatus("done");
  term.onHints([testHint(2, 7)]);
  await w.drain();
  assert.equal(w.f.calls.length, 1);
  // four different ones on the other seat make five; the sixth is not sent, and says so once
  for (let i = 0; i < 5; i++) {
    term.onStatus("done");
    term.onHints([testHint(10 + i, 100 + i)]);
    await w.drain();
  }
  assert.equal(w.f.calls.length, 5);
  assert.equal(w.logs.filter((l) => /too many confirmations/.test(l)).length, 1);
});

test("wiring: a seat in observe mode sends nothing", async () => {
  const w = wiring({ mode: "observe" });
  for (const s of w.svc.seats.values()) assert.ok(!s.wake, "no receipter at all");
  const term = w.svc.seats.get("term");
  term.onStatus("done");
  term.onHints([testHint(1)]);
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
  const term = w.svc.seats.get("term");
  term.wake = receipter({ fetchImpl: async (u, i) => { calls.push(1); await gate; return json(200); } });
  term.onStatus("done");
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
  const t = terminal({ answer: () => new Promise(() => {}) });
  t.seat.onStatus("done");
  t.seat.onHints([testHint(1)]);
  const done = await Promise.race([t.seat.chain.then(() => "chain"), new Promise((r) => setTimeout(() => r("waited"), 500))]);
  assert.equal(done, "chain");
  assert.equal(t.cursors[AGENT], 1);
  assert.equal(t.f.calls.length, 1, "the request was started and is still out");
  const b = bot();
  b.wake = b.seat.wake = receipter(recorder(() => new Promise(() => {})));
  b.seat.onHints([testHint(1)]);
  assert.equal(await Promise.race([b.seat.chain.then(() => "chain"), new Promise((r) => setTimeout(() => r("waited"), 500))]), "chain");
});
